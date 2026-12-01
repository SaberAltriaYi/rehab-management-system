-- Clinic execution is distinct from attendance and legacy/patient check-ins.
ALTER TABLE rehab_daily_checkin
    ADD COLUMN clinic_session_key CHAR(36) CHARACTER SET ascii COLLATE ascii_bin DEFAULT NULL,
    ADD COLUMN clinic_request_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin DEFAULT NULL,
    ADD COLUMN patient_feedback TEXT DEFAULT NULL,
    ADD UNIQUE KEY uk_rehab_clinic_session (tenant_id,plan_id,clinic_session_key);
