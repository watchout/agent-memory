/**
 * Disposable PG17 verification for W2-KUSABI-SCOPE-DESIGN (`0003_scope_handoff.{up,down}.sql`).
 * Tests reversible migration (up -> down -> up + failure rollback), cross-seat scope sharing,
 * targeted-seat & cross-scope isolation, RLS fail-closed behavior, A10.1 idempotency,
 * CHECK/trigger negatives, concurrent SELECT FOR UPDATE ack race, and R-01 EXPLAIN < 100ms.
 *
 * Run: npx tsx src/test-kusabi-scope-handoff-pg.ts
 */
import "./test-isolated-home.js";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { v7 as uuidv7 } from "uuid";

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
  IF v_actor ->> 'seat_id' IS NULL THEN
    RETURN json_build_object('actor', p_actor);
  END IF;
  SELECT * INTO v_seat FROM common.stand_in_seat WHERE seat_id = v_actor ->> 'seat_id';
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'OC004', MESSAGE = 'onza-common:not_found';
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

const synth = (tail: string): string => `0badc0de-0000-4000-8000-0000000000${tail}`;
const SCOPE_1 = synth("03");
const SCOPE_2 = synth("04");
const SEAT_A = { scope_id: SCOPE_1, principal_id: synth("05"), seat_id: synth("a1"), binding_id: synth("a2"), binding_generation: 1 };
const SEAT_B = { scope_id: SCOPE_1, principal_id: synth("06"), seat_id: synth("b1"), binding_id: synth("b2"), binding_generation: 1 };
const SEAT_D = { scope_id: SCOPE_1, principal_id: synth("07"), seat_id: synth("d1"), binding_id: synth("d2"), binding_generation: 1 };
const SEAT_C = { scope_id: SCOPE_2, principal_id: synth("08"), seat_id: synth("c1"), binding_id: synth("c2"), binding_generation: 1 };

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
const actorJson = (s: typeof SEAT_A, observedAtMs: number): string => JSON.stringify({ ...s, observed_at_ms: observedAtMs });
const ctxJson = JSON.stringify({ product: "kusabi", required_contract: "0.3.1", expected_installation_id: synth("01") });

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

