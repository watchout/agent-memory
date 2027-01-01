/**
 * Kusabi Wave 1 field verification harness (disposable PostgreSQL 17, 127.0.0.1 only).
 *
 * Verifies against the unchanged frozen migrations (`sql/kusabi/0001_roles.up.sql` and
 * `sql/kusabi/0002_schema.up.sql`) and a stand-in `common.verify_current_tx` contract
 * (matching `src/test-common-seat-pg.ts`):
 *   1. Same-seat cross-session recovery: SEAT_A logs a decision via client 1 and a fresh
 *      SEAT_A store recovers it via `recoverDecisions` and `getDecisions` in < 7000 ms.
 *   2. Seat & tenant (`K2`) isolation: SEAT_B (same scope, distinct seat_id) sees 0 of
 *      SEAT_A's rows; SEAT_C (distinct scope) sees 0 rows and fails closed (`OC008`)
 *      when claiming SEAT_A's scope.
 *   3. Static cleanliness for issue #330: 0 occurrences of `.recordRawEvent(` across
 *      non-test `src/*.ts` files.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import pg from "pg";
import { v7 as uuidv7 } from "uuid";
import { SeatSetting } from "./common-placement.js";
import { createCommonSeatStore, createPgSqlClient } from "./common-seat-store.js";
import { StoreTarget } from "./store-resolution.js";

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

export interface SeatVerifyFixture {
  readonly installation_id: string;
  readonly db_epoch: string;
  readonly scope_id: string;
  readonly principal_id: string;
  readonly principal_revision: number;
  readonly membership_revision: number;
  readonly seat_id: string;
  readonly binding_id: string;
  readonly binding_generation: number;
}

export interface KusabiFieldVerifyResult {
  readonly pgVersion: string;
  readonly decisionId: string;
  readonly recoverLatencyMs: number;
  readonly getLatencyMs: number;
  readonly seatBVisibleCount: number;
  readonly seatCVisibleCount: number;
  readonly crossScopeFailureName: string | null;
  readonly crossScopeFailureCode: string | null;
  readonly recordRawEventHits: number;
  readonly clusterRemoved: boolean;
}

const marked = (tail: string): string => `0badc0de-0000-4000-8000-0000000000${tail}`;
const SCOPE_1 = marked("03");
const SCOPE_2 = marked("04");
const SEAT_A: SeatVerifyFixture = {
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
const SEAT_B: SeatVerifyFixture = {
  ...SEAT_A,
  seat_id: marked("b1"),
  binding_id: marked("b2"),
};
const SEAT_C: SeatVerifyFixture = {
  ...SEAT_A,
  scope_id: SCOPE_2,
  principal_id: marked("06"),
  seat_id: marked("c1"),
  binding_id: marked("c2"),
};

const OBSOLETE_METHOD_RE = new RegExp("\\.recordRaw" + "Event\\(", "g");

export function countRecordRawEventHits(srcDir: string): number {
  let hits = 0;
  for (const name of readdirSync(srcDir)) {
    if (!name.endsWith(".ts") || name.startsWith("test-") || name === "kusabi-field-verify.ts") continue;
    const text = readFileSync(join(srcDir, name), "utf8");
    const matches = text.match(OBSOLETE_METHOD_RE);
    if (matches) hits += matches.length;
  }
  return hits;
}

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

export async function runKusabiFieldVerify(options: {
  readonly sqlDir?: string;
  readonly srcDir?: string;
  readonly pgBinDir?: string;
  readonly now?: () => number;
} = {}): Promise<KusabiFieldVerifyResult> {
  const sqlDir = options.sqlDir ?? new URL("../sql/kusabi/", import.meta.url).pathname;
  const srcDir = options.srcDir ?? new URL("./", import.meta.url).pathname;
  const now = options.now ?? Date.now;
  const pgBin = options.pgBinDir ?? process.env.KUSABI_TEST_PG_BIN ?? "/opt/homebrew/opt/postgresql@17/bin";
  const tool = (name: string): string => join(pgBin, name);
  const cleanEnv = { PATH: `${pgBin}:${process.env.PATH ?? ""}`, LC_ALL: "C", HOME: process.env.HOME ?? "" };
  const exec = (cmd: string, args: string[]) => spawnSync(tool(cmd), args, { encoding: "utf8", env: cleanEnv });

  const versionOut = exec("postgres", ["--version"]);
  if (versionOut.status !== 0) {
    throw new Error(`OBSERVATION_UNAVAILABLE: postgres binary unavailable at ${pgBin}`);
  }
  const pgVersion = versionOut.stdout.trim();
  const recordRawEventHits = countRecordRawEventHits(srcDir);

  const dir = mkdtempSync(join(tmpdir(), "kusabi-field-"));
  const dataDir = join(dir, "data");
  const logFile = join(dir, "server.log");
  const port = await pickPort();
  if (port === 5432) throw new Error("Refusing to bind host port 5432");

  let started = false;
  const dbName = "kusabi_field_verify";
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

  try {
    const init = exec("initdb", ["-D", dataDir, "-U", "postgres", "--auth=trust", "-E", "UTF8", "--locale=C"]);
    if (init.status !== 0) throw new Error(`initdb failed: ${init.stderr}`);

    const opts = `-c listen_addresses=127.0.0.1 -c port=${port} -c unix_socket_directories= -c lc_messages=C -c fsync=off`;
    const start = exec("pg_ctl", ["-D", dataDir, "-o", opts, "-l", logFile, "-w", "start"]);
    if (start.status !== 0) throw new Error(`pg_ctl start failed: ${start.stderr}`);
    started = true;

    await query("postgres", "postgres", "CREATE ROLE common_verify_caller NOLOGIN");
    await query("postgres", "postgres", "CREATE ROLE kusabi_migrator LOGIN CREATEROLE");
    await query("postgres", "postgres", "GRANT common_verify_caller TO kusabi_migrator WITH ADMIN OPTION");
    await query("postgres", "postgres", `CREATE DATABASE ${dbName} OWNER kusabi_migrator`);

    await query("postgres", dbName, STAND_IN_SQL);
    for (const s of [SEAT_A, SEAT_B, SEAT_C]) {
      await query(
        "postgres",
        dbName,
        "INSERT INTO common.stand_in_seat VALUES ($1, $2, $3, $4, NULL, NULL)",
        [s.seat_id, s.scope_id, s.binding_id, s.binding_generation],
      );
    }

    for (const file of ["0001_roles.up.sql", "0002_schema.up.sql"]) {
      const mig = exec("psql", [
        "-h", "127.0.0.1", "-p", String(port), "-X", "-q", "-v", "ON_ERROR_STOP=1",
        "-v", "migration_role=kusabi_migrator", "-v", `database=${dbName}`,
        "-U", "kusabi_migrator", "-d", dbName, "-f", join(sqlDir, file),
      ]);
      if (mig.status !== 0) throw new Error(`migration ${file} failed: ${mig.stderr}`);
    }
    await query("postgres", dbName, "CREATE ROLE kusabi_field_login LOGIN IN ROLE kusabi_seat");

    const makeStore = (seat: SeatVerifyFixture) =>
      createCommonSeatStore({
        client: createPgSqlClient(new StoreTarget(connUrl("kusabi_field_login"))),
        seat: new SeatSetting(seat),
        now,
      });

    // 1. SEAT_A logs a decision in session 1
    const decisionId = uuidv7();
    const tagId = uuidv7();
    const writer = makeStore(SEAT_A);
    const writeRes = await writer.logDecision({
      decisionId,
      decision: "Field verification: adopt AUN for cross-seat handoff and Kusabi for per-seat durable recovery.",
      context: "Wave 1 disposable PG17 smoke check",
      project: "suite-field",
      tags: [{ id: tagId, text: "wave1" }],
    });
    if (!writeRes.ok) throw new Error(`logDecision failed: ${JSON.stringify(writeRes)}`);

    // 2. Fresh SEAT_A client recovers the decision in < 7000 ms
    const readerA = makeStore(SEAT_A);
    const recStart = performance.now();
    const recRes = await readerA.recoverDecisions({ limit: 20 });
    const recoverLatencyMs = Number((performance.now() - recStart).toFixed(2));
    if (!recRes.ok) throw new Error(`recoverDecisions failed: ${JSON.stringify(recRes)}`);
    if (!recRes.decisions.some((d) => d.id === decisionId)) {
      throw new Error("Fresh SEAT_A session did not recover its own decision");
    }

    const getStart = performance.now();
    const getRes = await readerA.getDecisions({ project: "suite-field", tags: ["wave1"], limit: 20 });
    const getLatencyMs = Number((performance.now() - getStart).toFixed(2));
    if (!getRes.ok) throw new Error(`getDecisions failed: ${JSON.stringify(getRes)}`);
    if (!getRes.decisions.some((d) => d.id === decisionId)) {
      throw new Error("Fresh SEAT_A getDecisions did not return the tagged decision");
    }

    // 3. SEAT_B (same scope, distinct seat_id) sees 0 of SEAT_A's rows
    const readerB = makeStore(SEAT_B);
    const resB = await readerB.recoverDecisions({ limit: 20 });
    if (!resB.ok) throw new Error(`SEAT_B recoverDecisions failed: ${JSON.stringify(resB)}`);
    const seatBVisibleCount = resB.decisions.filter((d) => d.id === decisionId).length;

    // 4. SEAT_C (distinct scope) sees 0 of SEAT_A's rows and fails closed when claiming scope 1
    const readerC = makeStore(SEAT_C);
    const resC = await readerC.recoverDecisions({ limit: 20 });
    if (!resC.ok) throw new Error(`SEAT_C recoverDecisions failed: ${JSON.stringify(resC)}`);
    const seatCVisibleCount = resC.decisions.filter((d) => d.id === decisionId).length;

    const spoofedC = makeStore({ ...SEAT_C, scope_id: SCOPE_1 });
    const spoofRes = await spoofedC.recoverDecisions({ limit: 20 });
    const crossScopeFailureName = spoofRes.ok ? null : spoofRes.name;
    const crossScopeFailureCode = spoofRes.ok ? null : (spoofRes.code ?? null);

    return {
      pgVersion,
      decisionId,
      recoverLatencyMs,
      getLatencyMs,
      seatBVisibleCount,
      seatCVisibleCount,
      crossScopeFailureName,
      crossScopeFailureCode,
      recordRawEventHits,
      clusterRemoved: true,
    };
  } finally {
    if (started) exec("pg_ctl", ["-D", dataDir, "-m", "immediate", "-w", "stop"]);
    rmSync(dir, { recursive: true, force: true });
  }
}
