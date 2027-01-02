/**
 * Wave 4 disposable PG17 verification for Antigravity common-infrastructure recovery
 * (`W4-KUSABI-ANTIGRAVITY-COMMON`).
 *
 * Proves end-to-end against disposable PostgreSQL 17.11 (`0001_roles.up.sql`, `0002_schema.up.sql`)
 * that `runAntigravityHook` in `AGENT_MEMORY_MODE=common`:
 *   1. Recovers active decisions for the bound seat at `pre-invocation` (`invocationNum === 0`),
 *      emitting strict `PreInvocationHookResult` (`{ injectSteps: [{ systemMessage: { systemMessage } }], terminationBehavior: "" }`)
 *      with NO `not_yet_available` and NO `ephemeralMessage`.
 *   2. Applies field redaction while preserving S5 line integrity and isolating other seats.
 *   3. Skips follow-up invocations (`invocationNum > 0`) and `post-invocation` with empty `injectSteps`
 *      and zero extra DB queries.
 *   4. Returns fail-open `not_registered` and `unreachable` frames (never crashing, never falling back
 *      to SQLite/JSON) when the seat is unknown or PG17 is stopped.
 *   5. Always cleans up the disposable PG17 cluster.
 *
 * Run: npx tsx src/test-antigravity-common-recovery-pg.ts
 */
import "./test-isolated-home.js";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import pg from "pg";
import { v7 as uuidv7 } from "uuid";
import {
  ANTIGRAVITY_MAX_BYTES,
  ANTIGRAVITY_MAX_TOKENS,
  runAntigravityHook,
  type AntigravitySessionStartBinding,
} from "./antigravity-session-start.js";
import { SeatSetting } from "./common-placement.js";
import { createCommonSeatStore, createPgSqlClient } from "./common-seat-store.js";
import { StoreTarget } from "./store-resolution.js";

