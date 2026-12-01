-- 039: Security repair for the immutable 032 workspace-menu ID collision.
-- Actual C1 036 snapshot has id 9718 as a legacy CRM menu (type=2,
-- parent=2397). Migration 032 overwrote its permission with
-- rehab:motion:workspace but left those original fields unchanged.
-- Worse, TWO pre-existing role_menu grants (on legacy tenant 1) still
-- point to 9718. Moving that ID into the rehab tree would accidentally
-- grant the newly sensitive workspace privilege to legacy CRM roles.
--
-- Isolation strategy:
--   1. Verify immutable prior states and that NEW id 99718 is available.
--   2. Install new workspace permission under the correct rehab motion menu.
--   3. Restore the original CRM "部门客户工作台" menu id 9718 (031),
--      preserving its two pre-existing role grants and its legitimate page.
--   4. Do not auto-add 99718 to packages or roles. Explicit institution
--      package and therapist role authorization must be separately approved.
--   5. Keep 9719 (motion sync) intact; it has the expected parent 9700.
--
-- Existing 032 and 038 files/checksums are unchanged.
-- The original CRM metadata is verified against 031 migration source and
-- independently recovered encrypted old-QA 023→031 backup. Do not infer
-- or broaden permissions from the overwritten 032 row.
SET NAMES utf8mb4;
CREATE TEMPORARY TABLE rehab_039_assert (
  invariant_ok TINYINT NOT NULL,
  CONSTRAINT ck_rehab_039_invariant CHECK (invariant_ok=1)
);

-- All persistent menu changes are one unit: any preflight/postflight CHECK
-- error disconnects the migration client and rolls back the whole unit.
-- CREATE/DROP TEMPORARY TABLE do not implicitly commit MySQL DML.
START TRANSACTION;

INSERT INTO rehab_039_assert(invariant_ok)
SELECT IF(
  (SELECT COUNT(*) FROM system_menu WHERE id=9000 AND type=1
    AND status=0 AND deleted=b'0')=1
  AND (SELECT COUNT(*) FROM system_menu WHERE id=9700 AND parent_id=9000
    AND type=2 AND status=0 AND deleted=b'0')=1
  AND (SELECT COUNT(*) FROM system_menu WHERE id=9718 AND type=2
    AND parent_id=2397 AND path='department'
    AND component='crm/department/index'
    AND permission='rehab:motion:workspace' AND status=0 AND deleted=b'0')=1
  AND (SELECT COUNT(*) FROM system_menu WHERE id=9719 AND parent_id=9700
    AND type=3 AND permission='rehab:motion:sync' AND status=0
    AND deleted=b'0')=1
  AND (SELECT COUNT(*) FROM system_menu WHERE id=99718)=0
  AND (SELECT COUNT(*) FROM system_menu WHERE permission='rehab:motion:workspace'
    AND deleted=b'0')=1,
  1,0);

-- A new primary key makes unauthorized legacy role grants inert. The
-- uniqueness check above deliberately fails closed if another migration
-- already uses 99718 or created a second workspace permission.
INSERT INTO system_menu
(id,name,permission,type,sort,parent_id,path,icon,component,component_name,
 status,visible,keep_alive,always_show,creator,updater,deleted)
VALUES
(99718,'进入运动学工作区','rehab:motion:workspace',3,9,9700,
 '','','',NULL,0,b'1',b'1',b'1','migration-039','migration-039',b'0');

-- Reconstruct the exact role-gated CRM page created by 031. Every existing
-- role_menu link remains valid for CRM and NONE points to the new workspace.
UPDATE system_menu
SET name='部门客户工作台',permission='',type=2,sort=11,
    parent_id=2397,path='department',icon='ep:office-building',
    component='crm/department/index',component_name='CrmDepartment',
    status=0,visible=b'1',keep_alive=b'1',always_show=b'1',
    updater='migration-039'
WHERE id=9718 AND parent_id=2397 AND type=2
  AND path='department' AND component='crm/department/index'
  AND permission='rehab:motion:workspace' AND deleted=b'0';

DELETE FROM rehab_039_assert;
INSERT INTO rehab_039_assert(invariant_ok)
SELECT IF(
  (SELECT COUNT(*) FROM system_menu WHERE id=9718 AND status=0
    AND permission='' AND parent_id=2397 AND type=2 AND sort=11
    AND path='department' AND component='crm/department/index'
    AND component_name='CrmDepartment' AND deleted=b'0')=1
  AND (SELECT COUNT(*) FROM system_menu WHERE id=99718 AND parent_id=9700
    AND type=3 AND permission='rehab:motion:workspace'
    AND status=0 AND deleted=b'0')=1
  AND (SELECT COUNT(*) FROM system_menu
    WHERE permission='rehab:motion:workspace' AND status=0
    AND deleted=b'0')=1,
  1,0);
COMMIT;
DROP TEMPORARY TABLE rehab_039_assert;
