# W2 DB 設計の記録 — 同一 `scope_id` 内・別席共有 `handoff_decision`（`kusabi` 置き場・`0003` 試作）

- 単位: `W2-KUSABI-SCOPE-DESIGN`（`feat/kusabi-w2-scope-handoff`、base: `feat/kusabi-field-practical-u2`）
- 正本: 社内の DB の基準 版 0.10（`watchout/iyasaka-org` `docs/shirube/db-standard.md`、commit `a48602d3fcf70a5b04a07cf70bcf6824ff259818`、file SHA-256 `048c0062d0930756400b96c5539f1a7850924f454e17fe002c58a6791e655036`）。作成前に正本を読み、SHA-256 が一致することを確かめた（2027-01-01）。
- 前提の版（A1.1）: PostgreSQL 17（使い捨て検証クラスタ `PostgreSQL 17.11`、CI 本番環境は別途 Owner が決定）。A8.4 の 17 の手順を用いる。
- 共通基盤の参照境界: `common.verify_current_tx`（7 引数）、`common_verify_caller`、失敗 SQLSTATE `OC001`〜`OC011` の公開境界のみを参照し、非公開側の SQL 本文・内部テーブルは転記しない。
- 既設の役割・表（B1 (2)）: `watchout/agent-memory` commit `b4e1c7c` の `sql/kusabi/0001_roles.up.sql`（役割 `kusabi_owner`・`kusabi_save_function_owner`・`kusabi_query_function_owner`・`kusabi_seat`）および `sql/kusabi/0002_schema.up.sql`（schema `kusabi`・表 `decision_status`・`decision`・`decision_tag`・関数 `require_verified_seat` 等）。既存の `0001`・`0002` は改変しない（A8.3）。
- 本設計は試作および独立監査・Owner 判断前の準備物であり、本番 DB への適用は Owner 裁定（R1 / A8.5）を要する。

---

## DB の節

### 0. 入力（B1 の表 1〜3）

#### 0.1 入力の補足（B1 の 3 要件）
1. **本 Unit で使わない項目**: 別 `scope_id` 間共有、AUN `send_exchange` 配送状態との自動同期、既存単一席復旧関数 `kusabi.get_decisions` / `kusabi.recover_decisions` の改変は行わない。
2. **既設移行の事実**: `sql/kusabi/0001_roles.up.sql` が 4 つの `NOLOGIN` 役割を作成済み、`sql/kusabi/0002_schema.up.sql` が `kusabi` schema と単一席テーブル・`kusabi.require_verified_seat(text, text, bigint)` を作成済み。`0003` はこれらを再利用し、`down` でも消さない（A8.6）。
3. **長さ・数の上限**: `idempotency_key` 1〜128 文字、`request_digest` 64 桁小文字 16 進 SHA-256、`decision_text` 1〜8000 文字、`context_text` 1〜8000 文字、`project_name` 1〜200 文字、`tag_text` 1〜64 文字、1 決定あたり札 0〜20 個、取得上限 `limit` 1〜100（既定 20）。

#### 0.2 表 1: 取り出しの一覧

| ID | 誰が・どこで | 何を | 条件 | 並び | 量 | 頻度 | 速さの目標 | 過去の見方 |
|---|---|---|---|---|---|---|---|---|
| R-01 | 同一 `scope_id` 内の別席（関数 `kusabi.list_scope_handoff_decisions`） | `id`・`source_principal_ref`・`source_seat_ref`・`target_seat_ref`・`decision_text`・`context_text`・`project_name`・`status`・`created_at_ms`・`acknowledged_seat_ref`・`acknowledged_at_ms`・`tags` | `scope_id` 一致（RLS 強制）、可視範囲 `target_seat_ref IS NULL OR target_seat_ref = 呼出席 OR source_seat_ref = 呼出席`、既定は `status = 'active'`（任意で解決済み含む）、任意で `source_seat_ref`・`project_name`・`tags` | `created_at DESC, id DESC` | 1 回 1〜100 行。(a) 初期 2 席: 約 7,300 行/年、(b) 製品想定 60 席 × 10 件/日 × 365 日 = 約 219,000 行/年 | (b) で 1 日 600 回 | 100ms（B4-4 で実測確認） | 今の値（`status` と受領情報のみ遷移） |

