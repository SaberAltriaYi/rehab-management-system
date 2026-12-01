-- Additive, immutable health intake revisions and assessment-time snapshots.
CREATE TABLE rehab_health_intake (
    id BIGINT NOT NULL AUTO_INCREMENT,
    tenant_id BIGINT NOT NULL,
    patient_id BIGINT NOT NULL,
    episode_id BIGINT DEFAULT NULL,
    operator_user_id BIGINT NOT NULL,
    visit_date DATE NOT NULL,
    request_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    payload_json MEDIUMTEXT NOT NULL,
    create_time DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    UNIQUE KEY uk_health_request (tenant_id,patient_id,request_id),
    KEY idx_health_patient (tenant_id,patient_id,id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE rehab_assessment_intake_snapshot (
    tenant_id BIGINT NOT NULL,
    assessment_id BIGINT NOT NULL,
    patient_id BIGINT NOT NULL,
    payload_json MEDIUMTEXT NOT NULL,
    create_time DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (tenant_id,assessment_id),
    KEY idx_health_snapshot_patient (tenant_id,patient_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
