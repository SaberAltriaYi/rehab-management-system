-- 045: additive Rule A ledger. Existing requests remain LEGACY; no grants,
-- plan edits, menu edits or runtime flag changes are performed by this DDL.
ALTER TABLE saas_provisioning_requests
  ADD COLUMN rule_version VARCHAR(20) NOT NULL DEFAULT 'LEGACY',
  ADD COLUMN effective_package_id BIGINT NULL,
  ADD COLUMN admin_user_id BIGINT NULL,
  MODIFY COLUMN status ENUM('PROVISIONING','PREPARED','ACTIVE','FAILED') NOT NULL DEFAULT 'PROVISIONING';
