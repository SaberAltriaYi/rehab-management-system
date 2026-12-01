-- 040: Preserve official immutable 037 while preventing its default HEP
-- grants to legacy tenant 1 from becoming an unapproved cross-tenant rollout.
--
-- 037 created the NEW HEP menus 98900..98909 and inserted 10 admin +
-- 8 therapist role_menu rows specifically for tenant 1. On the reviewed
-- pre-037 C1 036 backup these menu ids did not exist, hence NONE of these
-- 18 associations could have been pre-existing business authorizations.
--
-- 040 soft-revokes precisely those 18 migration-generated associations,
-- retaining rows for audit. All other menu/role/tenant/plan/package data,
-- including 9718 CRM and new 99718, must remain unchanged.
--
-- Do NOT release traffic between 037 and 040. The migration runner commits
-- each version separately; while 037..040 are in progress, BOTH Core and
-- Owner public writes must be frozen. If 040 fails, do NOT start Core.
-- The official 037, 038, 039 files/checksums are immutable.
SET NAMES utf8mb4;
CREATE TEMPORARY TABLE rehab_040_assert (
  invariant_ok TINYINT NOT NULL,
  CONSTRAINT ck_rehab_040_invariant CHECK (invariant_ok=1)
);

START TRANSACTION;
INSERT INTO rehab_040_assert(invariant_ok)
SELECT IF(
  -- Must be the unchanged pre-reviewed 037..039 schema and CRM repair.
  (SELECT COUNT(*) FROM system_menu
   WHERE id BETWEEN 98900 AND 98909 AND status=0 AND deleted=b'0')=10
  AND (SELECT COUNT(*) FROM system_menu
   WHERE id=98900 AND permission='rehab:hep:workspace:view'
     AND type=2 AND parent_id=9000 AND deleted=b'0')=1
  AND (SELECT COUNT(*) FROM system_menu
   WHERE id=98910 AND permission='rehab:patient:app-invite'
     AND deleted=b'0')=1
  AND (SELECT COUNT(*) FROM system_menu
   WHERE id=9718 AND parent_id=2397 AND type=2
     AND path='department' AND component='crm/department/index'
     AND permission='' AND deleted=b'0')=1
  AND (SELECT COUNT(*) FROM system_menu
   WHERE id=99718 AND parent_id=9700 AND type=3
     AND permission='rehab:motion:workspace' AND deleted=b'0')=1
  -- Fail closed if the reviewed original tenant/roles differ.
  AND (SELECT COUNT(*) FROM system_role
   WHERE tenant_id=1 AND deleted=b'0'
     AND code IN ('super_admin','rehab_therapist'))=2
  -- 037 must have added exactly 18 live tenant-1 associations.
  AND (SELECT COUNT(*) FROM system_role_menu rm
   WHERE rm.tenant_id=1 AND rm.menu_id BETWEEN 98900 AND 98909
     AND rm.deleted=b'0')=18
  AND (SELECT COUNT(*) FROM system_role_menu rm
   JOIN system_role r ON r.id=rm.role_id
     AND r.tenant_id=rm.tenant_id AND r.deleted=b'0'
   WHERE rm.tenant_id=1 AND rm.menu_id BETWEEN 98900 AND 98909
     AND rm.deleted=b'0' AND rm.creator='migration'
     AND ((r.code='super_admin')
       OR (r.code='rehab_therapist'
         AND rm.menu_id IN (98900,98901,98902,98904,98905,98906,98907,98908))))=18
  -- No historically valid 9718 CRM assignment was silently lost.
  AND (SELECT COUNT(*) FROM system_role_menu
   WHERE menu_id=9718 AND tenant_id=1 AND deleted=b'0')=2,
  1,0);

-- Soft-delete only the exact 037-created HEP role assignments on tenant 1.
-- Intentionally no DELETE, role template edit, menu edit, or package grant.
UPDATE system_role_menu rm
JOIN system_role r ON r.id=rm.role_id
  AND r.tenant_id=rm.tenant_id AND r.deleted=b'0'
SET rm.deleted=b'1',rm.updater='migration-040'
WHERE rm.tenant_id=1 AND rm.menu_id BETWEEN 98900 AND 98909
  AND rm.deleted=b'0' AND rm.creator='migration'
  AND (r.code='super_admin'
    OR (r.code='rehab_therapist'
      AND rm.menu_id IN (98900,98901,98902,98904,98905,98906,98907,98908)));

DELETE FROM rehab_040_assert;
INSERT INTO rehab_040_assert(invariant_ok)
SELECT IF(
  (SELECT COUNT(*) FROM system_role_menu
   WHERE tenant_id=1 AND menu_id BETWEEN 98900 AND 98909
     AND deleted=b'0')=0
  AND (SELECT COUNT(*) FROM system_role_menu
   WHERE tenant_id=1 AND menu_id BETWEEN 98900 AND 98909
     AND deleted=b'1' AND updater='migration-040')=18
  AND (SELECT COUNT(*) FROM system_role_menu
   WHERE tenant_id=1 AND menu_id=9718 AND deleted=b'0')=2
  AND (SELECT COUNT(*) FROM system_menu
   WHERE id=99718 AND parent_id=9700 AND type=3
     AND permission='rehab:motion:workspace' AND deleted=b'0')=1,
  1,0);
COMMIT;
DROP TEMPORARY TABLE rehab_040_assert;
