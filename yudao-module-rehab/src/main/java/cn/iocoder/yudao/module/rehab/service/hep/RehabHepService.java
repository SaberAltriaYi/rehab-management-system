package cn.iocoder.yudao.module.rehab.service.hep;

import cn.hutool.core.util.StrUtil;
import cn.iocoder.yudao.framework.common.exception.util.ServiceExceptionUtil;
import cn.iocoder.yudao.framework.tenant.core.context.TenantContextHolder;
import cn.iocoder.yudao.module.rehab.dal.dataobject.binding.RehabPatientUserBindingDO;
import cn.iocoder.yudao.module.rehab.dal.mysql.binding.RehabPatientUserBindingMapper;
import cn.iocoder.yudao.module.rehab.service.RehabDataPermissionService;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.support.GeneratedKeyHolder;
import org.springframework.jdbc.support.KeyHolder;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import javax.annotation.Resource;
import java.sql.PreparedStatement;
import java.sql.Statement;
import java.time.temporal.ChronoUnit;
import java.time.LocalDate;
import java.time.format.DateTimeParseException;
import java.math.BigDecimal;
import java.math.RoundingMode;
import java.util.*;

import static cn.iocoder.yudao.module.rehab.enums.ErrorCodeConstants.*;

/** HEP 家庭康复训练：动作库、处方版本、训练日和患者反馈。所有写入显式带租户。 */
@Service
public class RehabHepService {
    private static final int MAX_PRESCRIPTION_ITEMS = 150;

    @Resource
    private JdbcTemplate jdbcTemplate;
    @Resource
    private RehabPatientUserBindingMapper bindingMapper;
    @Resource
    private ObjectMapper objectMapper;
    @Resource
    private RehabDataPermissionService dataPermission;

    private static final String ISSUE_PERMISSION = "rehab:hep:prescription:issue";
    private boolean hasExplicitPermission(Long actor, String permission) {
        // Fresh DB check: no cached role grants, super-admin wildcard or cross-tenant role.
        return actor != null && jdbcTemplate.queryForObject(
            "SELECT COUNT(*) FROM system_users u JOIN system_user_role ur ON ur.user_id=u.id AND ur.tenant_id=u.tenant_id AND ur.deleted=0 "+
            "JOIN system_role r ON r.id=ur.role_id AND r.tenant_id=u.tenant_id AND r.deleted=0 AND r.status=0 "+
            "JOIN system_role_menu rm ON rm.role_id=r.id AND rm.tenant_id=u.tenant_id AND rm.deleted=0 "+
            "JOIN system_menu m ON m.id=rm.menu_id AND m.deleted=0 AND m.status=0 "+
            "WHERE u.tenant_id=? AND u.id=? AND u.deleted=0 AND u.status=0 AND m.permission=?",
            Integer.class,tenantId(),actor,permission)>0;
    }