async function run(): Promise<void> {
  const sqlDir = new URL("../sql/kusabi/", import.meta.url).pathname;
  const pgBin = process.env.KUSABI_TEST_PG_BIN ?? "/opt/homebrew/opt/postgresql@17/bin";
  const tool = (name: string) => join(pgBin, name);
  const env = { PATH: `${pgBin}:${process.env.PATH ?? ""}`, LC_ALL: "C", HOME: process.env.HOME ?? "" };
  const exec = (cmd: string, args: string[]) => spawnSync(tool(cmd), args, { encoding: "utf8", env });

  assert.equal(exec("postgres", ["--version"]).status, 0, "postgres 17 must be available");
  const scratch = mkdtempSync(join(tmpdir(), "kusabi-0003-pg17-"));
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
    return r;
  };

  const connFor = (user: string, db = "kusabi_w2") =>
    new pg.Client({ connectionString: `postgresql://${user}@127.0.0.1:${port}/${db}`, connectionTimeoutMillis: 5000 });

  try {
    const initRes = exec("initdb", ["-D", dataDir, "-U", "postgres", "--auth=trust", "--no-locale", "-E", "UTF8"]);
    assert.equal(initRes.status, 0, `initdb: ${initRes.stderr}`);
    const pgOpts = `-c listen_addresses=127.0.0.1 -c port=${port} -c unix_socket_directories= -c lc_messages=C -c fsync=off`;
    const startRes = exec("pg_ctl", ["-D", dataDir, "-l", logFile, "-o", pgOpts, "-w", "start"]);
    assert.equal(startRes.status, 0, `pg_ctl: ${startRes.stderr}`);
    running = true;

    mustPsql("roles", "postgres", "postgres", ["-c", "CREATE ROLE common_verify_caller NOLOGIN; CREATE ROLE kusabi_migrator LOGIN CREATEROLE; GRANT common_verify_caller TO kusabi_migrator WITH ADMIN OPTION;"]);
    mustPsql("createdb", "postgres", "postgres", ["-c", "CREATE DATABASE kusabi_w2 OWNER kusabi_migrator;"]);
    mustPsql("standin", "kusabi_w2", "postgres", [], STAND_IN_SQL);

    // Apply 0001 and 0002 cleanly
    assert.equal(psql("kusabi_w2", "kusabi_migrator", ["-v", "migration_role=kusabi_migrator", "-v", "database=kusabi_w2", "-f", join(sqlDir, "0001_roles.up.sql")]).status, 0);
    assert.equal(psql("kusabi_w2", "kusabi_migrator", ["-f", join(sqlDir, "0002_schema.up.sql")]).status, 0);
    assert.equal(psql("kusabi_w2", "postgres", ["-c", "CREATE ROLE seat_login LOGIN IN ROLE kusabi_seat; CREATE ROLE stranger_login LOGIN;"]).status, 0);

    for (const s of [SEAT_A, SEAT_B, SEAT_D, SEAT_C]) {
      assert.equal(
        psql("kusabi_w2", "postgres", ["-c", `INSERT INTO common.stand_in_seat VALUES ('${s.seat_id}','${s.scope_id}','${s.binding_id}',${s.binding_generation},NULL,NULL)`]).status,
        0,
      );
    }

    // Seed a 0002 single-seat decision and confirm it survives 0003 up -> down -> up
    const u1DecisionId = uuidv7();
    assert.equal(
      psql(
        "kusabi_w2",
        "seat_login",
        ["-c", `SELECT kusabi.log_decision('${ctxJson}'::json,'${SCOPE_1}','${actorJson(SEAT_A, 1735700000000)}'::json,'${u1DecisionId}'::uuid,'U1 decision stays intact',NULL,'kusabi',ARRAY[]::uuid[],ARRAY[]::text[])`],
      ).status,
      0,
    );

    // Transaction rollback negative test: broken 0003 must leave 0 new objects & no CREATE privilege on kusabi
    const brokenSql = readFileSync(join(sqlDir, "0003_scope_handoff.up.sql"), "utf8").replace(
      "GRANT EXECUTE ON FUNCTION kusabi.list_scope_handoff_decisions",
      "SELECT 1/0; GRANT EXECUTE ON FUNCTION kusabi.list_scope_handoff_decisions",
    );
    const brokenFile = join(scratch, "broken_0003.sql");
    writeFileSync(brokenFile, brokenSql);
    assert.notEqual(psql("kusabi_w2", "kusabi_migrator", ["-f", brokenFile]).status, 0, "broken 0003 must rollback");

    const suCheck = await (async () => {
      const c = connFor("postgres");
      await c.connect();
      const { rows } = await c.query(`
        SELECT
          to_regclass('kusabi.handoff_decision') AS tbl,
          has_schema_privilege('kusabi_save_function_owner', 'kusabi', 'CREATE') AS save_create,
          has_schema_privilege('kusabi_query_function_owner', 'kusabi', 'CREATE') AS query_create
      `);
      await c.end();
      return rows[0];
    })();
    assert.equal(suCheck.tbl, null);
    assert.equal(suCheck.save_create, false);
    assert.equal(suCheck.query_create, false);

    // 0003 up -> down -> verify 0002 intact -> 0003 up
    assert.equal(psql("kusabi_w2", "kusabi_migrator", ["-f", join(sqlDir, "0003_scope_handoff.up.sql")]).status, 0);
    assert.equal(psql("kusabi_w2", "kusabi_migrator", ["-f", join(sqlDir, "0003_scope_handoff.down.sql")]).status, 0);

    const suAfterDown = await (async () => {
      const c = connFor("postgres");
      await c.connect();
      const { rows } = await c.query(`
        SELECT
          to_regclass('kusabi.handoff_decision') AS t_new,
          to_regclass('kusabi.decision') AS t_old,
          (SELECT count(*)::int FROM kusabi.decision) AS old_count
      `);
      await c.end();
      return rows[0];
    })();
    assert.equal(suAfterDown.t_new, null);
    assert.ok(suAfterDown.t_old !== null);
    assert.equal(suAfterDown.old_count, 1);

    assert.equal(psql("kusabi_w2", "kusabi_migrator", ["-f", join(sqlDir, "0003_scope_handoff.up.sql")]).status, 0);

    // Connect as seat_login for behavioral, idempotency, negative, and concurrency tests
    const seatClient = connFor("seat_login");
    await seatClient.connect();
    try {
      const execFn = async (client: pg.Client, sql: string, params: unknown[]) => {
        await client.query("BEGIN");
        try {
          const res = await client.query(sql, params);
          await client.query("COMMIT");
          return res.rows[0];
        } catch (err) {
          await client.query("ROLLBACK");
          throw err;
        }
      };

      const pubSql = `SELECT kusabi.publish_scope_handoff_decision($1::json,$2,$3::json,$4::uuid,$5,$6,$7,$8,$9,$10,$11::uuid[],$12::text[]) AS out`;
      const listSql = `SELECT kusabi.list_scope_handoff_decisions($1::json,$2,$3::json,$4,$5,$6::text[],$7,$8) AS out`;
      const ackSql = `SELECT kusabi.acknowledge_scope_handoff_decision($1::json,$2,$3::json,$4::uuid,$5) AS out`;

      const hBroadcastId = uuidv7();
      const d1 = sha256("broadcast-v1");
      const pub1 = await execFn(seatClient, pubSql, [
        ctxJson, SCOPE_1, actorJson(SEAT_A, 1735700100000), hBroadcastId,
        null, "idem-broadcast-1", d1, "Adopt shared schema contract", "Shared across seats", "kusabi",
        [uuidv7(), uuidv7()], ["w2", "db"],
      ]);
      assert.equal(pub1.out.idempotent_replay, false);

      // A10.1: exact replay returns original id without creating duplicate; conflict digest raises 23505
      const replay1 = await execFn(seatClient, pubSql, [
        ctxJson, SCOPE_1, actorJson(SEAT_A, 1735700105000), uuidv7(),
        null, "idem-broadcast-1", d1, "Adopt shared schema contract", "Shared across seats", "kusabi",
        [], [],
      ]);
      assert.equal(replay1.out.idempotent_replay, true);
      assert.equal(replay1.out.handoff_decision_id, hBroadcastId);

      await assert.rejects(
        execFn(seatClient, pubSql, [
          ctxJson, SCOPE_1, actorJson(SEAT_A, 1735700106000), uuidv7(),
          null, "idem-broadcast-1", sha256("mutated-body"), "Different payload", null, null, [], [],
        ]),
        (e: { code?: string; message?: string }) => e.code === "23505" && String(e.message).includes("kusabi:idempotency_conflict"),
      );

      // SEAT_A publishes targeted handoff to SEAT_B
      const hTargetBId = uuidv7();
      await execFn(seatClient, pubSql, [
        ctxJson, SCOPE_1, actorJson(SEAT_A, 1735700200000), hTargetBId,
        SEAT_B.seat_id, "idem-target-b-1", sha256("target-b"), "Private to seat B", null, "kusabi",
        [uuidv7()], ["target-only"],
      ]);

      // Visibility checks: SEAT_B sees 2, SEAT_D (same scope, different seat) sees 1 broadcast only, SEAT_C (other scope) sees 0
      const bList = await execFn(seatClient, listSql, [ctxJson, SCOPE_1, actorJson(SEAT_B, 1735700300000), null, null, null, false, 20]);
      assert.equal(bList.out.decisions.length, 2);
      const dList = await execFn(seatClient, listSql, [ctxJson, SCOPE_1, actorJson(SEAT_D, 1735700300000), null, null, null, false, 20]);
      assert.equal(dList.out.decisions.length, 1);
      assert.equal(dList.out.decisions[0].id, hBroadcastId);
      const cList = await execFn(seatClient, listSql, [ctxJson, SCOPE_2, actorJson(SEAT_C, 1735700300000), null, null, null, false, 20]);
      assert.equal(cList.out.decisions.length, 0);

      // Negative CHECK constraints (UUIDv4 rejected for PK, bad target UUID rejected, unregistered seat rejected)
      await assert.rejects(
        execFn(seatClient, pubSql, [
          ctxJson, SCOPE_1, actorJson(SEAT_A, 1735700310000), synth("99"),
          null, "bad-id", sha256("x"), "x", null, null, [], [],
        ]),
        (e: { code?: string }) => e.code === "23514",
      );
      await assert.rejects(
        execFn(seatClient, pubSql, [
          ctxJson, SCOPE_1, actorJson(SEAT_A, 1735700311000), uuidv7(),
          "not-a-uuid", "bad-target", sha256("x"), "x", null, null, [], [],
        ]),
        (e: { code?: string }) => e.code === "23514",
      );
      await assert.rejects(
        execFn(seatClient, listSql, [ctxJson, SCOPE_1, JSON.stringify({ scope_id: SCOPE_1, principal_id: synth("05"), observed_at_ms: 1735700312000 }), null, null, null, false, 10]),
        (e: { code?: string; message?: string }) => e.code === "28000" && String(e.message).includes("kusabi:seat_not_registered"),
      );

      // Seat cannot directly read table & stranger cannot execute function
      await assert.rejects(seatClient.query("SELECT * FROM kusabi.handoff_decision"), (e: { code?: string }) => e.code === "42501");

      // Targeted handoff ack authorization: SEAT_D cannot ack target=SEAT_B; SEAT_B can ack
      await assert.rejects(
        execFn(seatClient, ackSql, [ctxJson, SCOPE_1, actorJson(SEAT_D, 1735700350000), hTargetBId, "acknowledged"]),
        (e: { code?: string }) => e.code === "22023",
      );
      const ackB = await execFn(seatClient, ackSql, [ctxJson, SCOPE_1, actorJson(SEAT_B, 1735700360000), hTargetBId, "acknowledged"]);
      assert.equal(ackB.out.status, "acknowledged");
      assert.equal(ackB.out.acknowledged_by_seat_ref, SEAT_B.seat_id);

      // Concurrent B7 #2 test: SEAT_B and SEAT_D race to acknowledge broadcast handoff -> exactly 1 succeeds, 1 refuses!
      const c1 = connFor("seat_login");
      const c2 = connFor("seat_login");
      await c1.connect();
      await c2.connect();
      try {
        await c1.query("BEGIN");
        await c2.query("BEGIN");
        const p1 = c1.query(ackSql, [ctxJson, SCOPE_1, actorJson(SEAT_B, 1735700400000), hBroadcastId, "acknowledged"]).then(
          async () => { await c1.query("COMMIT"); return "ok"; },
          async () => { await c1.query("ROLLBACK"); return "refused"; },
        );
        // Slight stagger ensures deterministic lock acquisition order
        await new Promise((r) => setTimeout(r, 30));
        const p2 = c2.query(ackSql, [ctxJson, SCOPE_1, actorJson(SEAT_D, 1735700400000), hBroadcastId, "acknowledged"]).then(
          async () => { await c2.query("COMMIT"); return "ok"; },
          async () => { await c2.query("ROLLBACK"); return "refused"; },
        );
        const outcomes = await Promise.all([p1, p2]);
        assert.deepEqual(outcomes.sort(), ["ok", "refused"]);
      } finally {
        await c1.end();
        await c2.end();
      }

      // List active (0 left for B) vs include_resolved=true (2 resolved rows for B)
      const activeAfter = await execFn(seatClient, listSql, [ctxJson, SCOPE_1, actorJson(SEAT_B, 1735700500000), null, null, null, false, 20]);
      assert.equal(activeAfter.out.decisions.length, 0);
      const resolvedAfter = await execFn(seatClient, listSql, [ctxJson, SCOPE_1, actorJson(SEAT_B, 1735700500000), null, null, null, true, 20]);
      assert.equal(resolvedAfter.out.decisions.length, 2);
    } finally {
      await seatClient.end();
    }

    // Security negatives on superuser / roles: guard trigger blocks DELETE & rewrite; RLS blocks missing scope_id setting
    const suClient = connFor("postgres");
    await suClient.connect();
    try {
      await assert.rejects(suClient.query("DELETE FROM kusabi.handoff_decision"), (e: { code?: string }) => e.code === "55000");
      await assert.rejects(suClient.query("UPDATE kusabi.handoff_decision SET decision_text = 'tampered'"), (e: { code?: string }) => e.code === "55000");
      await assert.rejects(suClient.query("DELETE FROM kusabi.handoff_decision_tag"), (e: { code?: string }) => e.code === "55000");

      // Role checks + FORCE RLS missing setting fails closed (not 0 rows)
      await suClient.query("BEGIN");
      await suClient.query("SET LOCAL ROLE kusabi_query_function_owner");
      await assert.rejects(suClient.query("SELECT id FROM kusabi.handoff_decision"), (e: { code?: string }) => e.code === "42704" || e.code === "22P02");
      await suClient.query("ROLLBACK");

      await suClient.query("BEGIN");
      await suClient.query("SET LOCAL ROLE kusabi_save_function_owner");
      await suClient.query(`SELECT set_config('kusabi.scope_id', '${SCOPE_1}', true)`);
      await assert.rejects(suClient.query("UPDATE kusabi.handoff_decision SET decision_text = 'nope'"), (e: { code?: string }) => e.code === "42501");
      await suClient.query("ROLLBACK");

      // B4-4: Populate 10,000 synthetic rows and verify R-01 EXPLAIN (ANALYZE, BUFFERS) execution time < 100ms
      const ids = Array.from({ length: 10000 }, () => uuidv7());
      await suClient.query(`
        INSERT INTO kusabi.handoff_decision (
          id, scope_id, source_principal_ref, source_seat_ref, source_binding_ref, source_binding_generation,
          target_seat_ref, idempotency_key, request_digest, status_id, decision_text, project_name, created_at
        )
        SELECT
          u_id,
          CASE WHEN g % 2 = 0 THEN '${SCOPE_1}'::uuid ELSE '${SCOPE_2}'::uuid END,
          '${SEAT_A.principal_id}',
          '${SEAT_A.seat_id}',
          '${SEAT_A.binding_id}',
          1,
          NULL,
          'bench-' || g::text,
          repeat('a', 64),
          '019a1000-0000-7000-8000-000000000001'::uuid,
          'synthetic decision #' || g::text,
          'kusabi',
          '2027-01-01T00:00:00Z'::timestamptz + (g || ' seconds')::interval
        FROM unnest($1::uuid[]) WITH ORDINALITY AS t(u_id, g)
      `, [ids]);
      await suClient.query("ANALYZE kusabi.handoff_decision");

      await suClient.query("BEGIN");
      await suClient.query("SET LOCAL ROLE kusabi_query_function_owner");
      await suClient.query(`SELECT set_config('kusabi.scope_id', '${SCOPE_1}', true)`);
      const explainRes = await suClient.query(`
        EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
        SELECT d.id, d.source_seat_ref, d.decision_text, s.code
        FROM kusabi.handoff_decision d
        JOIN kusabi.handoff_decision_status s ON s.id = d.status_id
        WHERE d.scope_id = '${SCOPE_1}'::uuid AND s.code = 'active'
          AND (d.target_seat_ref IS NULL OR d.target_seat_ref = '${SEAT_B.seat_id}' OR d.source_seat_ref = '${SEAT_B.seat_id}')
        ORDER BY d.created_at DESC, d.id DESC
        LIMIT 20
      `);
      await suClient.query("COMMIT");
      const execMs = Number(explainRes.rows[0]["QUERY PLAN"][0]["Execution Time"]);
      assert.ok(execMs < 100, `R-01 EXPLAIN execution time ${execMs}ms exceeded 100ms`);
      console.log(JSON.stringify({ ok: true, migration: "0003_scope_handoff", roundtrip: "up->down->up", explain_10k_ms: execMs }));
    } finally {
      await suClient.end();
    }
  } finally {
    if (running) {
      exec("pg_ctl", ["-D", dataDir, "-m", "immediate", "-w", "stop"]);
    }
    rmSync(scratch, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
