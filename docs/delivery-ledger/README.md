# 進行の管理表（Kusabi / `watchout/agent-memory`）

> 新体制: **Suite Field-Completion Regime v2**（`suite_practical_master_plan.md` 準拠）
> 最後に直した日: 2027-01-02 ／ ブランチ: `feat/kusabi-w4-antigravity-common-recovery`（ベース: `origin/main` `168aa54`）

## 1. 目標と今回の統合（Wave 1）

1. PR `#356`（`origin/kusabi/u2-dv2-dv3-261121`, commit `33d7bc7`）をローカルブランチ `feat/kusabi-field-practical-u2` へ fast-forward マージ済み。
2. 凍結済みスキーマ `sql/kusabi/0001_roles.up.sql` および `0002_schema.up.sql` は無改変で維持し、使い捨て PostgreSQL 17.11 上の検証ツール（`src/test-kusabi-field-verify.ts`）を追加した（`src/common-seat-errors.ts` 単一所有検査に適合させるため `test-*.ts` 内に配置）。

## 2. Wave 1 実測検証結果（2027-01-01 / PostgreSQL 17.11）

| 検証 | コマンド | 結果 |
| --- | --- | --- |
| 型チェック | `npx tsc --noEmit` | **PASS**（exit 0） |
| Placement 契約 | `npx tsx src/test-common-placement.ts` | **19/19 PASS** |
| Seat Store 契約 | `npx tsx src/test-common-seat-store.ts` | **18/18 PASS** |
| Common Seat PG17 | `PATH=/opt/homebrew/opt/postgresql@17/bin:$PATH npx tsx src/test-common-seat-pg.ts` | **18/18 PASS**（10,000 件時 write p95 **4.1 ms** / read p95 **7.7 ms**、上限 500 ms、クラスタ削除済み） |
| Field Verify PG17 | `npx tsx src/test-kusabi-field-verify.ts` | **PASS**: `recoverLatencyMs` **6.07 ms** / `getLatencyMs` **4.75 ms**（上限 7,000 ms）、`SEAT_B` 可視 **0 件**、`SEAT_C`（別スコープ）可視 **0 件**、別スコープ偽装 **`binding_closed` (`OC008`)**、`.recordRawEvent(` 残存 **0 件**、`clusterRemoved: true` |

## 3. 設計整合メモ（Stage I の役割分担と Wave 2 課題）

- **現行スキーマ（U1/U2）の契約**: `sql/kusabi/0002_schema.up.sql` の `kusabi.get_decisions` / `kusabi.recover_decisions` は `WHERE d.scope_id = ... AND d.seat_ref = v_actor ->> 'seat_id'` により **同一席内のセッション復旧専用**（他席からの読み出しは意図的に 0 件）。
- **Stage I 運用形**: 席をまたぐ引き継ぎ送信は **AUN `send_exchange`** が担い、各席の再起動・セッション復旧は **Kusabi `recover_decisions`** が担う。
- **Wave 2 設計項目**: 同一 `scope_id` 内の別席どうしで共有する引き継ぎ決定テーブル／関数が必要になった場合は、`db-standard.md` Part B（B1/B3）形式で新規 migration 案（`0003`）を作成し独立監査を通す。

## 4. Owner 手動対応（Issue `#330` `launchd` クラッシュループ復旧）

ソースコード（`src/*.ts`、テスト除外）から `.recordRawEvent(` は既に **0 件**。ホスト上の `com.watchout.wasurezu.raw-capture` は古い `dist/` を起動しているため、PR 統合後に Owner の手で以下を 1 回実行する（保護対象のためエージェント未実行）:

```sh
cd /Users/yuji/Developer/agent-memory && npm run build && launchctl kickstart -k gui/$(id -u)/com.watchout.wasurezu.raw-capture
```

## 5. Wave 4 Antigravity 共通基盤復旧対応（`W4-KUSABI-ANTIGRAVITY-COMMON` / 2027-01-02）

- **`AGENT_MEMORY_MODE=common` の `not_yet_available` 解消 (`src/antigravity-session-start.ts`, `src/common-recovery.ts`)**:
  - `loadAntigravityHookDataFromStore` が `commonForm(env) !== "standalone"` のとき、`invocationNum === 0`（`pre-invocation` 初回）で `loadCommonRecovery(binding, deps)` を呼び、`kusabi.recover_decisions` から現在席の active decisions を回収するよう変更（standalone 時は従来どおり `resolveSessionStartStore()` を維持）。
  - `invocationNum > 0` および `post-invocation` は空返却で共通 DB クエリ・ローカルストア参照を行わない（`followup_db_calls_delta: 0`）。
  - `common-recovery.ts` の JSDoc を更新（Gemini のみ D5 凍結のため `commonNotYetAvailable` を維持）。
- **Antigravity `PreInvocation` `injectSteps` 準拠 (`src/antigravity-session-start.ts`, `docs/design/schemas/antigravity-session-start-evidence-v1.schema.json`)**:
  - 非推奨の `{ ephemeralMessage }` を廃止し、厳格 `PreInvocationHookResult` 準拠の `{ injectSteps: [{ systemMessage: { systemMessage } }], terminationBehavior: "" }`（空／fail-open 時 `{ injectSteps: [], terminationBehavior: "" }`）へ更新。
  - `antigravity-session-start-evidence-v1.schema.json` の `recovery_pack.schema_ref` に `"kusabi-common-seat-memory/v1"` を追加。
- **契約＆使い捨て PostgreSQL 17.11 検証**:
  - `npx tsc --noEmit` / `npm run build` / `src/test.ts` (**1832 passed, 0 failed**) / `npm run test:antigravity-hook` / `npm run test:common-seat`（全 7 スイート: 5+19+12+18+15+14+9 PASS）/ `test:codex-hook` / `test:claude-hook` / `test:gemini-hook` / `test:gemini-conversation-ingest` / `test:automatic-receive` / `test:kusabi-content-addressed-runtime-release` / `test:kusabi-direct-fleet-rollout` / `anti-regression-am027.ts` / Gate 0 全 PASS。
  - `npx tsx src/test-antigravity-common-recovery-pg.ts`（PostgreSQL 17.11: `first_invocation_injected: true`, `followup_db_calls_delta: 0`, `unregistered_seat_status: "not_registered"`, `stopped_db_status: "unreachable"`, クラスタ停止・削除済み）・`npm run test:common-seat-pg`（**18 checks passed**, write p95 4.1 ms / read p95 7.4 ms）。