    private void lockPatient(Long patient) {
        if (jdbcTemplate.queryForList("SELECT id FROM rehab_patient WHERE tenant_id=? AND id=? AND deleted=0 AND COALESCE(data_origin,'REAL')<>'SYNTHETIC_ARCHIVED' FOR UPDATE",
            tenantId(),patient).size()!=1) throw ServiceExceptionUtil.exception(PATIENT_NO_PERMISSION);
    }
    private boolean activeReviewer(Long patient,Long episode,Long actor) {
        return jdbcTemplate.queryForObject("SELECT COUNT(*) FROM rehab_hep_reviewer_assignment WHERE tenant_id=? "+
            "AND patient_id=? AND reviewer_user_id=? AND (episode_id IS NULL OR episode_id=?) "+
            "AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>CURRENT_TIMESTAMP)",
            Integer.class,tenantId(),patient,actor,episode)>0;
    }
    private void requireAssignmentManager(Long patient,Long actor) {
        if (!dataPermission.canReadPatient(patient,actor) ||
            !(dataPermission.isTenantAdmin(actor)||dataPermission.isSuperAdmin(actor)) ||
            !hasExplicitPermission(actor,"rehab:patient:assign"))
            throw ServiceExceptionUtil.exception(PATIENT_NO_PERMISSION);
    }
    @Transactional(rollbackFor=Exception.class)
    public Long assignReviewer(Long patient,Long episode,Long reviewer,Long actor) {
        requireAssignmentManager(patient,actor);
        lockPatient(patient);
        if (Objects.equals(actor,reviewer)) throw ServiceExceptionUtil.exception(HEP_REVIEW_SELF_FORBIDDEN);
        if (episode!=null && jdbcTemplate.queryForObject("SELECT COUNT(*) FROM rehab_episode WHERE tenant_id=? AND id=? AND patient_id=? AND deleted=0 AND status IN ('active','paused')",
            Integer.class,tenantId(),episode,patient)!=1) throw ServiceExceptionUtil.exception(PATIENT_NO_PERMISSION);
        if (!hasExplicitPermission(reviewer,ISSUE_PERMISSION)) throw ServiceExceptionUtil.exception(HEP_REVIEW_PERMISSION_REQUIRED);
        List<Long> existing=jdbcTemplate.queryForList("SELECT id FROM rehab_hep_reviewer_assignment WHERE tenant_id=? AND patient_id=? "+
            "AND reviewer_user_id=? AND ((episode_id IS NULL AND ? IS NULL) OR episode_id=?) AND revoked_at IS NULL "+
            "AND (expires_at IS NULL OR expires_at>CURRENT_TIMESTAMP)",Long.class,tenantId(),patient,reviewer,episode,episode);
        if (!existing.isEmpty()) return existing.get(0);
        return insertAndReturnId("INSERT INTO rehab_hep_reviewer_assignment(tenant_id,patient_id,episode_id,reviewer_user_id,assigned_by) VALUES(?,?,?,?,?)",
            tenantId(),patient,episode,reviewer,actor);
    }
    @Transactional(rollbackFor=Exception.class)
    public void revokeReviewer(Long patient,Long assignment,Long actor) {
        requireAssignmentManager(patient,actor);
        lockPatient(patient);
        if (jdbcTemplate.update("UPDATE rehab_hep_reviewer_assignment SET revoked_by=?,revoked_at=NOW() WHERE tenant_id=? AND patient_id=? AND id=? AND revoked_at IS NULL",
            actor,tenantId(),patient,assignment)!=1) throw ServiceExceptionUtil.exception(HEP_REVIEW_STALE);
    }
    public List<Map<String,Object>> reviewerAssignments(Long patient,Long actor) {
        requireAssignmentManager(patient,actor);
        return jdbcTemplate.queryForList("SELECT a.id,a.episode_id,a.reviewer_user_id,a.assigned_by,a.assigned_at,a.expires_at,a.revoked_at,u.nickname AS reviewer_name FROM rehab_hep_reviewer_assignment a LEFT JOIN system_users u ON u.tenant_id=a.tenant_id AND u.id=a.reviewer_user_id WHERE a.tenant_id=? AND a.patient_id=? ORDER BY a.id DESC",
            tenantId(),patient);
    }
    private void audit(Long prescription,Long version,Long actor,String action,String reason) {
        jdbcTemplate.update("INSERT INTO rehab_hep_prescription_audit(tenant_id,prescription_id,version_id,actor_user_id,action,reason) VALUES(?,?,?,?,?,?)",
            tenantId(),prescription,version,actor,action,reason);
    }
    private Long id(Map<String,Object> row,String key) { return ((Number)row.get(key)).longValue(); }
    private Map<String,Object> lockPrescription(Long prescription) {
        List<Map<String,Object>> rows=jdbcTemplate.queryForList("SELECT p.* FROM rehab_hep_prescription p JOIN rehab_patient patient "+
            "ON patient.id=p.patient_id AND patient.tenant_id=p.tenant_id AND patient.deleted=0 AND COALESCE(patient.data_origin,'REAL')<>'SYNTHETIC_ARCHIVED' "+
            "JOIN rehab_episode ep ON ep.id=p.episode_id AND ep.tenant_id=p.tenant_id AND ep.patient_id=p.patient_id "+
            "AND ep.status IN ('active','paused') AND ep.deleted=0 WHERE p.tenant_id=? AND p.id=? AND p.deleted=0 FOR UPDATE",
            tenantId(),prescription);
        if(rows.size()!=1 || rows.get(0).get("current_version_id")==null) throw ServiceExceptionUtil.exception(PATIENT_NO_PERMISSION);
        return rows.get(0);
    }
    private void checkVersion(Map<String,Object> row,Long version) {
        if(!Objects.equals(id(row,"current_version_id"),version)) throw ServiceExceptionUtil.exception(HEP_REVIEW_STALE);
    }
    private boolean ownsPrescription(Map<String,Object> row,Long actor) {
        return Objects.equals(id(row,"therapist_user_id"),actor) &&
            jdbcTemplate.queryForObject("SELECT COUNT(*) FROM rehab_therapist_assignment WHERE tenant_id=? AND patient_id=? AND therapist_user_id=? AND assign_status='active' AND deleted=0",
                Integer.class,tenantId(),id(row,"patient_id"),actor)>0;
    }
    private void requireReviewer(Map<String,Object> row,Long actor) {
        Long patient=id(row,"patient_id"),episode=id(row,"episode_id");
        boolean assigned=activeReviewer(patient,episode,actor);
        if(!assigned && !dataPermission.canReadPatient(patient,actor)) throw ServiceExceptionUtil.exception(PATIENT_NO_PERMISSION);
        if(Objects.equals(id(row,"therapist_user_id"),actor)) throw ServiceExceptionUtil.exception(HEP_REVIEW_SELF_FORBIDDEN);
        if(!hasExplicitPermission(actor,ISSUE_PERMISSION)) throw ServiceExceptionUtil.exception(HEP_REVIEW_PERMISSION_REQUIRED);
        if(!assigned) throw ServiceExceptionUtil.exception(HEP_REVIEW_ASSIGNMENT_REQUIRED);
    }
    @Transactional(rollbackFor=Exception.class)
    public void submitPrescription(Long prescription,Long version,Long actor) {
        Map<String,Object> row=lockPrescription(prescription);
        if(!ownsPrescription(row,actor)) throw ServiceExceptionUtil.exception(PATIENT_NO_PERMISSION);
        checkVersion(row,version);
        lockPatient(id(row,"patient_id"));
        if("SUBMITTED".equals(row.get("status"))) return;
        if(!"DRAFT".equals(row.get("status"))) throw ServiceExceptionUtil.exception(HEP_REVIEW_STALE);
        List<Long> reviewers=jdbcTemplate.queryForList("SELECT DISTINCT reviewer_user_id FROM rehab_hep_reviewer_assignment WHERE tenant_id=? "+
            "AND patient_id=? AND (episode_id IS NULL OR episode_id=?) AND reviewer_user_id<>? AND revoked_at IS NULL "+
            "AND (expires_at IS NULL OR expires_at>CURRENT_TIMESTAMP)",Long.class,tenantId(),id(row,"patient_id"),id(row,"episode_id"),actor);
        if(reviewers.stream().noneMatch(r->hasExplicitPermission(r,ISSUE_PERMISSION)))
            throw ServiceExceptionUtil.exception(HEP_REVIEW_ASSIGNMENT_REQUIRED);
        changeState(prescription,version,"DRAFT","SUBMITTED",actor);
        audit(prescription,version,actor,"SUBMITTED",null);
    }
    private void changeState(Long prescription,Long version,String from,String to,Long actor) {
        if(jdbcTemplate.update("UPDATE rehab_hep_prescription_version SET status=?,updater=? WHERE tenant_id=? AND id=? AND prescription_id=? AND status=? AND deleted=0",
            to,String.valueOf(actor),tenantId(),version,prescription,from)!=1 ||
           jdbcTemplate.update("UPDATE rehab_hep_prescription SET status=?,updater=? WHERE tenant_id=? AND id=? AND current_version_id=? AND status=? AND deleted=0",
            to,String.valueOf(actor),tenantId(),prescription,version,from)!=1)
            throw ServiceExceptionUtil.exception(HEP_REVIEW_STALE);
    }
    @Transactional(rollbackFor=Exception.class)
    public void returnPrescription(Long prescription,Long version,Long actor,String reason) {
        Map<String,Object> row=lockPrescription(prescription);
        lockPatient(id(row,"patient_id"));
        requireReviewer(row,actor);
        checkVersion(row,version);
        if(!"SUBMITTED".equals(row.get("status"))) throw ServiceExceptionUtil.exception(HEP_REVIEW_STALE);
        if(StrUtil.isBlank(reason)||reason.length()>1000) throw ServiceExceptionUtil.exception(HEP_PRESCRIPTION_INVALID);
        changeState(prescription,version,"SUBMITTED","RETURNED",actor);
        audit(prescription,version,actor,"RETURNED",reason);
    }
    public List<Map<String,Object>> listPrescriptions(Long patient,Long episode,Long actor) {
        boolean canReview=hasExplicitPermission(actor,ISSUE_PERMISSION);
        List<Map<String,Object>> rows=jdbcTemplate.queryForList("SELECT p.id,p.patient_id,p.episode_id,p.prescription_no,p.therapist_user_id,p.current_version_id,p.start_date,p.end_date,p.status,v.issued_by,v.issued_time,author.nickname AS author_name,signer.nickname AS signer_name "+
            "FROM rehab_hep_prescription p JOIN rehab_hep_prescription_version v ON v.tenant_id=p.tenant_id AND v.id=p.current_version_id AND v.deleted=0 "+
            "JOIN rehab_patient pt ON pt.tenant_id=p.tenant_id AND pt.id=p.patient_id AND pt.deleted=0 AND COALESCE(pt.data_origin,'REAL')<>'SYNTHETIC_ARCHIVED' "+
            "LEFT JOIN system_users author ON author.tenant_id=p.tenant_id AND author.id=p.therapist_user_id "+
            "LEFT JOIN system_users signer ON signer.tenant_id=p.tenant_id AND signer.id=v.issued_by "+
            "WHERE p.tenant_id=? AND p.patient_id=? AND p.episode_id=? AND p.deleted=0 ORDER BY p.id DESC",
            tenantId(),patient,episode);
        boolean assigned=canReview && activeReviewer(patient,episode,actor);
        rows.removeIf(row->!ownsPrescription(row,actor) && !(assigned && !Objects.equals(id(row,"therapist_user_id"),actor) && !"DRAFT".equals(row.get("status"))));
        for(Map<String,Object> row:rows) {
            Long version=id(row,"current_version_id");
            row.put("items",jdbcTemplate.queryForList("SELECT i.exercise_id,i.training_day_no,i.group_code,i.sort_order,i.dosage_json,i.instruction_text,i.pain_limit_rule,e.name "+
                "FROM rehab_hep_prescription_item i JOIN rehab_hep_exercise e ON e.tenant_id=i.tenant_id AND e.id=i.exercise_id "+
                "WHERE i.tenant_id=? AND i.version_id=? AND i.deleted=0 ORDER BY i.training_day_no,i.sort_order",tenantId(),version));
            row.put("audit",jdbcTemplate.queryForList("SELECT a.version_id,a.actor_user_id,a.action,a.reason,a.occurred_at,u.nickname AS actor_name FROM rehab_hep_prescription_audit a LEFT JOIN system_users u ON u.tenant_id=a.tenant_id AND u.id=a.actor_user_id WHERE a.tenant_id=? AND a.prescription_id=? ORDER BY a.id",tenantId(),id(row,"id")));
            List<Map<String,Object>> reviewers=jdbcTemplate.queryForList("SELECT DISTINCT a.reviewer_user_id,u.nickname AS reviewer_name FROM rehab_hep_reviewer_assignment a JOIN system_users u ON u.tenant_id=a.tenant_id AND u.id=a.reviewer_user_id WHERE a.tenant_id=? AND a.patient_id=? AND (a.episode_id IS NULL OR a.episode_id=?) AND a.reviewer_user_id<>? AND a.revoked_at IS NULL AND (a.expires_at IS NULL OR a.expires_at>CURRENT_TIMESTAMP)",
                tenantId(),patient,episode,id(row,"therapist_user_id"));
            reviewers.removeIf(r->!hasExplicitPermission(id(r,"reviewer_user_id"),ISSUE_PERMISSION));
            row.put("eligible_reviewers",reviewers);
        }
        return rows;
    }

