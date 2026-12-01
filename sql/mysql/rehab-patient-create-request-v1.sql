-- Durable tenant/operator-scoped intake idempotency; no clinical request body or raw key.
CREATE TABLE rehab_patient_create_request (
    tenant_id BIGINT NOT NULL,
    operator_user_id BIGINT NOT NULL,
    request_key_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    request_fingerprint CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    response_json TEXT DEFAULT NULL,
    create_time DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (tenant_id, operator_user_id, request_key_hash)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='患者建档请求幂等账本';