#### 0.3 表 2: 物と出来事の一覧

| 名前 | 英語の名前 | 種類 | 誰のもの | 消し方 | 参照する相手 |
|---|---|---|---|---|---|
| 席間引き継ぎ決定 | `handoff_decision` | 物（状態遷移あり） | 施設ごと（`scope_id`） | 引退（状態 `acknowledged` / `superseded`）。削除不可 | 状態（多 → 1）、札（1 → 多）。共通基盤の主体・席・割り当て（`*_ref` で参照） |
| 席間引き継ぎ決定の札 | `handoff_decision_tag` | 物（決定が持つ値一覧） | 施設ごと（`scope_id`） | 足すだけ。削除不可 | 席間引き継ぎ決定（多 → 1） |
| 席間引き継ぎ状態 | `handoff_decision_status` | 選択肢（参照の表） | 全体 | 引退（`retired_at`） | `handoff_decision` から参照（1 → 多） |

#### 0.4 表 3: 後から変わる・増える物の一覧

| 何が | 英語の名前 | 誰が変える | いつ | 検索に使うか |
|---|---|---|---|---|
| 状態値（`active`・`acknowledged`・`superseded`） | `handoff_decision_status` の行 | 自社 | 開発時 | 使う（R-01 条件） |
| 札の値 | `handoff_decision_tag.tag_text` | 席 | 運用中 | 使う（R-01 任意条件） |
| プロジェクト名 | `handoff_decision.project_name` | 席 | 運用中 | 使う（R-01 任意条件） |
| 冪等キー・消化値・公開元／宛先／受領席参照 | `idempotency_key`・`request_digest`・`*_ref` | 呼出側／共通基盤 | 運用中 | `idempotency_key`（重複・衝突判定）、`source_seat_ref`・`target_seat_ref`（可視判定） |

---

### 1. ER 図（Mermaid）

```mermaid
erDiagram
  handoff_decision_status ||--o{ handoff_decision : "status_id"
  handoff_decision ||--o{ handoff_decision_tag : "scope_id_and_handoff_decision_id"
  handoff_decision_status {
    uuid id PK
    text code UK
    timestamptz retired_at
  }
  handoff_decision {
    uuid id PK
    uuid scope_id
    text source_principal_ref
    text source_seat_ref
    text source_binding_ref
    bigint source_binding_generation
    text target_seat_ref
    text idempotency_key
    text request_digest
    uuid status_id FK
    text decision_text
    text context_text
    text project_name
    timestamptz created_at
    text acknowledged_principal_ref
    text acknowledged_seat_ref
    timestamptz acknowledged_at
  }
  handoff_decision_tag {
    uuid id PK
    uuid scope_id
    uuid handoff_decision_id FK
    text tag_text
  }
```

---

### 2. 表ごとの定義

| 表 | 置き場 | 誰のもの | 消し方 | 個人情報 |
|---|---|---|---|---|
| `handoff_decision_status` | `kusabi` | 全体 | 引退（`retired_at`） | なし |
| `handoff_decision` | `kusabi` | 施設ごと（`scope_id`） | 引退（`status_id` 遷移）。削除不可 | なし |
| `handoff_decision_tag` | `kusabi` | 施設ごと（`scope_id`） | 足すだけ。削除不可 | なし |

#### 2.1 `kusabi.handoff_decision_status`（参照の表、A5.6）
- 列:
  - `id uuid NOT NULL`（主キー `pk_handoff_decision_status`、UUIDv7）
  - `code text NOT NULL`（`unique_handoff_decision_status_code`、`check_handoff_decision_status_code_shape`: `code ~ '^[a-z][a-z0-9_]*$' AND length(code) <= 64`）
  - `retired_at timestamptz`（NULL 可: NULL は現役を表す引退列のため、A5.1）
- 初期行: `'active'`, `'acknowledged'`, `'superseded'` の 3 行。全体データ（RLS なし）。

