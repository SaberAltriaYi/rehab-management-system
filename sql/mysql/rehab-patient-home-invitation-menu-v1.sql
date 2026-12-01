-- 038: Repair patient HEP invitation permission without rewriting published 037.
-- Legacy installations may already occupy menu id 9201 with the assessment
-- permission. Never overwrite an existing clinical assessment menu/role grant.
-- New 038 grants NO existing employee any extra role: the clinic administrator
-- must approve the therapist's patient-invitation permission separately.
SET NAMES utf8mb4;

INSERT INTO system_menu
(id,name,permission,type,sort,parent_id,path,icon,component,component_name,
 status,visible,keep_alive,always_show,creator,updater,deleted)
SELECT 98910,'邀请家庭训练','rehab:patient:app-invite',3,10,98900,
       '','','','',0,b'1',b'1',b'1','migration','migration',b'0'
WHERE NOT EXISTS (
    SELECT 1 FROM system_menu
    WHERE permission='rehab:patient:app-invite' AND deleted=b'0'
);

-- On installations where 98910 already belongs to another capability,
-- the INSERT above fails, intentionally blocking migration for manual review.
