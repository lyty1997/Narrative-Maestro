DROP TRIGGER IF EXISTS idempotency_keys_operation_context_immutable ON idempotency_keys;
DROP FUNCTION IF EXISTS prevent_idempotency_operation_context_mutation();
ALTER TABLE idempotency_keys DROP COLUMN IF EXISTS operation_context;
