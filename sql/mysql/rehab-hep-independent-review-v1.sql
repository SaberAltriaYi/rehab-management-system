-- Additive only. No implicit reviewer grants and no rewriting historical prescriptions.
CREATE TABLE rehab_hep_reviewer_assignment (
 id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
 tenant_id BIGINT NOT NULL,
 patient_id BIGINT NOT NULL,
 episode_id BIGINT NULL,
 reviewer_user_id BIGINT NOT NULL,
 assigned_by BIGINT NOT NULL,
 assigned_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
 expires_at DATETIME NULL,
 revoked_by BIGINT NULL,
 revoked_at DATETIME NULL,
 KEY ix_hep_review_scope (tenant_id,patient_id,reviewer_user_id,episode_id,revoked_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE rehab_hep_prescription_audit (
 id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
 tenant_id BIGINT NOT NULL,
 prescription_id BIGINT NOT NULL,
 version_id BIGINT NOT NULL,
 actor_user_id BIGINT NOT NULL,
 action VARCHAR(20) NOT NULL,
 reason VARCHAR(1000) NULL,
 occurred_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
 KEY ix_hep_prescription_audit (tenant_id,prescription_id,id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
