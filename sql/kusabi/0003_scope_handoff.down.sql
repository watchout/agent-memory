-- 0003_scope_handoff (down): drops what 0003_scope_handoff.up.sql added in strict reverse dependency order without CASCADE.
-- Preserves 0001_roles and 0002_schema objects and rows intact.
BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
SET LOCAL ROLE kusabi_owner;

DROP FUNCTION kusabi.list_scope_handoff_decisions(json, text, json, text, text, text[], boolean, integer);
DROP FUNCTION kusabi.acknowledge_scope_handoff_decision(json, text, json, uuid, text);
DROP FUNCTION kusabi.publish_scope_handoff_decision(json, text, json, uuid, text, text, text, text, text, text, uuid[], text[]);

DROP POLICY policy_handoff_decision_tag_scope ON kusabi.handoff_decision_tag;
DROP POLICY policy_handoff_decision_scope ON kusabi.handoff_decision;
DROP TRIGGER trigger_handoff_decision_tag_guard ON kusabi.handoff_decision_tag;
DROP TRIGGER trigger_handoff_decision_guard ON kusabi.handoff_decision;
DROP FUNCTION kusabi.trigger_handoff_decision_tag_guard();
DROP FUNCTION kusabi.trigger_handoff_decision_guard();

DROP TABLE kusabi.handoff_decision_tag;
DROP TABLE kusabi.handoff_decision;
DROP TABLE kusabi.handoff_decision_status;

COMMIT;