    private Long tenantId() {
        return TenantContextHolder.getRequiredTenantId();
    }

    public List<Map<String, Object>> listReviewedExercises() {
        return jdbcTemplate.queryForList("SELECT id,exercise_code,name,body_region,target_deficit," +
                "instruction_text,media_url,source_type,source_reference,license_status " +
                "FROM rehab_hep_exercise WHERE tenant_id=? AND status='REVIEWED' AND deleted=0 " +
                "ORDER BY name", tenantId());
    }

    public List<Map<String, Object>> listDraftExercises() {
        return jdbcTemplate.queryForList("SELECT id,exercise_code,name,body_region,target_deficit," +
                "instruction_text,media_url,source_type,source_reference,license_status,creator " +
                "FROM rehab_hep_exercise WHERE tenant_id=? AND status='DRAFT' AND deleted=0 " +
                "ORDER BY id DESC", tenantId());
    }

    public List<Map<String, Object>> listTemplates() {
        return jdbcTemplate.queryForList("SELECT id,template_no,name,goal,protocol_version,status,reviewed_by,reviewed_time " +
                "FROM rehab_hep_template WHERE tenant_id=? AND deleted=0 ORDER BY name", tenantId());
    }

    @Transactional(rollbackFor = Exception.class)
    @SuppressWarnings("unchecked")
    public Long createTemplate(Map<String, Object> body, Long userId) {
        String no = text(body, "templateNo");
        String name = text(body, "name");
        if (StrUtil.isBlank(no) || StrUtil.isBlank(name)) {
            throw ServiceExceptionUtil.exception(APP_PATIENT_INVITATION_INVALID);
        }
        Long templateId = insertAndReturnId("INSERT INTO rehab_hep_template " +
                "(tenant_id,template_no,name,goal,protocol_version,creator,updater) VALUES (?,?,?,?,?,?,?)",
                tenantId(), no, name, text(body, "goal"), text(body, "protocolVersion"),
                String.valueOf(userId), String.valueOf(userId));
        List<Map<String, Object>> items = (List<Map<String, Object>>) body.get("items");
        if (items != null) {
            for (int i = 0; i < items.size(); i++) {
                Map<String, Object> item = items.get(i);
                jdbcTemplate.update("INSERT INTO rehab_hep_template_item " +
                        "(tenant_id,template_id,exercise_id,training_day_no,group_code,sort_order,dosage_json,instruction_text,creator,updater) " +
                        "VALUES (?,?,?,?,?,?,?,?,?,?)", tenantId(), templateId, number(item, "exerciseId"),
                        Optional.ofNullable(number(item, "trainingDayNo")).orElse(1L),
                        StrUtil.blankToDefault(text(item, "groupCode"), "A"),
                        Optional.ofNullable(number(item, "sortOrder")).orElse((long) i + 1),
                        text(item, "dosageJson"), text(item, "instructionText"), String.valueOf(userId), String.valueOf(userId));
            }
        }
        return templateId;
    }

