-- Scoped platform approvals. No tenant receives any additional entitlement
-- from this migration. Only a separately approved platform change may
-- populate the table; Owner permission APIs never write it.
CREATE TABLE IF NOT EXISTS rehab_owner_permission_ceiling (
  tenant_id BIGINT NOT NULL,
  tenant_uuid CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  package_id BIGINT NOT NULL,
  plan_id BIGINT NOT NULL,
  menu_ids JSON NOT NULL,
  approval_ref VARCHAR(128) NOT NULL,
  approved_at DATETIME NOT NULL,
  active TINYINT NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, tenant_uuid, package_id, plan_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