const STAND_IN_SQL = `
CREATE SCHEMA common;
CREATE TABLE common.stand_in_seat (
  seat_id text PRIMARY KEY, scope_id text NOT NULL, binding_id text NOT NULL, binding_generation bigint NOT NULL,
  refuse_state text, refuse_reason text
);
CREATE TABLE common.stand_in_call (operation text NOT NULL, scope_id text NOT NULL);
CREATE FUNCTION common.verify_current_tx(p_context json, p_scope text, p_actor json, p_operation text, p_a json, p_b json, p_c json)
RETURNS json LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, common AS $$
DECLARE
  v_actor jsonb := p_actor::jsonb;
  v_seat common.stand_in_seat;
BEGIN
  IF p_scope IS NULL OR p_scope !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' OR p_operation NOT IN ('save', 'query') THEN
    RAISE EXCEPTION USING ERRCODE = 'OC001', MESSAGE = 'onza-common:invalid_input';
  END IF;
  INSERT INTO common.stand_in_call VALUES (p_operation, p_scope);
  SELECT * INTO v_seat FROM common.stand_in_seat WHERE seat_id = v_actor ->> 'seat_id';
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'OC004', MESSAGE = 'onza-common:not_found';
  END IF;
  IF v_seat.refuse_state IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = v_seat.refuse_state, MESSAGE = 'onza-common:' || v_seat.refuse_reason;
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

const marked = (tail: string): string => `0badc0de-0000-4000-8000-0000000000${tail}`;
const SCOPE_1 = marked("03");
const SEAT_A = {
  installation_id: marked("01"),
  db_epoch: marked("02"),
  scope_id: SCOPE_1,
  principal_id: marked("05"),
  principal_revision: 1,
  membership_revision: 1,
  seat_id: marked("a1"),
  binding_id: marked("a2"),
  binding_generation: 1,
};
const SEAT_B = { ...SEAT_A, seat_id: marked("b1"), binding_id: marked("b2") };
const SEAT_UNREGISTERED = { ...SEAT_A, seat_id: marked("f1"), binding_id: marked("f2") };
const SYNTHETIC_SECRET = "PW_SYNTH_AGY_COMMON_9981";
const CONVERSATION_ID = "123e4567-e89b-42d3-a456-426614174000";

async function pickPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.on("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const port = (probe.address() as AddressInfo).port;
      probe.close(() => resolve(port));
    });
  });
}

function writeSeatConfig(homeDir: string, seat: typeof SEAT_A, dbUrl: string): void {
  const dir = join(homeDir, ".agent-memory");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "config.json"), `${JSON.stringify({ common_seat: seat, database_url: dbUrl }, null, 2)}\n`, { mode: 0o600 });
}

function snapshotFiles(root: string): string[] {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else files.push(full);
    }
  };
  if (existsSync(root)) walk(root);
  return files.sort();
}

async function main(): Promise<void> {
  const sqlDir = new URL("../sql/kusabi/", import.meta.url).pathname;
  const pgBin = process.env.KUSABI_TEST_PG_BIN ?? "/opt/homebrew/opt/postgresql@17/bin";
  const tool = (name: string): string => join(pgBin, name);
  const cleanEnv = { PATH: `${pgBin}:${process.env.PATH ?? ""}`, LC_ALL: "C", HOME: process.env.HOME ?? "" };
  const exec = (cmd: string, args: string[]) => spawnSync(tool(cmd), args, { encoding: "utf8", env: cleanEnv });

  const versionOut = exec("postgres", ["--version"]);
  if (versionOut.status !== 0) {
    throw new Error(`OBSERVATION_UNAVAILABLE: postgres binary unavailable at ${pgBin}`);
  }

  const root = mkdtempSync(join(tmpdir(), "kusabi-agy-common-pg-"));
  const dataDir = join(root, "data");
  const logFile = join(root, "server.log");
  const port = await pickPort();
  if (port === 5432) throw new Error("Refusing to bind host port 5432");

  const dbName = "kusabi_agy_common";
  const connUrl = (user: string, db = dbName): string => `postgres://${user}@127.0.0.1:${port}/${db}`;
  const query = async (user: string, db: string, sql: string, params: unknown[] = []) => {
    const client = new pg.Client({ host: "127.0.0.1", port, user, database: db });
    client.on("error", () => undefined);
    await client.connect();
    try {
      return await client.query(sql, params);
    } finally {
      await client.end();
    }
  };

  let started = false;
  const stopServer = () => {
    if (!started) return;
    exec("pg_ctl", ["-D", dataDir, "-m", "immediate", "-w", "stop"]);
    started = false;
  };

  const savedEnv = {
    home: process.env.HOME,
    mode: process.env.AGENT_MEMORY_MODE,
    url: process.env.AGENT_MEMORY_DATABASE_URL,
  };

  try {
    const init = exec("initdb", ["-D", dataDir, "-U", "postgres", "--auth=trust", "-E", "UTF8", "--locale=C"]);
    assert.equal(init.status, 0, init.stderr);
    const opts = `-c listen_addresses=127.0.0.1 -c port=${port} -c unix_socket_directories= -c lc_messages=C -c fsync=off`;
    const start = exec("pg_ctl", ["-D", dataDir, "-o", opts, "-l", logFile, "-w", "start"]);
    assert.equal(start.status, 0, start.stderr);
    started = true;

    await query("postgres", "postgres", "CREATE ROLE common_verify_caller NOLOGIN");
    await query("postgres", "postgres", "CREATE ROLE kusabi_migrator LOGIN CREATEROLE");
    await query("postgres", "postgres", "GRANT common_verify_caller TO kusabi_migrator WITH ADMIN OPTION");
    await query("postgres", "postgres", `CREATE DATABASE ${dbName} OWNER kusabi_migrator`);
    await query("postgres", dbName, STAND_IN_SQL);
    for (const file of ["0001_roles.up.sql", "0002_schema.up.sql"]) {
      const mig = exec("psql", [
        "-h", "127.0.0.1", "-p", String(port), "-X", "-q", "-v", "ON_ERROR_STOP=1",
        "-v", "migration_role=kusabi_migrator", "-v", `database=${dbName}`,
        "-U", "kusabi_migrator", "-d", dbName, "-f", join(sqlDir, file),
      ]);
      assert.equal(mig.status, 0, mig.stderr);
    }
    await query("postgres", dbName, "CREATE ROLE kusabi_field_login LOGIN IN ROLE kusabi_seat");
    for (const seat of [SEAT_A, SEAT_B]) {
      await query(
        "postgres",
        dbName,
        "INSERT INTO common.stand_in_seat (seat_id, scope_id, binding_id, binding_generation) VALUES ($1, $2, $3, $4)",
        [seat.seat_id, seat.scope_id, seat.binding_id, seat.binding_generation],
      );
    }

    const commonDbUrl = connUrl("kusabi_field_login");
    const storeA = createCommonSeatStore({
      client: createPgSqlClient(new StoreTarget(commonDbUrl)),
      seat: new SeatSetting(SEAT_A),
      now: () => 1_799_000_000_000,
    });
    const storeB = createCommonSeatStore({
      client: createPgSqlClient(new StoreTarget(commonDbUrl)),
      seat: new SeatSetting(SEAT_B),
      now: () => 1_799_000_000_500,
    });
    assert.ok((await storeA.logDecision({
      decisionId: uuidv7(),
      decision: "Use Antigravity PreInvocation systemMessage contract",
      context: "Wave 4 common recovery",
      tags: [{ id: uuidv7(), text: "antigravity" }],
    })).ok);
    assert.ok((await storeA.logDecision({
      decisionId: uuidv7(),
      decision: `Rotate DB_PASSWORD=${SYNTHETIC_SECRET} in vault`,
      context: "Secret redaction check",
      tags: [{ id: uuidv7(), text: "security" }],
    })).ok);
    assert.ok((await storeB.logDecision({
      decisionId: uuidv7(),
      decision: "SEAT_B_PRIVATE_DECISION_MUST_NOT_LEAK",
      context: "Seat isolation",
      tags: [{ id: uuidv7(), text: "isolation" }],
    })).ok);

    const workspace = join(root, "workspace");
    const homeA = join(root, "home-a");
    const homeUnreg = join(root, "home-unreg");
    const transcript = join(root, "transcript.jsonl");
    mkdirSync(workspace, { recursive: true });
    writeFileSync(transcript, "{}\n");
    writeSeatConfig(homeA, SEAT_A, commonDbUrl);
    writeSeatConfig(homeUnreg, SEAT_UNREGISTERED, commonDbUrl);

    const binding: AntigravitySessionStartBinding = {
      agent_id: "kusabi",
      project: "agent-memory",
      workspace,
      binding_source_ref: "fixture:antigravity-common-pg17",
      max_tokens: ANTIGRAVITY_MAX_TOKENS,
      max_bytes: ANTIGRAVITY_MAX_BYTES,
      timeout_ms: 2_000,
    };
    const hookInput = (invocationNum: number) => JSON.stringify({
      conversationId: CONVERSATION_ID,
      workspacePaths: [workspace],
      transcriptPath: transcript,
      artifactDirectoryPath: join(workspace, "artifacts"),
      modelName: "auto",
      invocationNum,
      initialNumSteps: invocationNum,
    });

    const schema = JSON.parse(readFileSync("docs/design/schemas/antigravity-session-start-evidence-v1.schema.json", "utf8"));
    const validateEvidence = new Ajv2020({ strict: false, validateFormats: false }).compile(schema);

    // 1. PreInvocation (invocationNum === 0) recovers from common PG17 and emits strict systemMessage injectSteps
    const homeABefore = snapshotFiles(homeA);
    process.env.HOME = homeA;
    process.env.AGENT_MEMORY_MODE = "common";
    process.env.AGENT_MEMORY_DATABASE_URL = commonDbUrl;

    const first = await runAntigravityHook(hookInput(0), binding, "pre-invocation");
    assert.equal(first.exit_code, 0);
    assert.deepEqual(Object.keys(first.output).sort(), ["injectSteps", "terminationBehavior"]);
    assert.equal(first.output.terminationBehavior, "");
    assert.equal(first.output.injectSteps.length, 1);
    assert.deepEqual(Object.keys(first.output.injectSteps[0] ?? {}), ["systemMessage"]);
    assert.deepEqual(Object.keys(first.output.injectSteps[0]?.systemMessage ?? {}), ["systemMessage"]);

    const injected = first.output.injectSteps[0]?.systemMessage.systemMessage ?? "";
    assert.ok(injected.includes("memory_status: ok"), injected);
    assert.ok(injected.includes("active decisions of this seat: 2 shown of 2"), injected);
    assert.ok(injected.includes("Use Antigravity PreInvocation systemMessage contract"), injected);
    assert.ok(injected.includes("Rotate DB_PASSWORD=[REDACTED] in vault"), injected);
    assert.ok(!injected.includes(SYNTHETIC_SECRET), "raw synthetic secret must be redacted");
    assert.ok(!injected.includes("SEAT_B_PRIVATE_DECISION_MUST_NOT_LEAK"), "seat B decision must not leak to seat A");
    assert.ok(!injected.includes("not_yet_available"), "common recovery must no longer say not_yet_available");
    assert.ok(!injected.includes(commonDbUrl), "database URL must never appear in injected text");
    assert.ok(!injected.includes("unreadable decision lines"), injected);
    assert.equal(first.evidence.auto_receive.status, "skipped");
    assert.equal(first.evidence.recovery_quality_log_ref, null);
    assert.equal(first.evidence.output.injection_count, 1);
    assert(validateEvidence(first.evidence), JSON.stringify(validateEvidence.errors));
    assert.deepEqual(snapshotFiles(homeA), homeABefore, "common mode must not write local stores");

    // 2. Follow-up invocationNum > 0 and post-invocation skip recovery and DB queries
    const callsBeforeFollowups = Number((await query("postgres", dbName, "SELECT count(*) AS n FROM common.stand_in_call")).rows[0].n);
    const later = await runAntigravityHook(hookInput(1), binding, "pre-invocation");
    assert.deepEqual(later.output, { injectSteps: [], terminationBehavior: "" });
    assert.equal(later.evidence.output.injection_count, 0);

    const post = await runAntigravityHook(JSON.stringify({
      ...JSON.parse(hookInput(1)),
      modelOutput: "private-output",
      modelThinking: "private-thinking",
    }), binding, "post-invocation");
    assert.deepEqual(post.output, { injectSteps: [], terminationBehavior: "" });
    assert.equal(post.evidence.hook.event, "post-invocation");
    const callsAfterFollowups = Number((await query("postgres", dbName, "SELECT count(*) AS n FROM common.stand_in_call")).rows[0].n);
    assert.equal(callsAfterFollowups, callsBeforeFollowups, "follow-up invocations must not query common DB");

    // 3. Unregistered seat returns fail-open not_registered (never throws, never opens local store)
    const homeUnregBefore = snapshotFiles(homeUnreg);
    process.env.HOME = homeUnreg;
    const unreg = await runAntigravityHook(hookInput(0), binding, "pre-invocation");
    assert.equal(unreg.exit_code, 0);
    assert.equal(unreg.output.terminationBehavior, "");
    const unregText = unreg.output.injectSteps[0]?.systemMessage.systemMessage ?? "";
    assert.ok(unregText.includes("memory_status: not_registered"), unregText);
    assert.ok(unregText.includes("seat_not_registered"), unregText);
    assert.ok(!unregText.includes("Use Antigravity PreInvocation"), unregText);
    assert.deepEqual(snapshotFiles(homeUnreg), homeUnregBefore);

    // 4. Stopped PG17 cluster returns fail-open unreachable (never falls back to local store)
    stopServer();
    process.env.HOME = homeA;
    const down = await runAntigravityHook(hookInput(0), binding, "pre-invocation");
    assert.equal(down.exit_code, 0);
    assert.equal(down.output.terminationBehavior, "");
    const downText = down.output.injectSteps[0]?.systemMessage.systemMessage ?? "";
    assert.ok(downText.includes("memory_status: unreachable"), downText);
    assert.ok(downText.includes("placement_unreachable"), downText);
    assert.ok(!downText.includes(commonDbUrl), downText);
    assert.deepEqual(snapshotFiles(homeA), homeABefore);

    console.log(JSON.stringify({
      ok: true,
      pg_version: versionOut.stdout.trim(),
      first_invocation_injected: true,
      followup_db_calls_delta: callsAfterFollowups - callsBeforeFollowups,
      unregistered_seat_status: "not_registered",
      stopped_db_status: "unreachable",
    }));
  } finally {
    if (savedEnv.home === undefined) delete process.env.HOME;
    else process.env.HOME = savedEnv.home;
    if (savedEnv.mode === undefined) delete process.env.AGENT_MEMORY_MODE;
    else process.env.AGENT_MEMORY_MODE = savedEnv.mode;
    if (savedEnv.url === undefined) delete process.env.AGENT_MEMORY_DATABASE_URL;
    else process.env.AGENT_MEMORY_DATABASE_URL = savedEnv.url;
    stopServer();
    rmSync(root, { recursive: true, force: true });
    assert.equal(existsSync(root), false, "disposable PG17 cluster directory must be removed");
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