#### 2.2 `kusabi.handoff_decision`
- 列:
  - `id uuid NOT NULL`: 主キー `pk_handoff_decision`、`check_handoff_decision_id_shape`: `(uuid_extract_version(id) = 7) IS TRUE`
  - `scope_id uuid NOT NULL`: 施設列（A6.1）。`common.verify_current_tx` の検証済み所属範囲から設定
  - `source_principal_ref text NOT NULL` / `source_seat_ref text NOT NULL` / `source_binding_ref text NOT NULL` / `source_binding_generation bigint NOT NULL`: 1 行に複数主体（公開元と宛先と受領元）を持つため全主体列に役割接頭辞 `source_` を付与（A2.3）
  - `target_seat_ref text`: **NULL 可（A5.1 理由: `NULL` は同一 `scope_id` 内の全席向けブロードキャスト、UUIDv4 は特定席宛てを表す）**
  - `idempotency_key text NOT NULL` / `request_digest text NOT NULL`: `A10.1` 冪等キーと要求正規化 SHA-256 ダイジェスト
  - `status_id uuid NOT NULL`: `fk_handoff_decision_status_id_handoff_decision_status` → `kusabi.handoff_decision_status (id)`（`ON DELETE RESTRICT`）
  - `decision_text text NOT NULL`（1〜8000 文字）
  - `context_text text`: **NULL 可（A5.1 理由: 任意補足であり未指定時は NULL）**
  - `project_name text`: **NULL 可（A5.1 理由: 任意フィルタ属性であり未指定時は NULL）**
  - `created_at timestamptz NOT NULL`: 検証済み観測時刻（`A4.1`）
  - `acknowledged_principal_ref text` / `acknowledged_seat_ref text` / `acknowledged_at timestamptz`: **NULL 可（A5.1 理由: `active` 状態では未受領のため 3 列とも NULL。受領・置換遷移時は 3 列とも必須であり、`check_handoff_decision_acknowledged_fields_together` により 3 列全 NULL または 3 列全 NOT NULL を強制）**
- 制約（A2.4 の 63 バイト上限検証済み）:
  - `pk_handoff_decision (id)`
  - `fk_handoff_decision_status_id_handoff_decision_status` (`ON DELETE RESTRICT`)
  - `unique_handoff_decision_scope_id_and_id (scope_id, id)`
  - `unique_handoff_decision_scope_id_and_idempotency_key (scope_id, idempotency_key)`（A10.1）
  - `check_handoff_decision_id_shape`, `check_handoff_decision_source_principal_ref_shape`, `check_handoff_decision_source_seat_ref_shape`, `check_handoff_decision_source_binding_ref_shape`, `check_handoff_decision_source_binding_generation_range`, `check_handoff_decision_target_seat_ref_shape`, `check_handoff_decision_idempotency_key_length`, `check_handoff_decision_request_digest_shape`, `check_handoff_decision_decision_text_length`, `check_handoff_decision_context_text_length`, `check_handoff_decision_project_name_length`, `check_handoff_decision_acknowledged_principal_ref_shape`, `check_handoff_decision_acknowledged_seat_ref_shape`, `check_handoff_decision_acknowledged_fields_together`（A2.7）
- index:
  - `index_handoff_decision_on_scope_id_status_id_created_at_id`（元名 `index_handoff_decision_on_scope_id_and_status_id_and_created_at_and_id` が 70 文字のため A2.4 により `_and_` を省略し 58 文字）— R-01 向け
  - `index_handoff_decision_on_status_id (status_id)` — 決定表 5b 外部キー index
- RLS: `ENABLE` + `FORCE ROW LEVEL SECURITY`、`policy_handoff_decision_scope`（`TO kusabi_save_function_owner, kusabi_query_function_owner`、`scope_id = current_setting('kusabi.scope_id')::uuid`）
- trigger: `trigger_handoff_decision_guard`（`DELETE` 拒否、`UPDATE` は `status_id`・`acknowledged_principal_ref`・`acknowledged_seat_ref`・`acknowledged_at` の遷移のみ許可）

