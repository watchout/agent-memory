/**
 * Contract & disposable PG17 verification for `createKusabiHandoffStore` (`src/kusabi-handoff-store.ts`).
 * Combines fast fake-window contract tests (S7 lost-response/no-retry, input validation, shape failures,
 * idempotency_conflict mapping) with live disposable PostgreSQL 17.11 tests against 0003_scope_handoff.up.sql.
 *
 * Run: npx tsx src/test-kusabi-handoff-store-pg.ts
 */
import "./test-isolated-home.js";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { v7 as uuidv7 } from "uuid";
import { COMMON_LIMITS, SeatSetting } from "./common-placement.js";
import { RESPONSE_LOST_NOTE } from "./common-seat-errors.js";
import { createPgSqlClient, type SqlClient } from "./common-seat-store.js";
import {
  computeHandoffRequestDigest,
  createKusabiHandoffStore,
} from "./kusabi-handoff-store.js";
import { decideStore } from "./store-resolution.js";
import {
  SEAT_A,
  SEAT_B,
  SEAT_UNREGISTERED,
  dbError,
  networkError,
  syntheticId,
} from "./test-common-seat-support.js";

const STAND_IN_SQL = `
CREATE SCHEMA common;
CREATE TABLE common.stand_in_seat (
  seat_id text PRIMARY KEY, scope_id text NOT NULL, binding_id text NOT NULL, binding_generation bigint NOT NULL,
  refuse_state text, refuse_reason text
);
CREATE FUNCTION common.verify_current_tx(p_context json, p_scope text, p_actor json, p_operation text, p_a json, p_b json, p_c json)
RETURNS json LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, common AS $$
DECLARE
  v_actor jsonb := p_actor::jsonb;
  v_seat common.stand_in_seat;
BEGIN
  IF p_scope IS NULL OR p_scope !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' OR p_operation NOT IN ('save', 'query') THEN
    RAISE EXCEPTION USING ERRCODE = 'OC001', MESSAGE = 'onza-common:invalid_input';
  END IF;
  SELECT * INTO v_seat FROM common.stand_in_seat WHERE seat_id = v_actor ->> 'seat_id';
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'OC004', MESSAGE = 'onza-common:not_found';
  END IF;
  IF v_seat.refuse_state IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = v_seat.refuse_state, MESSAGE = 'onza-common:' || coalesce(v_seat.refuse_reason, 'unavailable');
  END IF;
  IF v_seat.scope_id <> p_scope OR v_seat.binding_id <> v_actor ->> 'binding_id' OR v_seat.binding_generation <> (v_actor ->> 'binding_generation')::bigint THEN
    RAISE EXCEPTION USING ERRCODE = 'OC008', MESSAGE = 'onza-common:stale';
  END IF;
  RETURN json_build_object('actor', p_actor);
END
$$;
REVOKE ALL ON FUNCTION common.verify_current_tx(json, text, json, text, json, json, json) FROM PUBLIC;
GRANT USAGE ON SCHEMA common TO common_verify_caller;
GRANT EXECUTE ON FUNCTION common.verify_current_tx(json, text, json, text, json, json, json) TO common_verify_caller;
`;

const NOW = 1_800_000_000_000;
const SEAT_D = { ...SEAT_A, principal_id: syntheticId("07"), seat_id: syntheticId("d1"), binding_id: syntheticId("d2") };
const SEAT_OTHER_SCOPE = { ...SEAT_A, scope_id: syntheticId("04"), principal_id: syntheticId("08"), seat_id: syntheticId("e1"), binding_id: syntheticId("e2") };