    @Transactional(rollbackFor = Exception.class)
    public Long createExercise(Map<String, Object> body, Long userId) {
        String code = text(body, "exerciseCode");
        String name = text(body, "name");
        if (StrUtil.isBlank(code) || StrUtil.isBlank(name)) {
            throw ServiceExceptionUtil.exception(APP_PATIENT_INVITATION_INVALID);
        }
        return insertAndReturnId("INSERT INTO rehab_hep_exercise " +
                "(tenant_id,exercise_code,name,body_region,target_deficit,instruction_text,contraindications,media_url,source_type,source_reference,license_status,creator,updater) " +
                "VALUES (?,?,?,?,?,?,?,?,?,?,?, ?, ?)", tenantId(), code, name, text(body, "bodyRegion"),
                text(body, "targetDeficit"), text(body, "instructionText"), text(body, "contraindications"),
                text(body, "mediaUrl"), text(body, "sourceType"), text(body, "sourceReference"),
                StrUtil.blankToDefault(text(body, "licenseStatus"), "PENDING"), String.valueOf(userId), String.valueOf(userId));
    }

    public void reviewExercise(Long exerciseId, Long userId) {
        int updated = jdbcTemplate.update("UPDATE rehab_hep_exercise SET status='REVIEWED',reviewed_by=?,reviewed_time=NOW(),updater=? " +
                "WHERE tenant_id=? AND id=? AND status='DRAFT' AND deleted=0", userId, String.valueOf(userId), tenantId(), exerciseId);
        if (updated != 1) {
            throw ServiceExceptionUtil.exception(PATIENT_NOT_EXISTS);
        }
    }