#### 2.3 `kusabi.handoff_decision_tag`
- 列: `id uuid NOT NULL`, `scope_id uuid NOT NULL`, `handoff_decision_id uuid NOT NULL`, `tag_text text NOT NULL`
- 制約（A2.4 指紋短縮 — SHA-256 先頭 10 桁を併記）:
  - `pk_handoff_decision_tag (id)`
  - 外部キー: 元名 `fk_handoff_decision_tag_scope_id_and_handoff_decision_id_handoff_decision`（73 文字、`_and_` 省略でも 69 文字 > 63）→ 短縮名 **`fk_handoff_decision_tag_45f077f3c0`**（34 文字）→ `kusabi.handoff_decision (scope_id, id)`（`ON DELETE RESTRICT`）
  - 一意: 元名 `unique_handoff_decision_tag_scope_id_and_handoff_decision_id_and_tag_text`（73 文字、`_and_` 省略で 64 文字 > 63）→ 短縮名 **`unique_handoff_decision_tag_3965fb3278`**（38 文字）
  - `check_handoff_decision_tag_id_shape`, `check_handoff_decision_tag_tag_text_length`
- RLS: `ENABLE` + `FORCE ROW LEVEL SECURITY`、`policy_handoff_decision_tag_scope`
- trigger: `trigger_handoff_decision_tag_guard`（`UPDATE`・`DELETE` 全面拒否）

#### 2.4 関数（3 本、すべて `SECURITY DEFINER`, `SET search_path = pg_catalog, kusabi, pg_temp`, `PUBLIC` 剥奪 → `kusabi_seat` にのみ `GRANT EXECUTE`）
1. `kusabi.publish_scope_handoff_decision(...)`（所有者: `kusabi_save_function_owner`）:
   - `common.verify_current_tx(..., 'save', ...)` → `kusabi.require_verified_seat(...)` → `set_config('kusabi.scope_id', ...)`
   - `(scope_id, idempotency_key)` 既存確認: 同一 `request_digest` なら `idempotent_replay: true` で既存結果を返却、異なる `request_digest` なら `SQLSTATE 23505`（`kusabi:idempotency_conflict`）で拒否（A10.1）
   - 札配列検証（0〜20 個）のうえ `handoff_decision` と `handoff_decision_tag` を同一トランザクションで保存
2. `kusabi.list_scope_handoff_decisions(...)`（所有者: `kusabi_query_function_owner`）:
   - `common.verify_current_tx(..., 'query', ...)` → `kusabi.require_verified_seat(...)` → `set_config('kusabi.scope_id', ...)`
   - RLS 適用下で、呼び出し席が公開元・宛先・全体公開（`target_seat_ref IS NULL`）のいずれかに該当する行のみ R-01 の並びで返却
3. `kusabi.acknowledge_scope_handoff_decision(...)`（所有者: `kusabi_save_function_owner`）:
   - `common.verify_current_tx(..., 'save', ...)` → `kusabi.require_verified_seat(...)` → `set_config('kusabi.scope_id', ...)`
   - `SELECT ... FOR UPDATE OF d` により対象行をロック（B7 #2）し、`active` 状態かつ呼出席に権限がある場合（`acknowledged`: `target_seat_ref IS NULL OR target_seat_ref = caller`、`superseded`: `source_seat_ref = caller OR target_seat_ref IS NULL OR target_seat_ref = caller`）のみ状態遷移し、`acknowledged_*` 3 列を記録

---

### 3. 取り出しの対応表

| R-xx | SQL の形 | 写しを使うか | EXPLAIN の結果（使い捨て `PostgreSQL 17.11`・10,000 行合成試験の実測） |
|---|---|---|---|
| R-01 | `kusabi.handoff_decision d JOIN kusabi.handoff_decision_status s ON s.id = d.status_id`（`d.scope_id = ...`、可視性・任意フィルタ・`decision_tag` 集約、`ORDER BY d.created_at DESC, d.id DESC LIMIT p_limit`） | 置かない（決定表 4a 1 行目） | `src/test-kusabi-scope-handoff-pg.ts` で 10,000 行投入・`ANALYZE` 後に `kusabi_query_function_owner` で `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` 実測 **1.422 ms**（目標 100ms 以下） |

