/**
 * Wave 1 disposable PG17 verification test for Kusabi (`src/kusabi-field-verify.ts`).
 * Run: npx tsx src/test-kusabi-field-verify.ts
 */
import "./test-isolated-home.js";
import assert from "node:assert/strict";
import { runKusabiFieldVerify } from "./kusabi-field-verify.js";

const result = await runKusabiFieldVerify();
console.log(JSON.stringify(result, null, 2));

assert.ok(result.recoverLatencyMs < 7000, `recoverLatencyMs ${result.recoverLatencyMs} exceeded 7000ms`);
assert.ok(result.getLatencyMs < 7000, `getLatencyMs ${result.getLatencyMs} exceeded 7000ms`);
assert.equal(result.seatBVisibleCount, 0, "SEAT_B (same scope, distinct seat_id) must see 0 of SEAT_A's rows");
assert.equal(result.seatCVisibleCount, 0, "SEAT_C (distinct scope) must see 0 of SEAT_A's rows");
assert.equal(result.crossScopeFailureName, "binding_closed", "cross-scope spoof must fail closed as binding_closed");
assert.equal(result.crossScopeFailureCode, "OC008", "cross-scope spoof must return OC008");
assert.equal(result.recordRawEventHits, 0, "non-test src/*.ts must have 0 .recordRawEvent( calls (issue #330)");

console.log("kusabi-field-verify: PASS");