    @Transactional(rollbackFor = Exception.class)
    public Long createPrescription(Map<String, Object> body, Long therapistUserId) {
        Long patientId = number(body, "patientId");
        Long episodeId = number(body, "episodeId");
        java.sql.Date startDate = date(body, "startDate");
        java.sql.Date endDate = date(body, "endDate");
        List<Map<String, Object>> items = prescriptionItems(body);
        if (patientId == null || patientId <= 0 || episodeId == null || episodeId <= 0 ||
                therapistUserId == null || therapistUserId <= 0 || startDate == null ||
                (endDate != null && endDate.before(startDate))) {
            throw ServiceExceptionUtil.exception(HEP_PRESCRIPTION_INVALID);
        }
        if (jdbcTemplate.queryForObject("SELECT COUNT(*) FROM rehab_patient WHERE id=? AND tenant_id=? AND deleted=0 AND COALESCE(data_origin,'REAL')<>'SYNTHETIC_ARCHIVED'",
                    Integer.class,patientId,tenantId()) != 1 ||
                jdbcTemplate.queryForObject("SELECT COUNT(*) FROM rehab_episode WHERE id=? AND tenant_id=? AND patient_id=? AND status IN ('active','paused') AND deleted=0",
                    Integer.class,episodeId,tenantId(),patientId) != 1 ||
                jdbcTemplate.queryForObject("SELECT COUNT(*) FROM rehab_therapist_assignment WHERE patient_id=? AND tenant_id=? AND therapist_user_id=? AND assign_status='active' AND deleted=0",
                    Integer.class,patientId,tenantId(),therapistUserId) < 1) {
            throw ServiceExceptionUtil.exception(PATIENT_NOT_EXISTS);
        }
        validateItems(items,startDate,endDate);
        String no = StrUtil.blankToDefault(text(body, "prescriptionNo"), "HEP-" + UUID.randomUUID());
        if (no.length() > 64) {
            throw ServiceExceptionUtil.exception(HEP_PRESCRIPTION_INVALID);
        }
        Long prescriptionId = insertAndReturnId("INSERT INTO rehab_hep_prescription " +
                "(tenant_id,prescription_no,patient_id,episode_id,core_plan_id,therapist_user_id,template_id,start_date,end_date,creator,updater) " +
                "VALUES (?,?,?,?,?,?,?,?,?,?,?)", tenantId(), no, patientId, episodeId, number(body, "corePlanId"),
                therapistUserId, number(body, "templateId"), startDate, endDate,
                String.valueOf(therapistUserId), String.valueOf(therapistUserId));
        Long versionId = insertAndReturnId("INSERT INTO rehab_hep_prescription_version " +
                "(tenant_id,prescription_id,version_no,status,change_reason,source_template_id,creator,updater) VALUES (?,?,1,'DRAFT',?,?,?,?)",
                tenantId(), prescriptionId, text(body, "changeReason"), number(body, "templateId"),
                String.valueOf(therapistUserId), String.valueOf(therapistUserId));
        jdbcTemplate.update("UPDATE rehab_hep_prescription SET current_version_id=? WHERE tenant_id=? AND id=?",
                versionId, tenantId(), prescriptionId);
        saveItems(items,versionId,therapistUserId);
        audit(prescriptionId,versionId,therapistUserId,"CREATED",null);
        return prescriptionId;
    }
    private void validateItems(List<Map<String,Object>> items,java.sql.Date startDate,java.sql.Date endDate) {
        if(startDate==null || (endDate!=null && endDate.before(startDate))) throw ServiceExceptionUtil.exception(HEP_PRESCRIPTION_INVALID);
        int maxTrainingDayNo = maxTrainingDayNo(startDate, endDate);
        for (int i = 0; i < items.size(); i++) {
            Map<String, Object> item = items.get(i);
            Long exerciseId = number(item, "exerciseId");
            Long day = Optional.ofNullable(number(item, "trainingDayNo")).orElse(1L);
            Long sort = Optional.ofNullable(number(item, "sortOrder")).orElse((long) i + 1);
            String group = StrUtil.blankToDefault(text(item, "groupCode"), "A");
            if (exerciseId == null || exerciseId <= 0 || day < 1 || day > maxTrainingDayNo || sort < 1 || sort > 1000 ||
                    group.length() > 64 || jdbcTemplate.queryForObject("SELECT COUNT(*) FROM rehab_hep_exercise " +
                    "WHERE tenant_id=? AND id=? AND status='REVIEWED' AND deleted=0", Integer.class, tenantId(), exerciseId) != 1) {
                throw ServiceExceptionUtil.exception(HEP_PRESCRIPTION_INVALID);
            }
            validateDosage(text(item, "dosageJson"));
        }
    }
    private void saveItems(List<Map<String,Object>> items,Long versionId,Long therapistUserId) {
        for (int i = 0; i < items.size(); i++) {
            Map<String, Object> item = items.get(i);
            jdbcTemplate.update("INSERT INTO rehab_hep_prescription_item " +
                    "(tenant_id,version_id,exercise_id,training_day_no,group_code,sort_order,dosage_json,instruction_text,pain_limit_rule,creator,updater) " +
                    "VALUES (?,?,?,?,?,?,?,?,?,?,?)", tenantId(), versionId, number(item, "exerciseId"),
                    Optional.ofNullable(number(item, "trainingDayNo")).orElse(1L),
                    StrUtil.blankToDefault(text(item, "groupCode"), "A"),
                    Optional.ofNullable(number(item, "sortOrder")).orElse((long) i + 1),
                    text(item, "dosageJson"), text(item, "instructionText"), text(item, "painLimitRule"),
                    String.valueOf(therapistUserId), String.valueOf(therapistUserId));
        }
    }

    @Transactional(rollbackFor=Exception.class)
    public Long revisePrescription(Long prescription,Long expectedVersion,Long actor,Map<String,Object> body) {
        Map<String,Object> row=lockPrescription(prescription);
        if(!ownsPrescription(row,actor)) throw ServiceExceptionUtil.exception(PATIENT_NO_PERMISSION);
        checkVersion(row,expectedVersion);
        String status=String.valueOf(row.get("status"));
        if(!Set.of("DRAFT","RETURNED").contains(status)) throw ServiceExceptionUtil.exception(HEP_REVIEW_STALE);
        java.sql.Date start=date(body,"startDate"),end=date(body,"endDate");
        List<Map<String,Object>> items=prescriptionItems(body);
        validateItems(items,start,end);
        String reason=text(body,"changeReason");
        if(reason!=null && reason.length()>1000) throw ServiceExceptionUtil.exception(HEP_PRESCRIPTION_INVALID);
        Integer versionNo=jdbcTemplate.queryForObject("SELECT version_no FROM rehab_hep_prescription_version WHERE tenant_id=? AND id=? AND prescription_id=? AND deleted=0",
            Integer.class,tenantId(),expectedVersion,prescription);
        Long next=insertAndReturnId("INSERT INTO rehab_hep_prescription_version(tenant_id,prescription_id,version_no,status,change_reason,creator,updater) VALUES(?,?,?,'DRAFT',?,?,?)",
            tenantId(),prescription,versionNo+1,reason,String.valueOf(actor),String.valueOf(actor));
        saveItems(items,next,actor);
        if(jdbcTemplate.update("UPDATE rehab_hep_prescription SET current_version_id=?,start_date=?,end_date=?,status='DRAFT',updater=? WHERE tenant_id=? AND id=? AND current_version_id=? AND status=?",
            next,start,end,String.valueOf(actor),tenantId(),prescription,expectedVersion,status)!=1)
            throw ServiceExceptionUtil.exception(HEP_REVIEW_STALE);
        audit(prescription,next,actor,"REVISED",reason);
        return next;
    }