async function runFakeWindowContracts(): Promise<void> {
  const seat = new SeatSetting(SEAT_A);
  const hid = uuidv7();
  let connectCalls = 0;
  const statements: { text: string; values?: unknown[] }[] = [];
  let nextResult: () => Record<string, unknown> = () => ({
    handoff_decision_id: hid,
    created_at_ms: NOW,
    idempotent_replay: false,
  });
  const db: SqlClient = {
    async connect() {
      connectCalls += 1;
      return {
        async query(text: string, values?: unknown[]) {
          statements.push({ text, values });
          if (text.startsWith("SELECT kusabi.")) {
            return { rows: [{ result: nextResult() }] };
          }
          return { rows: [] };
        },
        async end() {},
      };
    },
  };
  const store = createKusabiHandoffStore({ client: db, seat, now: () => NOW });

  // Input validation rejects before connecting
  assert.deepEqual(
    await store.publishHandoffDecision({
      handoffDecisionId: "bad-uuid",
      idempotencyKey: "k1",
      decision: "d",
      tags: [],
    }),
    { ok: false, name: "invalid_input", cause: "input" },
  );
  assert.equal(connectCalls, 0);

  // Transaction SQL order & computeHandoffRequestDigest determinism
  const pubOk = await store.publishHandoffDecision({
    handoffDecisionId: hid,
    targetSeatRef: SEAT_B.seat_id,
    idempotencyKey: "k1",
    decision: "Adopt store boundary",
    context: "ctx",
    project: "kusabi",
    tags: [{ id: uuidv7(), text: "b" }, { id: uuidv7(), text: "a" }],
  });
  assert.deepEqual(pubOk, { ok: true, handoffDecisionId: hid, createdAtMs: NOW, idempotentReplay: false });
  assert.deepEqual(statements.map((s) => s.text.split("(")[0]), [
    "BEGIN",
    `SET LOCAL statement_timeout = ${COMMON_LIMITS.toolMs}`,
    `SET LOCAL lock_timeout = ${COMMON_LIMITS.lockMs}`,
    "SELECT kusabi.publish_scope_handoff_decision",
    "COMMIT",
  ]);
  const dA = computeHandoffRequestDigest({ decision: "x", tags: [{ text: "b" }, { text: "a" }] });
  const dB = computeHandoffRequestDigest({ decision: "x", tags: [{ text: "a" }, { text: "b" }] });
  assert.equal(dA, dB);

  // Lost write response -> response_lost + RESPONSE_LOST_NOTE + NO retry (S7)
  let attempts = 0;
  const flakyClient: SqlClient = {
    async connect() {
      attempts += 1;
      return {
        async query(sql) {
          if (sql.startsWith("SELECT kusabi.")) throw networkError("ECONNRESET");
          return { rows: [] };
        },
        async end() {},
      };
    },
  };
  const lostOut = await createKusabiHandoffStore({ client: flakyClient, seat, now: () => NOW }).ackHandoffDecision({
    handoffDecisionId: hid,
    nextStatus: "acknowledged",
  });
  assert.equal(attempts, 1);
  assert.deepEqual(lostOut, {
    ok: false,
    name: "placement_unreachable",
    cause: "response_lost",
    code: "ECONNRESET",
    note: RESPONSE_LOST_NOTE,
  });

  // Malformed database shape -> bad_response fail-closed (S8)
  nextResult = () => ({ unexpected: true });
  const badShape = await store.listScopeHandoffDecisions();
  assert.deepEqual(badShape, { ok: false, name: null, cause: "bad_response" });

  // `23505` + `kusabi:idempotency_conflict` maps to `invalid_input`
  const conflictClient: SqlClient = {
    async connect() {
      return {
        async query(sql) {
          if (sql.startsWith("SELECT kusabi.")) throw dbError("23505", "kusabi:idempotency_conflict");
          return { rows: [] };
        },
        async end() {},
      };
    },
  };
  const conflictOut = await createKusabiHandoffStore({ client: conflictClient, seat, now: () => NOW }).publishHandoffDecision({
    handoffDecisionId: hid,
    idempotencyKey: "k1",
    decision: "changed",
    tags: [],
  });
  assert.deepEqual(conflictOut, { ok: false, name: "invalid_input", cause: "refused", code: "23505" });
}

async function pickPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const p = (srv.address() as AddressInfo).port;
      srv.close(() => resolve(p));
    });
  });
}