---

### 4. 不整合の目録（B7 の 11 種）

| # | 種類 | 当たる／当たらない | 防ぐ型 | 確かめる方法 |
|---|---|---|---|---|
| 1 | ありえない値・重複・宙に浮いた参照 | 当たる | PK・複合 FK（`ON DELETE RESTRICT`）・`UNIQUE`・`CHECK`・`NOT NULL`・`require_verified_seat` | PG17 負例試験（不正 UUID、非 v7 ID、札上限超過、空席検証） |
| 2 | 同時の更新の取り合い | 当たる | `acknowledge_scope_handoff_decision` 内で `SELECT ... FOR UPDATE` による行ロックと `status = 'active'` 再確認 | 2 並列トランザクションの同時承認で 1 件のみ成功・他方拒否 |
| 3 | 再送による二重 | 当たる | `(scope_id, idempotency_key)` 一意 + `request_digest` 比較（同内容は再返却、異内容は `23505` 衝突拒否） | 同一キー同内容再送（件数 1）＋ 同一キー異内容衝突拒否の PG17 試験 |
| 4 | DB と外の仕組みのずれ | 当たらない | 本設計は Kusabi DB 内の永続化と照会のみ（外部配送は AUN が担当） | — |
| 5 | 写しや集計のずれ | 当たらない | 非正規化写し・集計表を置かない（決定表 4a/4b） | — |
| 6 | 時間がたって意味が変わる | 当たる | 公開時の主体・席・世代・本文・時刻は trigger で書き換え禁止（状態と受領情報のみ遷移） | `UPDATE`/`DELETE` 拒否 trigger 試験 |
| 7 | 施設どうしで混ざる | 当たる | `scope_id NOT NULL`・`FORCE ROW LEVEL SECURITY`（2 引数なし `current_setting`）・複合 FK・別席宛て可視制御 | 異 `scope_id` 参照 0 件・異席専用行不可視・未設定時エラー停止試験 |
| 8 | 変更の途中のずれ | 当たらない | 新規 3 表と 3 関数の追加のみで、既存 `0002` 表・関数を一切改変しない（A8.2・S6） | `0003` up → down → up 往復後も `0002` データ・関数が無傷であることを試験 |
| 9 | 決まった形の外の値（jsonb） | 当たらない | テーブル列に `jsonb` を持たない | — |
| 10 | 消し方のずれ | 当たる | `DELETE` 権限剥奪 + trigger 拒否、状態遷移のみで引退（A7.1）、個人情報列なし | 権限・trigger 負例試験 |
| 11 | 防ぎきれなかった時 | 当たる | 継続運用での不変条件点検（B4-5）・復旧訓練は配備 U9 以降の運用工程へ引き継ぎ | 運用引き継ぎ事項として台帳記録 |

---

### 5. 移行（A8.1 / A8.6）

- `sql/kusabi/0003_scope_handoff.up.sql`: `SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '30s';` を宣言し、1 トランザクション内で `kusabi_owner` による 3 表・index・trigger・policy・権限設定および両関数所有者による 3 関数作成と権限回収を完結。
- `sql/kusabi/0003_scope_handoff.down.sql`: `SET LOCAL ROLE kusabi_owner;` で 3 関数 → policy → trigger → trigger 関数 → 3 表の逆順に `CASCADE` なしで削除。`0001` の役割および `0002` の表・関数・データは維持する。

---

### 6. 権限（role と GRANT）

- 既存役割（`0001_roles.up.sql` 作成済み）を再利用:
  - `kusabi_owner`: 新 3 表・index・trigger 所有。接続なし。
  - `kusabi_save_function_owner`: `publish_scope_handoff_decision`・`acknowledge_scope_handoff_decision` 所有。`handoff_decision`・`handoff_decision_tag` の `SELECT, INSERT`、`handoff_decision` の列限定 `UPDATE (status_id, acknowledged_principal_ref, acknowledged_seat_ref, acknowledged_at)`（A9.1 最小権限）、`handoff_decision_status` の `SELECT`。
  - `kusabi_query_function_owner`: `list_scope_handoff_decisions` 所有。新 3 表の `SELECT` のみ（書込・更新権限なし）。
  - `kusabi_seat`: 新 3 関数の `EXECUTE` のみ。表直接権限・`require_verified_seat` 直接実行権限・`PUBLIC` 権限はすべてなし。