    @Transactional(rollbackFor = Exception.class)
    public void issuePrescription(Long prescriptionId, Long expectedVersion, Long therapistUserId) {
        Map<String,Object> prescription=lockPrescription(prescriptionId);
        lockPatient(id(prescription,"patient_id"));
        requireReviewer(prescription,therapistUserId);
        checkVersion(prescription,expectedVersion);
        if(!"SUBMITTED".equals(prescription.get("status"))) throw ServiceExceptionUtil.exception(HEP_REVIEW_STALE);
        Long versionId = ((Number) prescription.get("current_version_id")).longValue();
        java.sql.Date startDate = (java.sql.Date) prescription.get("start_date");
        java.sql.Date endDate = (java.sql.Date) prescription.get("end_date");
        int maxTrainingDayNo = maxTrainingDayNo(startDate, endDate);
        List<Map<String, Object>> items = jdbcTemplate.queryForList("SELECT i.training_day_no,i.group_code,i.dosage_json," +
                "(SELECT COUNT(*) FROM rehab_hep_exercise e WHERE e.tenant_id=i.tenant_id AND e.id=i.exercise_id " +
                "AND e.status='REVIEWED' AND e.deleted=0) AS exercise_valid " +
                "FROM rehab_hep_prescription_item i WHERE i.tenant_id=? AND i.version_id=? AND i.deleted=0 " +
                "ORDER BY i.training_day_no,i.sort_order", tenantId(), versionId);
        if (items.isEmpty() || items.size() > MAX_PRESCRIPTION_ITEMS) {
            throw ServiceExceptionUtil.exception(HEP_PRESCRIPTION_INVALID);
        }
        for (Map<String, Object> item : items) {
            int day = ((Number) item.get("training_day_no")).intValue();
            String group = String.valueOf(item.get("group_code"));
            int exerciseValid = ((Number) item.get("exercise_valid")).intValue();
            if (exerciseValid != 1 || day < 1 || day > maxTrainingDayNo ||
                    StrUtil.isBlank(group) || group.length() > 64) {
                throw ServiceExceptionUtil.exception(HEP_PRESCRIPTION_INVALID);
            }
            validateDosage(String.valueOf(item.get("dosage_json")));
        }
        if (jdbcTemplate.update("UPDATE rehab_hep_prescription_version SET status='ISSUED',issued_by=?,issued_time=NOW(),reviewed_by=?,reviewed_time=NOW() " +
                "WHERE tenant_id=? AND id=? AND prescription_id=? AND status='SUBMITTED' AND deleted=0",
                therapistUserId,therapistUserId,tenantId(),versionId,prescriptionId) != 1 ||
            jdbcTemplate.update("UPDATE rehab_hep_prescription SET status='ISSUED',core_sync_status='PENDING' WHERE tenant_id=? AND id=? AND current_version_id=? AND status='SUBMITTED' AND deleted=0",
                tenantId(),prescriptionId,versionId) != 1) {
            throw ServiceExceptionUtil.exception(PATIENT_NOT_EXISTS);
        }
        Set<Integer> days = new LinkedHashSet<>();
        audit(prescriptionId,versionId,therapistUserId,"ISSUED",null);
        for (Map<String, Object> item : items) {
            days.add(((Number) item.get("training_day_no")).intValue());
        }
        for (Integer day : days) {
            Long dayId = insertAndReturnId("INSERT IGNORE INTO rehab_hep_training_day " +
                    "(tenant_id,version_id,day_no,status,creator,updater) VALUES (?,?,?,'PENDING',?,?)",
                    tenantId(), versionId, day, String.valueOf(therapistUserId), String.valueOf(therapistUserId));
            for (Map<String, Object> item : items) {
                if (((Number) item.get("training_day_no")).intValue() == day) {
                    jdbcTemplate.update("INSERT IGNORE INTO rehab_hep_training_group " +
                            "(tenant_id,training_day_id,group_code,group_name,sort_order,creator,updater) VALUES (?,?,?, ?,?, ?,?)",
                            tenantId(), dayId, item.get("group_code"), item.get("group_code"), 1,
                            String.valueOf(therapistUserId), String.valueOf(therapistUserId));
                }
            }
        }
    }

    public Map<String, Object> currentForPatient(Long patientId) {
        List<Map<String, Object>> plans = jdbcTemplate.queryForList("SELECT id,prescription_no,patient_id,episode_id,current_version_id,start_date,end_date " +
                "FROM rehab_hep_prescription WHERE tenant_id=? AND patient_id=? AND status='ISSUED' AND deleted=0 " +
                "AND (start_date IS NULL OR start_date<=CURRENT_DATE) AND (end_date IS NULL OR end_date>=CURRENT_DATE) " +
                "ORDER BY id DESC LIMIT 1", tenantId(), patientId);
        if (plans.isEmpty()) return Collections.emptyMap();
        Map<String, Object> plan = new LinkedHashMap<>(plans.get(0));
        Long versionId = ((Number) plan.get("current_version_id")).longValue();
        plan.put("items", jdbcTemplate.queryForList("SELECT i.exercise_id,e.exercise_code,e.name,i.training_day_no,i.group_code,i.sort_order,i.dosage_json,i.instruction_text,i.pain_limit_rule " +
                "FROM rehab_hep_prescription_item i JOIN rehab_hep_exercise e ON e.id=i.exercise_id AND e.tenant_id=i.tenant_id " +
                "WHERE i.tenant_id=? AND i.version_id=? AND i.deleted=0 ORDER BY i.training_day_no,i.sort_order", tenantId(), versionId));
        return plan;
    }