async function runDisposablePgContracts(): Promise<void> {
  const sqlDir = new URL("../sql/kusabi/", import.meta.url).pathname;
  const pgBin = process.env.KUSABI_TEST_PG_BIN ?? "/opt/homebrew/opt/postgresql@17/bin";
  const tool = (name: string) => join(pgBin, name);
  const env = { PATH: `${pgBin}:${process.env.PATH ?? ""}`, LC_ALL: "C", HOME: process.env.HOME ?? "" };
  const exec = (cmd: string, args: string[]) => spawnSync(tool(cmd), args, { encoding: "utf8", env });

  assert.equal(exec("postgres", ["--version"]).status, 0, "postgres 17 must be available");
  const scratch = mkdtempSync(join(tmpdir(), "kusabi-handoff-store-pg17-"));
  const dataDir = join(scratch, "data");
  const logFile = join(scratch, "pg.log");
  mkdirSync(dataDir);
  const port = await pickPort();
  let running = false;

  const psql = (db: string, user: string, args: string[], input?: string) =>
    spawnSync(tool("psql"), ["-X", "-h", "127.0.0.1", "-p", String(port), "-U", user, "-d", db, "-v", "ON_ERROR_STOP=1", ...args], {
      encoding: "utf8",
      env,
      input,
    });
  const mustPsql = (label: string, db: string, user: string, args: string[], input?: string) => {
    const r = psql(db, user, args, input);
    assert.equal(r.status, 0, `${label}: ${r.stderr}`);
  };

  try {
    assert.equal(exec("initdb", ["-D", dataDir, "-U", "postgres", "--auth=trust", "--no-locale", "-E", "UTF8"]).status, 0);
    const pgOpts = `-c listen_addresses=127.0.0.1 -c port=${port} -c unix_socket_directories= -c lc_messages=C -c fsync=off`;
    assert.equal(exec("pg_ctl", ["-D", dataDir, "-l", logFile, "-o", pgOpts, "-w", "start"]).status, 0);
    running = true;

    mustPsql("roles", "postgres", "postgres", ["-c", "CREATE ROLE common_verify_caller NOLOGIN; CREATE ROLE kusabi_migrator LOGIN CREATEROLE; GRANT common_verify_caller TO kusabi_migrator WITH ADMIN OPTION;"]);
    mustPsql("createdb", "postgres", "postgres", ["-c", "CREATE DATABASE kusabi_w3 OWNER kusabi_migrator;"]);
    mustPsql("standin", "kusabi_w3", "postgres", [], STAND_IN_SQL);
    mustPsql("0001", "kusabi_w3", "kusabi_migrator", ["-v", "migration_role=kusabi_migrator", "-v", "database=kusabi_w3", "-f", join(sqlDir, "0001_roles.up.sql")]);
    mustPsql("0002", "kusabi_w3", "kusabi_migrator", ["-f", join(sqlDir, "0002_schema.up.sql")]);
    mustPsql("0003", "kusabi_w3", "kusabi_migrator", ["-f", join(sqlDir, "0003_scope_handoff.up.sql")]);
    mustPsql("seat_login", "kusabi_w3", "postgres", ["-c", "CREATE ROLE seat_login LOGIN IN ROLE kusabi_seat;"]);

    for (const s of [SEAT_A, SEAT_B, SEAT_D, SEAT_OTHER_SCOPE]) {
      mustPsql("seed seat", "kusabi_w3", "postgres", [
        "-c",
        `INSERT INTO common.stand_in_seat VALUES ('${s.seat_id}','${s.scope_id}','${s.binding_id}',${s.binding_generation},NULL,NULL)`,
      ]);
    }

    const dbUrl = `postgres://seat_login@127.0.0.1:${port}/kusabi_w3`;
    const decision = decideStore({ AGENT_MEMORY_DATABASE_URL: dbUrl }, () => ({ status: "absent" }));
    assert.equal(decision.ok, true);
    assert.equal(decision.resolution.backend, "postgres");
    const pgClient = createPgSqlClient(decision.resolution.target, pg.Client as unknown as Parameters<typeof createPgSqlClient>[1]);

    let clockMs = NOW;
    const mkStore = (s: typeof SEAT_A) =>
      createKusabiHandoffStore({ client: pgClient, seat: new SeatSetting(s), now: () => (clockMs += 10) });

    const storeA = mkStore(SEAT_A);
    const storeB = mkStore(SEAT_B);
    const storeD = mkStore(SEAT_D);
    const storeOther = mkStore(SEAT_OTHER_SCOPE);
    const storeUnreg = mkStore(SEAT_UNREGISTERED);

    // 1. Broadcast + A10.1 idempotent replay with fresh UUID + conflict rejection
    const broadcastId = uuidv7();
    const pubBroadcast = await storeA.publishHandoffDecision({
      handoffDecisionId: broadcastId,
      idempotencyKey: "w3-broadcast-1",
      decision: "Share schema decision across scope seats",
      context: "ctx-1",
      project: "kusabi",
      tags: [{ id: uuidv7(), text: "w3" }, { id: uuidv7(), text: "store" }],
    });
    assert.equal(pubBroadcast.ok, true);
    assert.equal(pubBroadcast.idempotentReplay, false);

    const replayBroadcast = await storeA.publishHandoffDecision({
      handoffDecisionId: uuidv7(),
      idempotencyKey: "w3-broadcast-1",
      decision: "Share schema decision across scope seats",
      context: "ctx-1",
      project: "kusabi",
      tags: [{ id: uuidv7(), text: "store" }, { id: uuidv7(), text: "w3" }],
    });
    assert.equal(replayBroadcast.ok, true);
    assert.equal(replayBroadcast.handoffDecisionId, broadcastId);
    assert.equal(replayBroadcast.idempotentReplay, true);

    const conflictBroadcast = await storeA.publishHandoffDecision({
      handoffDecisionId: uuidv7(),
      idempotencyKey: "w3-broadcast-1",
      decision: "Mutated content with same key",
      tags: [],
    });
    assert.deepEqual(conflictBroadcast, { ok: false, name: "invalid_input", cause: "refused", code: "23505" });

    // 2. Targeted handoff to SEAT_B -> visible to B and author A, hidden from D (same scope) and other scope
    const targetBId = uuidv7();
    const pubTarget = await storeA.publishHandoffDecision({
      handoffDecisionId: targetBId,
      targetSeatRef: SEAT_B.seat_id,
      idempotencyKey: "w3-target-b-1",
      decision: "Targeted action for seat B",
      project: "kusabi",
      tags: [{ id: uuidv7(), text: "targeted" }],
    });
    assert.equal(pubTarget.ok, true);

    const listB = await storeB.listScopeHandoffDecisions({ project: "kusabi", limit: 20 });
    assert.equal(listB.ok, true);
    assert.equal(listB.decisions.length, 2);

    const listD = await storeD.listScopeHandoffDecisions({ tags: ["w3"] });
    assert.equal(listD.ok, true);
    assert.equal(listD.decisions.length, 1);
    assert.equal(listD.decisions[0].id, broadcastId);

    const listOther = await storeOther.listScopeHandoffDecisions();
    assert.equal(listOther.ok, true);
    assert.equal(listOther.decisions.length, 0);

    // 3. Unregistered seat refuses fail-closed (`seat_not_registered`, OC004)
    const unregRes = await storeUnreg.listScopeHandoffDecisions();
    assert.deepEqual(unregRes, { ok: false, name: "seat_not_registered", cause: "refused", code: "OC004" });

    // 4. Targeted ack: SEAT_D refused (`invalid_input`), SEAT_B succeeds; concurrent broadcast ack race -> 1 ok / 1 refused
    const ackWrong = await storeD.ackHandoffDecision({ handoffDecisionId: targetBId, nextStatus: "acknowledged" });
    assert.deepEqual(ackWrong, { ok: false, name: "invalid_input", cause: "refused", code: "22023" });

    const ackB = await storeB.ackHandoffDecision({ handoffDecisionId: targetBId, nextStatus: "acknowledged" });
    assert.equal(ackB.ok, true);
    assert.equal(ackB.status, "acknowledged");
    assert.equal(ackB.acknowledgedBySeatRef, SEAT_B.seat_id);

    const [raceB, raceD] = await Promise.all([
      storeB.ackHandoffDecision({ handoffDecisionId: broadcastId, nextStatus: "acknowledged" }),
      storeD.ackHandoffDecision({ handoffDecisionId: broadcastId, nextStatus: "superseded" }),
    ]);
    assert.equal([raceB.ok, raceD.ok].filter(Boolean).length, 1);
    assert.equal([raceB, raceD].some((r) => !r.ok && r.name === "invalid_input"), true);

    const activeB = await storeB.listScopeHandoffDecisions({ includeResolved: false });
    assert.equal(activeB.ok, true);
    assert.equal(activeB.decisions.length, 0);

    const allB = await storeB.listScopeHandoffDecisions({ includeResolved: true });
    assert.equal(allB.ok, true);
    assert.equal(allB.decisions.length, 2);
  } finally {
    if (running) {
      exec("pg_ctl", ["-D", dataDir, "-m", "immediate", "-w", "stop"]);
    }
    rmSync(scratch, { recursive: true, force: true });
  }
}

await runFakeWindowContracts();
await runDisposablePgContracts();
console.log(JSON.stringify({ ok: true, suite: "kusabi-handoff-store-pg", contracts: "fake+pg17", clusterRemoved: true }));
