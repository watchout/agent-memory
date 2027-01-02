-- 0003_scope_handoff (up): shared within-scope handoff decisions across seats in `kusabi` (db-standard v0.10).
-- Requires 0001_roles.up.sql and 0002_schema.up.sql. Preserves all 0001 roles and 0002 tables/functions untouched.
BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

SET LOCAL ROLE kusabi_owner;

CREATE TABLE kusabi.handoff_decision_status (
  id uuid NOT NULL,
  code text NOT NULL,
  retired_at timestamptz,
  CONSTRAINT pk_handoff_decision_status PRIMARY KEY (id),
  CONSTRAINT unique_handoff_decision_status_code UNIQUE (code),
  CONSTRAINT check_handoff_decision_status_code_shape CHECK (code ~ '^[a-z][a-z0-9_]*$' AND length(code) <= 64)
);
INSERT INTO kusabi.handoff_decision_status (id, code) VALUES
  ('019a1000-0000-7000-8000-000000000001', 'active'),
  ('019a1000-0000-7000-8000-000000000002', 'acknowledged'),
  ('019a1000-0000-7000-8000-000000000003', 'superseded');

CREATE TABLE kusabi.handoff_decision (
  id uuid NOT NULL,
  scope_id uuid NOT NULL,
  source_principal_ref text NOT NULL,
  source_seat_ref text NOT NULL,
  source_binding_ref text NOT NULL,
  source_binding_generation bigint NOT NULL,
  target_seat_ref text,
  idempotency_key text NOT NULL,
  request_digest text NOT NULL,
  status_id uuid NOT NULL,
  decision_text text NOT NULL,
  context_text text,
  project_name text,
  created_at timestamptz NOT NULL,
  acknowledged_principal_ref text,
  acknowledged_seat_ref text,
  acknowledged_at timestamptz,
  CONSTRAINT pk_handoff_decision PRIMARY KEY (id),
  CONSTRAINT fk_handoff_decision_status_id_handoff_decision_status FOREIGN KEY (status_id) REFERENCES kusabi.handoff_decision_status (id) ON DELETE RESTRICT,
  CONSTRAINT unique_handoff_decision_scope_id_and_id UNIQUE (scope_id, id),
  CONSTRAINT unique_handoff_decision_scope_id_and_idempotency_key UNIQUE (scope_id, idempotency_key),
  CONSTRAINT check_handoff_decision_id_shape CHECK ((uuid_extract_version(id) = 7) IS TRUE),
  CONSTRAINT check_handoff_decision_source_principal_ref_shape CHECK (source_principal_ref ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
  CONSTRAINT check_handoff_decision_source_seat_ref_shape CHECK (source_seat_ref ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
  CONSTRAINT check_handoff_decision_source_binding_ref_shape CHECK (source_binding_ref ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
  CONSTRAINT check_handoff_decision_source_binding_generation_range CHECK (source_binding_generation >= 1 AND source_binding_generation <= 9007199254740991),
  CONSTRAINT check_handoff_decision_target_seat_ref_shape CHECK (target_seat_ref IS NULL OR target_seat_ref ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
  CONSTRAINT check_handoff_decision_idempotency_key_length CHECK (length(idempotency_key) >= 1 AND length(idempotency_key) <= 128),
  CONSTRAINT check_handoff_decision_request_digest_shape CHECK (request_digest ~ '^[0-9a-f]{64}$'),
  CONSTRAINT check_handoff_decision_decision_text_length CHECK (length(decision_text) >= 1 AND length(decision_text) <= 8000),
  CONSTRAINT check_handoff_decision_context_text_length CHECK (context_text IS NULL OR (length(context_text) >= 1 AND length(context_text) <= 8000)),
  CONSTRAINT check_handoff_decision_project_name_length CHECK (project_name IS NULL OR (length(project_name) >= 1 AND length(project_name) <= 200)),
  CONSTRAINT check_handoff_decision_acknowledged_principal_ref_shape CHECK (acknowledged_principal_ref IS NULL OR acknowledged_principal_ref ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
  CONSTRAINT check_handoff_decision_acknowledged_seat_ref_shape CHECK (acknowledged_seat_ref IS NULL OR acknowledged_seat_ref ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
  CONSTRAINT check_handoff_decision_acknowledged_fields_together CHECK (
    (acknowledged_principal_ref IS NULL AND acknowledged_seat_ref IS NULL AND acknowledged_at IS NULL)
    OR (acknowledged_principal_ref IS NOT NULL AND acknowledged_seat_ref IS NOT NULL AND acknowledged_at IS NOT NULL)
  )
);
-- A2.4: original 70-char index name elides `_and_` to fit PostgreSQL's 63-byte identifier limit.
CREATE INDEX index_handoff_decision_on_scope_id_status_id_created_at_id
  ON kusabi.handoff_decision (scope_id, status_id, created_at DESC, id DESC);
CREATE INDEX index_handoff_decision_on_status_id ON kusabi.handoff_decision (status_id);

-- A2.4: FK and UNIQUE names exceeding 63 bytes even after `_and_` elision use `<prefix>_<table>_<sha256[:10]>`.
CREATE TABLE kusabi.handoff_decision_tag (
  id uuid NOT NULL,
  scope_id uuid NOT NULL,
  handoff_decision_id uuid NOT NULL,
  tag_text text NOT NULL,
  CONSTRAINT pk_handoff_decision_tag PRIMARY KEY (id),
  CONSTRAINT fk_handoff_decision_tag_45f077f3c0 FOREIGN KEY (scope_id, handoff_decision_id) REFERENCES kusabi.handoff_decision (scope_id, id) ON DELETE RESTRICT,
  CONSTRAINT unique_handoff_decision_tag_3965fb3278 UNIQUE (scope_id, handoff_decision_id, tag_text),
  CONSTRAINT check_handoff_decision_tag_id_shape CHECK ((uuid_extract_version(id) = 7) IS TRUE),
  CONSTRAINT check_handoff_decision_tag_tag_text_length CHECK (length(tag_text) >= 1 AND length(tag_text) <= 64)
);

CREATE FUNCTION kusabi.trigger_handoff_decision_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'kusabi:handoff_decision_is_not_rewritten';
  END IF;
  IF (to_jsonb(NEW) - ARRAY['status_id', 'acknowledged_principal_ref', 'acknowledged_seat_ref', 'acknowledged_at'])
     IS DISTINCT FROM
     (to_jsonb(OLD) - ARRAY['status_id', 'acknowledged_principal_ref', 'acknowledged_seat_ref', 'acknowledged_at']) THEN
    RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'kusabi:handoff_decision_is_not_rewritten';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER trigger_handoff_decision_guard BEFORE UPDATE OR DELETE ON kusabi.handoff_decision
  FOR EACH ROW EXECUTE FUNCTION kusabi.trigger_handoff_decision_guard();

CREATE FUNCTION kusabi.trigger_handoff_decision_tag_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'kusabi:handoff_decision_tag_is_not_rewritten';
END
$$;
CREATE TRIGGER trigger_handoff_decision_tag_guard BEFORE UPDATE OR DELETE ON kusabi.handoff_decision_tag
  FOR EACH ROW EXECUTE FUNCTION kusabi.trigger_handoff_decision_tag_guard();

ALTER TABLE kusabi.handoff_decision ENABLE ROW LEVEL SECURITY;
ALTER TABLE kusabi.handoff_decision FORCE ROW LEVEL SECURITY;
CREATE POLICY policy_handoff_decision_scope ON kusabi.handoff_decision TO kusabi_save_function_owner, kusabi_query_function_owner
  USING (scope_id = current_setting('kusabi.scope_id')::uuid)
  WITH CHECK (scope_id = current_setting('kusabi.scope_id')::uuid);

ALTER TABLE kusabi.handoff_decision_tag ENABLE ROW LEVEL SECURITY;
ALTER TABLE kusabi.handoff_decision_tag FORCE ROW LEVEL SECURITY;
CREATE POLICY policy_handoff_decision_tag_scope ON kusabi.handoff_decision_tag TO kusabi_save_function_owner, kusabi_query_function_owner
  USING (scope_id = current_setting('kusabi.scope_id')::uuid)
  WITH CHECK (scope_id = current_setting('kusabi.scope_id')::uuid);

GRANT SELECT, INSERT ON kusabi.handoff_decision, kusabi.handoff_decision_tag TO kusabi_save_function_owner;
GRANT UPDATE (status_id, acknowledged_principal_ref, acknowledged_seat_ref, acknowledged_at) ON kusabi.handoff_decision TO kusabi_save_function_owner;
GRANT SELECT ON kusabi.handoff_decision_status TO kusabi_save_function_owner;
GRANT SELECT ON kusabi.handoff_decision, kusabi.handoff_decision_tag, kusabi.handoff_decision_status TO kusabi_query_function_owner;
GRANT CREATE ON SCHEMA kusabi TO kusabi_save_function_owner, kusabi_query_function_owner;

SET LOCAL ROLE kusabi_save_function_owner;

CREATE FUNCTION kusabi.publish_scope_handoff_decision(
  p_verify_context json, p_scope_id text, p_expected_actor json,
  p_handoff_decision_id uuid, p_target_seat_ref text, p_idempotency_key text, p_request_digest text,
  p_decision_text text, p_context_text text, p_project_name text,
  p_tag_ids uuid[], p_tag_texts text[]
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, kusabi, pg_temp AS $$
DECLARE
  v_actor jsonb;
  v_scope uuid;
  v_status uuid;
  v_existing kusabi.handoff_decision;
BEGIN
  v_actor := common.verify_current_tx(p_verify_context, p_scope_id, p_expected_actor, 'save', '[]'::json, '[]'::json, '[]'::json) -> 'actor';
  PERFORM kusabi.require_verified_seat(v_actor ->> 'seat_id', v_actor ->> 'binding_id', (v_actor ->> 'binding_generation')::bigint);
  v_scope := (v_actor ->> 'scope_id')::uuid;
  PERFORM set_config('kusabi.scope_id', v_actor ->> 'scope_id', true);

  IF p_tag_ids IS NULL OR p_tag_texts IS NULL OR cardinality(p_tag_ids) <> cardinality(p_tag_texts) OR cardinality(p_tag_ids) > 20 THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'kusabi:invalid_input';
  END IF;
  IF p_idempotency_key IS NULL OR p_request_digest IS NULL OR p_request_digest !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'kusabi:invalid_input';
  END IF;

  SELECT * INTO v_existing FROM kusabi.handoff_decision WHERE scope_id = v_scope AND idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_existing.request_digest = p_request_digest THEN
      RETURN jsonb_build_object(
        'handoff_decision_id', v_existing.id,
        'created_at_ms', floor(extract(epoch FROM v_existing.created_at) * 1000)::bigint,
        'idempotent_replay', true
      );
    END IF;
    RAISE EXCEPTION USING ERRCODE = '23505', MESSAGE = 'kusabi:idempotency_conflict';
  END IF;

  SELECT id INTO STRICT v_status FROM kusabi.handoff_decision_status WHERE code = 'active';
  INSERT INTO kusabi.handoff_decision (
    id, scope_id, source_principal_ref, source_seat_ref, source_binding_ref, source_binding_generation,
    target_seat_ref, idempotency_key, request_digest, status_id,
    decision_text, context_text, project_name, created_at
  ) VALUES (
    p_handoff_decision_id, v_scope, v_actor ->> 'principal_id', v_actor ->> 'seat_id',
    v_actor ->> 'binding_id', (v_actor ->> 'binding_generation')::bigint,
    p_target_seat_ref, p_idempotency_key, p_request_digest, v_status,
    p_decision_text, p_context_text, p_project_name,
    to_timestamp((v_actor ->> 'observed_at_ms')::bigint / 1000.0)
  );
  INSERT INTO kusabi.handoff_decision_tag (id, scope_id, handoff_decision_id, tag_text)
  SELECT t.id, v_scope, p_handoff_decision_id, t.tag_text
  FROM unnest(p_tag_ids, p_tag_texts) AS t(id, tag_text);

  RETURN jsonb_build_object(
    'handoff_decision_id', p_handoff_decision_id,
    'created_at_ms', (v_actor ->> 'observed_at_ms')::bigint,
    'idempotent_replay', false
  );
END
$$;
REVOKE ALL ON FUNCTION kusabi.publish_scope_handoff_decision(json, text, json, uuid, text, text, text, text, text, text, uuid[], text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION kusabi.publish_scope_handoff_decision(json, text, json, uuid, text, text, text, text, text, text, uuid[], text[]) TO kusabi_seat;

CREATE FUNCTION kusabi.acknowledge_scope_handoff_decision(
  p_verify_context json, p_scope_id text, p_expected_actor json,
  p_handoff_decision_id uuid, p_next_status_code text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, kusabi, pg_temp AS $$
DECLARE
  v_actor jsonb;
  v_scope uuid;
  v_seat text;
  v_row RECORD;
  v_next_status uuid;
BEGIN
  v_actor := common.verify_current_tx(p_verify_context, p_scope_id, p_expected_actor, 'save', '[]'::json, '[]'::json, '[]'::json) -> 'actor';
  PERFORM kusabi.require_verified_seat(v_actor ->> 'seat_id', v_actor ->> 'binding_id', (v_actor ->> 'binding_generation')::bigint);
  v_scope := (v_actor ->> 'scope_id')::uuid;
  v_seat := v_actor ->> 'seat_id';
  PERFORM set_config('kusabi.scope_id', v_actor ->> 'scope_id', true);

  IF p_next_status_code NOT IN ('acknowledged', 'superseded') THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'kusabi:invalid_input';
  END IF;
  SELECT id INTO STRICT v_next_status FROM kusabi.handoff_decision_status WHERE code = p_next_status_code AND retired_at IS NULL;

  SELECT d.id, d.source_seat_ref, d.target_seat_ref, s.code AS status_code
  INTO v_row
  FROM kusabi.handoff_decision d
  JOIN kusabi.handoff_decision_status s ON s.id = d.status_id
  WHERE d.scope_id = v_scope AND d.id = p_handoff_decision_id
  FOR UPDATE OF d;

  IF NOT FOUND OR v_row.status_code <> 'active' THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'kusabi:invalid_input';
  END IF;
  IF p_next_status_code = 'acknowledged' AND NOT (v_row.target_seat_ref IS NULL OR v_row.target_seat_ref = v_seat) THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'kusabi:invalid_input';
  END IF;
  IF p_next_status_code = 'superseded' AND NOT (v_row.source_seat_ref = v_seat OR v_row.target_seat_ref IS NULL OR v_row.target_seat_ref = v_seat) THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'kusabi:invalid_input';
  END IF;

  UPDATE kusabi.handoff_decision
  SET status_id = v_next_status,
      acknowledged_principal_ref = v_actor ->> 'principal_id',
      acknowledged_seat_ref = v_seat,
      acknowledged_at = to_timestamp((v_actor ->> 'observed_at_ms')::bigint / 1000.0)
  WHERE scope_id = v_scope AND id = p_handoff_decision_id;

  RETURN jsonb_build_object(
    'handoff_decision_id', p_handoff_decision_id,
    'status', p_next_status_code,
    'acknowledged_by_seat_ref', v_seat,
    'acknowledged_at_ms', (v_actor ->> 'observed_at_ms')::bigint
  );
END
$$;
REVOKE ALL ON FUNCTION kusabi.acknowledge_scope_handoff_decision(json, text, json, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION kusabi.acknowledge_scope_handoff_decision(json, text, json, uuid, text) TO kusabi_seat;

SET LOCAL ROLE kusabi_query_function_owner;

CREATE FUNCTION kusabi.list_scope_handoff_decisions(
  p_verify_context json, p_scope_id text, p_expected_actor json,
  p_source_seat_ref text, p_project_name text, p_tag_texts text[], p_include_resolved boolean, p_limit integer
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, kusabi, pg_temp AS $$
DECLARE
  v_actor jsonb;
  v_scope uuid;
  v_seat text;
  v_decisions jsonb;
BEGIN
  v_actor := common.verify_current_tx(p_verify_context, p_scope_id, p_expected_actor, 'query', '[]'::json, '[]'::json, '[]'::json) -> 'actor';
  PERFORM kusabi.require_verified_seat(v_actor ->> 'seat_id', v_actor ->> 'binding_id', (v_actor ->> 'binding_generation')::bigint);
  v_scope := (v_actor ->> 'scope_id')::uuid;
  v_seat := v_actor ->> 'seat_id';
  PERFORM set_config('kusabi.scope_id', v_actor ->> 'scope_id', true);

  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 100 THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'kusabi:invalid_input';
  END IF;

  SELECT coalesce(jsonb_agg(to_jsonb(r) ORDER BY r.created_at_ms DESC, r.id DESC), '[]'::jsonb) INTO v_decisions
  FROM (
    SELECT d.id, d.source_principal_ref, d.source_seat_ref, d.target_seat_ref,
           d.decision_text, d.context_text, d.project_name, s.code AS status,
           floor(extract(epoch FROM d.created_at) * 1000)::bigint AS created_at_ms,
           d.acknowledged_seat_ref,
           CASE WHEN d.acknowledged_at IS NULL THEN NULL ELSE floor(extract(epoch FROM d.acknowledged_at) * 1000)::bigint END AS acknowledged_at_ms,
           coalesce((SELECT jsonb_agg(t.tag_text ORDER BY t.tag_text)
                     FROM kusabi.handoff_decision_tag t
                     WHERE t.scope_id = d.scope_id AND t.handoff_decision_id = d.id), '[]'::jsonb) AS tags
    FROM kusabi.handoff_decision d
    JOIN kusabi.handoff_decision_status s ON s.id = d.status_id
    WHERE d.scope_id = v_scope
      AND (d.target_seat_ref IS NULL OR d.target_seat_ref = v_seat OR d.source_seat_ref = v_seat)
      AND (coalesce(p_include_resolved, false) OR s.code = 'active')
      AND (p_source_seat_ref IS NULL OR d.source_seat_ref = p_source_seat_ref)
      AND (p_project_name IS NULL OR d.project_name = p_project_name)
      AND (p_tag_texts IS NULL OR cardinality(p_tag_texts) = 0 OR EXISTS (
            SELECT 1 FROM kusabi.handoff_decision_tag t
            WHERE t.scope_id = d.scope_id AND t.handoff_decision_id = d.id AND t.tag_text = ANY (p_tag_texts)))
    ORDER BY d.created_at DESC, d.id DESC
    LIMIT p_limit
  ) r;

  RETURN jsonb_build_object(
    'decisions', v_decisions,
    'verified', jsonb_build_object(
      'scope_id', v_actor -> 'scope_id',
      'principal_ref', v_actor -> 'principal_id',
      'seat_ref', v_actor -> 'seat_id',
      'binding_ref', v_actor -> 'binding_id',
      'binding_generation', v_actor -> 'binding_generation'
    )
  );
END
$$;
REVOKE ALL ON FUNCTION kusabi.list_scope_handoff_decisions(json, text, json, text, text, text[], boolean, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION kusabi.list_scope_handoff_decisions(json, text, json, text, text, text[], boolean, integer) TO kusabi_seat;

SET LOCAL ROLE kusabi_owner;
REVOKE CREATE ON SCHEMA kusabi FROM kusabi_save_function_owner, kusabi_query_function_owner;

COMMIT;