    @Transactional(rollbackFor = Exception.class)
    public Long submitFeedback(Map<String, Object> body, Long appUserId) {
        if (appUserId == null || appUserId <= 0) {
            throw ServiceExceptionUtil.exception(APP_PATIENT_BINDING_REQUIRED);
        }
        RehabPatientUserBindingDO binding = bindingMapper.selectActiveByAppUserId(appUserId);
        if (binding == null || binding.getPatientId() == null || binding.getPatientId() <= 0) {
            throw ServiceExceptionUtil.exception(APP_PATIENT_BINDING_REQUIRED);
        }
        Long patientId = binding.getPatientId();
        Long prescriptionId = number(body, "prescriptionId");
        Long versionId = number(body, "versionId");
        if (prescriptionId == null || prescriptionId <= 0 || versionId == null || versionId <= 0) {
            throw ServiceExceptionUtil.exception(HEP_FEEDBACK_INVALID);
        }
        Integer count = jdbcTemplate.queryForObject("SELECT COUNT(*) FROM rehab_hep_prescription p " +
                "JOIN rehab_hep_prescription_version v ON v.tenant_id=p.tenant_id AND v.prescription_id=p.id " +
                "WHERE p.tenant_id=? AND p.id=? AND p.patient_id=? AND p.status='ISSUED' AND p.deleted=0 " +
                "AND v.id=? AND v.status='ISSUED' AND v.deleted=0",
                Integer.class, tenantId(), prescriptionId, patientId, versionId);
        if (count == null || count != 1) throw ServiceExceptionUtil.exception(PATIENT_NO_PERMISSION);
        Long trainingDayId = number(body, "trainingDayId");
        String groupCode = text(body, "groupCode");
        if (trainingDayId != null) {
            if (trainingDayId <= 0 || jdbcTemplate.queryForObject("SELECT COUNT(*) FROM rehab_hep_training_day " +
                    "WHERE tenant_id=? AND id=? AND version_id=? AND deleted=0", Integer.class,
                    tenantId(), trainingDayId, versionId) != 1) {
                throw ServiceExceptionUtil.exception(HEP_FEEDBACK_INVALID);
            }
            if (StrUtil.isNotBlank(groupCode) && jdbcTemplate.queryForObject("SELECT COUNT(*) FROM rehab_hep_training_group " +
                    "WHERE tenant_id=? AND training_day_id=? AND group_code=? AND deleted=0", Integer.class,
                    tenantId(), trainingDayId, groupCode) != 1) {
                throw ServiceExceptionUtil.exception(HEP_FEEDBACK_INVALID);
            }
        } else if (StrUtil.isNotBlank(groupCode)) {
            throw ServiceExceptionUtil.exception(HEP_FEEDBACK_INVALID);
        }
        BigDecimal painBefore = decimal(body, "painBefore", BigDecimal.ZERO, BigDecimal.TEN);
        BigDecimal painAfter = decimal(body, "painAfter", BigDecimal.ZERO, BigDecimal.TEN);
        BigDecimal rpe = decimal(body, "rpe", BigDecimal.ONE, BigDecimal.TEN);
        String completion = StrUtil.blankToDefault(text(body, "completionStatus"), "COMPLETED");
        String feedbackText = text(body, "feedbackText");
        Object abnormal = body == null ? null : body.get("abnormalFlag");
        if (!Set.of("COMPLETED", "SKIPPED", "STOPPED_RISK").contains(completion) ||
                (feedbackText != null && feedbackText.length() > 2000) ||
                (abnormal != null && !(abnormal instanceof Boolean))) {
            throw ServiceExceptionUtil.exception(HEP_FEEDBACK_INVALID);
        }
        return insertAndReturnId("INSERT INTO rehab_hep_execution_feedback " +
                "(tenant_id,patient_id,prescription_id,version_id,training_day_id,group_code,submitted_by_member_id,completion_status,pain_before,pain_after,rpe,abnormal_flag,feedback_text,creator,updater) " +
                "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", tenantId(), patientId, prescriptionId, versionId,
                trainingDayId, groupCode, appUserId, completion, painBefore, painAfter,
                rpe, Boolean.TRUE.equals(abnormal) ? 1 : 0, feedbackText,
                String.valueOf(appUserId), String.valueOf(appUserId));
    }

    @Transactional(rollbackFor = Exception.class)
    public void reviewFeedback(Long feedbackId, Long therapistUserId, String status) {
        String reviewStatus = StrUtil.blankToDefault(status, "REVIEWED");
        if (feedbackId == null || feedbackId <= 0 || therapistUserId == null || therapistUserId <= 0 ||
                !"REVIEWED".equals(reviewStatus)) {
            throw ServiceExceptionUtil.exception(HEP_FEEDBACK_INVALID);
        }
        int updated = jdbcTemplate.update("UPDATE rehab_hep_execution_feedback SET therapist_review_status=?,reviewed_by=?,reviewed_time=NOW(),core_sync_status='SYNCED',updater=? " +
                "WHERE tenant_id=? AND id=? AND therapist_review_status='PENDING' AND deleted=0 " +
                "AND EXISTS (SELECT 1 FROM rehab_therapist_assignment a WHERE a.tenant_id=rehab_hep_execution_feedback.tenant_id " +
                "AND a.patient_id=rehab_hep_execution_feedback.patient_id AND a.therapist_user_id=? " +
                "AND a.assign_status='active' AND a.deleted=0)", reviewStatus, therapistUserId,
                String.valueOf(therapistUserId), tenantId(), feedbackId, therapistUserId);
        if (updated != 1) {
            throw ServiceExceptionUtil.exception(HEP_FEEDBACK_REVIEW_FORBIDDEN);
        }
    }

