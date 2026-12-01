-- 050: opt-in tenant staff mobile access, no data or role grants.
CREATE TABLE IF NOT EXISTS saas_staff_mobile_policy (
  tenant_id BIGINT NOT NULL PRIMARY KEY,
  enabled TINYINT NOT NULL DEFAULT 0,
  therapist_allowed TINYINT NOT NULL DEFAULT 1,
  manager_allowed TINYINT NOT NULL DEFAULT 1,
  revision BIGINT NOT NULL DEFAULT 0,
  updated_by BIGINT NOT NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