---

### 7. 決定表の適用の記録

- **決定表 1**: すべて自社が開発時に決める型・制約付き属性のため 5 行目（列）、`status_id` は 2 行目（参照の表 `handoff_decision_status` + FK）。
- **決定表 2**: 種類分離（状態と本体 1 行目）、1 対多（2 行目）、同一値一覧（札は `handoff_decision_tag` 7 行目）、全体/施設分離（6 行目）。
- **決定表 3a/3b/3c**: `jsonb` 列なしのため非該当。
- **決定表 4a/4b**: 1 回の SQL で 100ms 以内に引ける見込みのため写し・集計表を置かない（1 行目 / 2 行目）。
- **決定表 5a**: 全 3 表とも `id uuid`（UUIDv7、呼出側供給）。
- **決定表 5b**: FK index（`status_id`、`handoff_decision_tag` は一意先頭列で兼務）および R-01 複合 index を配置。
- **決定表 6**: `handoff_decision` は状態引退＋公開元情報のスナップショット（3/4 行目）、`handoff_decision_tag` は追記専用（1 行目相当の保護 trigger）。
- **B2.6 判断（理由付き）**:
  1. **集約境界**: 引き継ぎ決定と札を 1 トランザクション・1 集約とする（決定と札の分離不整合防止）。
  2. **写しの境界**: 219,000 行/年規模かつ複合 index 走査のため 100ms 境界を下回る見込み。実測 `EXPLAIN` で裏付け。
  3. **分割（B2.6-3）**: `handoff_decision` は状態更新を伴う「物（足しも直しもする表）」であり、年 219,000 行は 1 千万行目安より十分小さいため**非分割**。
     - (i) 再分割条件: R-01 `EXPLAIN` が 100ms を超えるか、実測行数が想定 10 倍（約 220 万行）を超過した時点（B4-5 定期 SQL で観測）。
     - (ii) 後から分割する場合の移行計画: 新分割表へ `PK (id, created_at)` とし、`idempotency_key` の `(scope_id, idempotency_key)` 一意は B2.6-3 のとおり非分割の鍵の表へ分離し、`handoff_decision_tag` FK は `(scope_id, handoff_decision_id, decision_created_at)` へ拡張する。
     - (iii) 現時点で分割列を主キーに含めない理由: 単一席 `decision`（`0002`）と同じ観測時刻契約を維持し、`uuid_v7_time` 制約の複雑化を避けるため（上記 (ii) の再構築コストを受容）。

---

### 8. `deviation_ledger`

| ID | 項目 | 採った判断 | 採らなかった代替 | 後の PR の監査で見る項目（A9.4 の外れのみ） |
|---|---|---|---|---|
| D-1 | A2.3・A2.5 | `scope_id` と共通基盤主体参照（`*_ref`）に外部キーを張らず、`text`（形 CHECK）+ `scope_id uuid` で保持（`0002` D-1/D-2 継承） | 共通基盤スキーマへの `REFERENCES`（スキーマ間権限結合になる） | — |
| D-2 | A8.6（役割再利用） | `0001_roles.up.sql` 作成済みの 4 役割を再利用し、`0003.down.sql` で役割を削除しない | `0003` 専用の役割群を新設する（同一 `kusabi` 役割体系が二重化する） | — |
| D-3 | B2.6-3（非分割） | 想定 219,000 行/年のため `handoff_decision` を非分割とし、(i)〜(iii) を明記（`0002` D-7 継承） | 最初から月別 `PARTITION BY RANGE` と鍵の表に分ける（状態遷移・単一テーブル構成と不整合） | — |

A9.4 の最小権限例外は 0 件（表所有者と保存関数・参照関数所有者を分離し、`UPDATE` 権限も遷移対象 4 列に限定）。