    private List<Map<String, Object>> prescriptionItems(Map<String, Object> body) {
        Object raw = body == null ? null : body.get("items");
        if (!(raw instanceof List<?>)) {
            throw ServiceExceptionUtil.exception(HEP_PRESCRIPTION_INVALID);
        }
        List<?> list = (List<?>) raw;
        if (list.isEmpty() || list.size() > MAX_PRESCRIPTION_ITEMS) {
            throw ServiceExceptionUtil.exception(HEP_PRESCRIPTION_INVALID);
        }
        List<Map<String, Object>> items = new ArrayList<>();
        for (Object value : list) {
            if (!(value instanceof Map<?, ?>)) {
                throw ServiceExceptionUtil.exception(HEP_PRESCRIPTION_INVALID);
            }
            Map<?, ?> map = (Map<?, ?>) value;
            Map<String, Object> item = new HashMap<>();
            for (Map.Entry<?, ?> entry : map.entrySet()) {
                if (!(entry.getKey() instanceof String)) {
                    throw ServiceExceptionUtil.exception(HEP_PRESCRIPTION_INVALID);
                }
                String key = (String) entry.getKey();
                item.put(key, entry.getValue());
            }
            items.add(item);
        }
        return items;
    }

    private void validateDosage(String raw) {
        if (StrUtil.isBlank(raw)) throw ServiceExceptionUtil.exception(HEP_PRESCRIPTION_INVALID);
        try {
            JsonNode dosage = objectMapper.readTree(raw);
            if (dosage == null || !dosage.isObject()) throw ServiceExceptionUtil.exception(HEP_PRESCRIPTION_INVALID);
            dosageInteger(dosage, "sets", 1, 20, true);
            Integer reps = dosageInteger(dosage, "reps", 1, 1000, false);
            Integer duration = dosageInteger(dosage, "duration", 1, 1000, false);
            if (reps == null && duration == null) throw ServiceExceptionUtil.exception(HEP_PRESCRIPTION_INVALID);
            dosageInteger(dosage, "allowedPain", 0, 10, false);
            dosageInteger(dosage, "rest", 0, 1000, false);
            dosageInteger(dosage, "targetRpe", 1, 10, false);
        } catch (com.fasterxml.jackson.core.JsonProcessingException error) {
            throw ServiceExceptionUtil.exception(HEP_PRESCRIPTION_INVALID);
        }
    }

    private static int maxTrainingDayNo(java.sql.Date startDate, java.sql.Date endDate) {
        if (startDate == null) return 0;
        if (endDate == null) return 31;
        long inclusiveDays = ChronoUnit.DAYS.between(startDate.toLocalDate(), endDate.toLocalDate()) + 1;
        return (int) Math.min(31, inclusiveDays);
    }

    private static Integer dosageInteger(JsonNode dosage, String field, int min, int max, boolean required) {
        JsonNode value = dosage.get(field);
        if (value == null || value.isNull()) {
            if (required) throw ServiceExceptionUtil.exception(HEP_PRESCRIPTION_INVALID);
            return null;
        }
        if (!value.isIntegralNumber() || !value.canConvertToInt()) {
            throw ServiceExceptionUtil.exception(HEP_PRESCRIPTION_INVALID);
        }
        int number = value.intValue();
        if (number < min || number > max) throw ServiceExceptionUtil.exception(HEP_PRESCRIPTION_INVALID);
        return number;
    }

    private static BigDecimal decimal(Map<String, Object> body, String key, BigDecimal min, BigDecimal max) {
        Object value = body == null ? null : body.get(key);
        if (value == null) return null;
        try {
            BigDecimal number = new BigDecimal(String.valueOf(value)).setScale(1, RoundingMode.UNNECESSARY);
            if (number.compareTo(min) < 0 || number.compareTo(max) > 0) {
                throw ServiceExceptionUtil.exception(HEP_FEEDBACK_INVALID);
            }
            return number;
        } catch (NumberFormatException | ArithmeticException error) {
            throw ServiceExceptionUtil.exception(HEP_FEEDBACK_INVALID);
        }
    }
    private Long insertAndReturnId(String sql, Object... args) {
        KeyHolder holder = new GeneratedKeyHolder();
        jdbcTemplate.update(connection -> {
            PreparedStatement ps = connection.prepareStatement(sql, new String[]{"id"});
            for (int i = 0; i < args.length; i++) ps.setObject(i + 1, args[i]);
            return ps;
        }, holder);
        return holder.getKey() == null ? null : holder.getKey().longValue();
    }

    private static String text(Map<String, Object> body, String key) {
        Object value = body == null ? null : body.get(key);
        return value == null ? null : String.valueOf(value);
    }

    private static Long number(Map<String, Object> body, String key) {
        Object value = body == null ? null : body.get(key);
        if (value == null) return null;
        try {
            return new BigDecimal(String.valueOf(value)).longValueExact();
        } catch (NumberFormatException | ArithmeticException ignored) {
            return null;
        }
    }

    private static java.sql.Date date(Map<String, Object> body, String key) {
        String value = text(body, key);
        if (StrUtil.isBlank(value)) return null;
        try {
            return java.sql.Date.valueOf(LocalDate.parse(value));
        } catch (DateTimeParseException error) {
            throw ServiceExceptionUtil.exception(HEP_PRESCRIPTION_INVALID);
        }
    }
}
