package cn.iocoder.yudao.module.rehab.service.hep;

import cn.iocoder.yudao.framework.tenant.core.context.TenantContextHolder;
import cn.iocoder.yudao.module.rehab.controller.admin.hep.RehabHepBridgeController;
import cn.iocoder.yudao.module.rehab.dal.dataobject.binding.RehabPatientUserBindingDO;
import cn.iocoder.yudao.module.rehab.dal.mysql.binding.RehabPatientUserBindingMapper;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;
import org.springframework.test.util.ReflectionTestUtils;
import static org.mockito.Mockito.*;
import java.time.LocalDate;
import java.util.*;
import static org.junit.jupiter.api.Assertions.*;
import static cn.iocoder.yudao.module.rehab.enums.ErrorCodeConstants.*;

/** Disposable H2 database: Core actually creates, reviews, issues and exports
 * a prescription through its real domain service and private port. */
class RehabHepPrescriptionFlowTest {
    @AfterEach void resetTenant(){TenantContextHolder.clear();}
    @SuppressWarnings("unchecked")
    @Test void coreDraftIssuedFeedbackAndExportEnforceVersionDoseAndTherapistScope() throws Exception {
        JdbcDataSource data=new JdbcDataSource();
        data.setURL("jdbc:h2:mem:corehep"+System.nanoTime()+";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        JdbcTemplate db=new JdbcTemplate(data);
        db.execute("CREATE TABLE rehab_patient(id BIGINT PRIMARY KEY,tenant_id BIGINT,phone VARCHAR(32),data_origin VARCHAR(32),deleted BOOLEAN DEFAULT FALSE)");
        db.execute("CREATE TABLE rehab_episode(id BIGINT PRIMARY KEY,tenant_id BIGINT,patient_id BIGINT,primary_therapist_user_id BIGINT,status VARCHAR(20),deleted BOOLEAN DEFAULT FALSE)");
        db.execute("CREATE TABLE rehab_therapist_assignment(tenant_id BIGINT,patient_id BIGINT,therapist_user_id BIGINT,assign_status VARCHAR(20),deleted BOOLEAN DEFAULT FALSE)");
        db.execute("CREATE TABLE system_users(id BIGINT,tenant_id BIGINT,nickname VARCHAR(64),status INT DEFAULT 0,deleted BOOLEAN DEFAULT FALSE)");
        db.execute("CREATE TABLE system_user_role(user_id BIGINT,role_id BIGINT,tenant_id BIGINT,deleted BOOLEAN DEFAULT FALSE)");
        db.execute("CREATE TABLE system_role(id BIGINT,tenant_id BIGINT,status INT DEFAULT 0,deleted BOOLEAN DEFAULT FALSE)");
        db.execute("CREATE TABLE system_role_menu(role_id BIGINT,menu_id BIGINT,tenant_id BIGINT,deleted BOOLEAN DEFAULT FALSE)");
        db.execute("CREATE TABLE system_menu(id BIGINT,permission VARCHAR(100),status INT DEFAULT 0,deleted BOOLEAN DEFAULT FALSE)");
        db.execute("CREATE TABLE rehab_hep_reviewer_assignment(id BIGINT AUTO_INCREMENT PRIMARY KEY,tenant_id BIGINT,patient_id BIGINT,episode_id BIGINT,reviewer_user_id BIGINT,assigned_by BIGINT,assigned_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,expires_at TIMESTAMP,revoked_by BIGINT,revoked_at TIMESTAMP)");
        db.execute("CREATE TABLE rehab_hep_prescription_audit(id BIGINT AUTO_INCREMENT PRIMARY KEY,tenant_id BIGINT,prescription_id BIGINT,version_id BIGINT,actor_user_id BIGINT,action VARCHAR(20),reason VARCHAR(1000),occurred_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)");
        db.update("INSERT INTO system_users(id,tenant_id) VALUES(205,162),(206,162),(207,162),(208,162),(209,999)");
        db.update("UPDATE system_users SET nickname='QA Author' WHERE id=205");
        db.update("UPDATE system_users SET nickname='QA Reviewer' WHERE id=206");
        db.update("INSERT INTO system_role(id,tenant_id) VALUES(1,162),(2,162),(4,999)");
        db.update("INSERT INTO system_menu(id,permission) VALUES(1,'rehab:hep:prescription:issue'),(2,'rehab:patient:assign')");
        db.update("INSERT INTO system_user_role(user_id,role_id,tenant_id) VALUES(205,1,162),(206,1,162),(207,1,162),(208,2,162),(209,4,999)");
        db.update("INSERT INTO system_role_menu(role_id,menu_id,tenant_id) VALUES(1,1,162),(2,2,162),(4,1,999)");
        db.execute("CREATE TABLE rehab_hep_exercise(id BIGINT AUTO_INCREMENT PRIMARY KEY,tenant_id BIGINT,exercise_code VARCHAR(64),name VARCHAR(200),status VARCHAR(20) DEFAULT 'DRAFT',body_region VARCHAR(128),target_deficit VARCHAR(500),instruction_text VARCHAR(500),contraindications VARCHAR(500),media_url VARCHAR(500),source_type VARCHAR(30),source_reference VARCHAR(500),license_status VARCHAR(30),reviewed_by BIGINT,reviewed_time TIMESTAMP,creator VARCHAR(60),updater VARCHAR(60),deleted BOOLEAN DEFAULT FALSE)");
        db.execute("CREATE TABLE rehab_hep_prescription(id BIGINT AUTO_INCREMENT PRIMARY KEY,tenant_id BIGINT,prescription_no VARCHAR(64),patient_id BIGINT,episode_id BIGINT,core_plan_id BIGINT,therapist_user_id BIGINT,template_id BIGINT,start_date DATE,end_date DATE,creator VARCHAR(60),updater VARCHAR(60),current_version_id BIGINT,status VARCHAR(20) DEFAULT 'DRAFT',core_sync_status VARCHAR(20),deleted BOOLEAN DEFAULT FALSE)");
        db.execute("CREATE TABLE rehab_hep_prescription_version(id BIGINT AUTO_INCREMENT PRIMARY KEY,tenant_id BIGINT,prescription_id BIGINT,version_no INT,status VARCHAR(20),change_reason VARCHAR(200),source_template_id BIGINT,reviewed_by BIGINT,reviewed_time TIMESTAMP,issued_by BIGINT,issued_time TIMESTAMP,creator VARCHAR(60),updater VARCHAR(60),deleted BOOLEAN DEFAULT FALSE)");
        db.execute("CREATE TABLE rehab_hep_prescription_item(id BIGINT AUTO_INCREMENT PRIMARY KEY,tenant_id BIGINT,version_id BIGINT,exercise_id BIGINT,training_day_no INT,group_code VARCHAR(40),sort_order INT,dosage_json VARCHAR(1000),instruction_text VARCHAR(1000),pain_limit_rule VARCHAR(255),creator VARCHAR(60),updater VARCHAR(60),deleted BOOLEAN DEFAULT FALSE)");
        db.execute("CREATE TABLE rehab_hep_training_day(id BIGINT AUTO_INCREMENT PRIMARY KEY,tenant_id BIGINT,version_id BIGINT,day_no INT,status VARCHAR(30),creator VARCHAR(60),updater VARCHAR(60),deleted BOOLEAN DEFAULT FALSE)");
        db.execute("CREATE TABLE rehab_hep_training_group(id BIGINT AUTO_INCREMENT PRIMARY KEY,tenant_id BIGINT,training_day_id BIGINT,group_code VARCHAR(40),group_name VARCHAR(50),sort_order INT,creator VARCHAR(60),updater VARCHAR(60),deleted BOOLEAN DEFAULT FALSE)");
        db.execute("CREATE TABLE rehab_hep_execution_feedback(id BIGINT AUTO_INCREMENT PRIMARY KEY,tenant_id BIGINT,patient_id BIGINT,prescription_id BIGINT,version_id BIGINT,training_day_id BIGINT,group_code VARCHAR(64),submitted_by_member_id BIGINT,completion_status VARCHAR(16),pain_before DECIMAL(4,1),pain_after DECIMAL(4,1),rpe DECIMAL(4,1),abnormal_flag BOOLEAN,feedback_text VARCHAR(2000),therapist_review_status VARCHAR(16) DEFAULT 'PENDING',reviewed_by BIGINT,reviewed_time TIMESTAMP,core_sync_status VARCHAR(16),creator VARCHAR(60),updater VARCHAR(60),deleted BOOLEAN DEFAULT FALSE)");
        db.execute("CREATE TABLE rehab_patient_user_binding(id BIGINT AUTO_INCREMENT PRIMARY KEY,tenant_id BIGINT,patient_id BIGINT,app_user_id BIGINT,phone VARCHAR(32),bind_status VARCHAR(20),deleted BOOLEAN DEFAULT FALSE)");
        db.execute("CREATE TABLE member_user(id BIGINT PRIMARY KEY,tenant_id BIGINT,mobile VARCHAR(11),status INT,deleted BOOLEAN DEFAULT FALSE)");
        db.update("INSERT INTO rehab_patient(id,tenant_id,phone,data_origin) VALUES (202,162,'13800000000','REAL')");
        db.update("INSERT INTO rehab_episode(id,tenant_id,patient_id,primary_therapist_user_id,status) VALUES (203,162,202,205,'active')");
        db.update("INSERT INTO rehab_episode(id,tenant_id,patient_id,primary_therapist_user_id,status) VALUES (210,162,202,205,'active')");
        db.update("INSERT INTO rehab_therapist_assignment(tenant_id,patient_id,therapist_user_id,assign_status) VALUES (162,202,205,'active')");
        RehabHepService clinical=new RehabHepService();
        ReflectionTestUtils.setField(clinical,"jdbcTemplate",db);
        RehabPatientUserBindingMapper bindings=mock(RehabPatientUserBindingMapper.class);
        ReflectionTestUtils.setField(clinical,"bindingMapper",bindings);
        ReflectionTestUtils.setField(clinical,"objectMapper",new ObjectMapper());
        cn.iocoder.yudao.module.rehab.service.RehabDataPermissionService permission=mock(cn.iocoder.yudao.module.rehab.service.RehabDataPermissionService.class);
        when(permission.canReadPatient(eq(202L),anyLong())).thenAnswer(i->((Long)i.getArgument(1))!=999L);
        when(permission.isTenantAdmin(208L)).thenReturn(true);
        ReflectionTestUtils.setField(clinical,"dataPermission",permission);
        TenantContextHolder.setTenantId(162L);
        Long action=clinical.createExercise(Map.of("exerciseCode","HEP_SYNTH_01",
            "name","Synthetic controlled movement","instructionText","Move slowly"),205L);
        assertEquals("DRAFT",db.queryForObject("SELECT status FROM rehab_hep_exercise WHERE id=?",String.class,action));
        assertEquals(1,clinical.listDraftExercises().size());
        clinical.reviewExercise(action,205L);
        assertEquals("REVIEWED",db.queryForObject("SELECT status FROM rehab_hep_exercise WHERE id=?",String.class,action));
        assertTrue(clinical.listDraftExercises().isEmpty());
        assertThrows(RuntimeException.class,()->clinical.reviewExercise(action,205L),
            "A reviewed action cannot be reviewed again or have its reviewer silently replaced");
        Long secondAction=clinical.createExercise(Map.of("exerciseCode","HEP_SYNTH_02",
            "name","Synthetic second controlled movement","instructionText","Move with control"),205L);
        clinical.reviewExercise(secondAction,205L);
        Map<String,Object> invalidDoseItem=Map.of("exerciseId",action,"trainingDayNo",1,"groupCode","A",
            "dosageJson","{\"sets\":0,\"reps\":10}");
        assertEquals(HEP_PRESCRIPTION_INVALID.getCode(),assertThrows(cn.iocoder.yudao.framework.common.exception.ServiceException.class,
            ()->clinical.createPrescription(Map.of("patientId",202,"episodeId",203,"startDate",LocalDate.now().toString(),
                "items",List.of(invalidDoseItem)),205L)).getCode());
        Map<String,Object> outOfRangeDay=Map.of("exerciseId",action,"trainingDayNo",4,"groupCode","A",
            "dosageJson","{\"sets\":2,\"reps\":10}");
        assertEquals(HEP_PRESCRIPTION_INVALID.getCode(),assertThrows(cn.iocoder.yudao.framework.common.exception.ServiceException.class,
            ()->clinical.createPrescription(Map.of("patientId",202,"episodeId",203,
                "startDate",LocalDate.now().toString(),"endDate",LocalDate.now().plusDays(2).toString(),
                "items",List.of(outOfRangeDay)),205L)).getCode());
        assertEquals(0,db.queryForObject("SELECT COUNT(*) FROM rehab_hep_prescription",Integer.class));
        Long prescription=clinical.createPrescription(Map.of(
            "patientId",202,"episodeId",203,"prescriptionNo","HEP_SYNTHETIC_01",
            "startDate",LocalDate.now().toString(),"endDate",LocalDate.now().plusDays(2).toString(),
            "items",List.of(Map.of("exerciseId",action,"trainingDayNo",1,"groupCode","A",
                "dosageJson","{\"sets\":2,\"reps\":10,\"allowedPain\":3}"),
                Map.of("exerciseId",secondAction,"trainingDayNo",1,"groupCode","B",
                "dosageJson","{\"sets\":2,\"reps\":8,\"allowedPain\":3}"))),205L);
        assertEquals("DRAFT",db.queryForObject("SELECT status FROM rehab_hep_prescription WHERE id=?",
            String.class,prescription));
        Long draftVersion=db.queryForObject("SELECT current_version_id FROM rehab_hep_prescription WHERE id=?",Long.class,prescription);
        assertThrows(RuntimeException.class,()->clinical.submitPrescription(prescription,draftVersion,205L));
        assertThrows(RuntimeException.class,()->clinical.assignReviewer(202L,203L,206L,205L));
        assertThrows(RuntimeException.class,()->clinical.assignReviewer(202L,203L,209L,208L));
        assertThrows(RuntimeException.class,()->clinical.assignReviewer(202L,203L,208L,208L));
        Long grant=clinical.assignReviewer(202L,203L,206L,208L);
        assertEquals(grant,clinical.assignReviewer(202L,203L,206L,208L));
        assertThrows(RuntimeException.class,()->clinical.issuePrescription(prescription,draftVersion,999L));
        clinical.submitPrescription(prescription,draftVersion,205L);
        clinical.submitPrescription(prescription,draftVersion,205L);
        assertEquals(1,db.queryForObject("SELECT COUNT(*) FROM rehab_hep_prescription_audit WHERE action='SUBMITTED'",Integer.class));
        assertThrows(RuntimeException.class,()->clinical.issuePrescription(prescription,draftVersion,205L));
        assertThrows(RuntimeException.class,()->clinical.issuePrescription(prescription,draftVersion,207L));
        assertEquals(0,clinical.listPrescriptions(202L,203L,207L).size());
        assertEquals(1,clinical.listPrescriptions(202L,203L,206L).size());
        Map<String,Object> submitted=clinical.listPrescriptions(202L,203L,206L).get(0);
        assertEquals("QA Author",submitted.get("author_name"));
        assertEquals("QA Reviewer",((List<Map<String,Object>>)submitted.get("eligible_reviewers")).get(0).get("reviewer_name"));
        clinical.revokeReviewer(202L,grant,208L);
        assertThrows(RuntimeException.class,()->clinical.issuePrescription(prescription,draftVersion,206L));
        Long wrongEpisodeGrant=clinical.assignReviewer(202L,210L,206L,208L);
        assertEquals(HEP_REVIEW_ASSIGNMENT_REQUIRED.getCode(),assertThrows(cn.iocoder.yudao.framework.common.exception.ServiceException.class,
            ()->clinical.issuePrescription(prescription,draftVersion,206L)).getCode());
        clinical.revokeReviewer(202L,wrongEpisodeGrant,208L);
        clinical.assignReviewer(202L,203L,206L,208L);
        db.update("UPDATE system_user_role SET deleted=TRUE WHERE user_id=206 AND tenant_id=162");
        assertEquals(HEP_REVIEW_PERMISSION_REQUIRED.getCode(),assertThrows(cn.iocoder.yudao.framework.common.exception.ServiceException.class,
            ()->clinical.issuePrescription(prescription,draftVersion,206L)).getCode());
        db.update("UPDATE system_user_role SET deleted=FALSE WHERE user_id=206 AND tenant_id=162");
        TenantContextHolder.setTenantId(999L);
        assertThrows(RuntimeException.class,()->clinical.issuePrescription(prescription,draftVersion,209L));
        TenantContextHolder.setTenantId(162L);
        assertEquals("SUBMITTED",db.queryForObject("SELECT status FROM rehab_hep_prescription WHERE id=?",String.class,prescription));
        db.update("UPDATE system_users SET status=1 WHERE id=206");
        assertThrows(RuntimeException.class,()->clinical.issuePrescription(prescription,draftVersion,206L));
        db.update("UPDATE system_users SET status=0 WHERE id=206");
        clinical.returnPrescription(prescription,draftVersion,206L,"synthetic dose correction");
        Long revisedVersion=clinical.revisePrescription(prescription,draftVersion,205L,Map.of(
            "startDate",LocalDate.now().toString(),"endDate",LocalDate.now().plusDays(2).toString(),
            "items",List.of(Map.of("exerciseId",action,"trainingDayNo",1,"groupCode","A","dosageJson","{\"sets\":2,\"reps\":10}"),
                Map.of("exerciseId",secondAction,"trainingDayNo",1,"groupCode","B","dosageJson","{\"sets\":2,\"reps\":8}"))));
        assertNotEquals(draftVersion,revisedVersion);
        clinical.submitPrescription(prescription,revisedVersion,205L);
        assertThrows(RuntimeException.class,()->clinical.issuePrescription(prescription,draftVersion,206L));
        db.update("UPDATE rehab_hep_exercise SET status='DRAFT' WHERE tenant_id=? AND id=?",162L,secondAction);
        assertEquals(HEP_PRESCRIPTION_INVALID.getCode(),assertThrows(cn.iocoder.yudao.framework.common.exception.ServiceException.class,
            ()->clinical.issuePrescription(prescription,revisedVersion,206L)).getCode());
        assertEquals("SUBMITTED",db.queryForObject("SELECT status FROM rehab_hep_prescription WHERE id=?",
            String.class,prescription));
        db.update("UPDATE rehab_hep_exercise SET status='REVIEWED' WHERE tenant_id=? AND id=?",162L,secondAction);
        db.update("UPDATE rehab_hep_prescription_item SET dosage_json=? WHERE tenant_id=? AND version_id=(SELECT current_version_id FROM rehab_hep_prescription WHERE id=?)",
            "{\"sets\":0,\"reps\":10}",162L,prescription);
        assertEquals(HEP_PRESCRIPTION_INVALID.getCode(),assertThrows(cn.iocoder.yudao.framework.common.exception.ServiceException.class,
            ()->clinical.issuePrescription(prescription,revisedVersion,206L)).getCode());
        assertEquals("SUBMITTED",db.queryForObject("SELECT status FROM rehab_hep_prescription WHERE id=?",String.class,prescription));
        db.update("UPDATE rehab_hep_prescription_item SET training_day_no=4 WHERE tenant_id=? AND version_id=(SELECT current_version_id FROM rehab_hep_prescription WHERE id=?)",
            162L,prescription);
        assertEquals(HEP_PRESCRIPTION_INVALID.getCode(),assertThrows(cn.iocoder.yudao.framework.common.exception.ServiceException.class,
            ()->clinical.issuePrescription(prescription,revisedVersion,206L)).getCode());
        db.update("UPDATE rehab_hep_prescription_item SET training_day_no=1 WHERE tenant_id=? AND version_id=(SELECT current_version_id FROM rehab_hep_prescription WHERE id=?)",
            162L,prescription);
        db.update("UPDATE rehab_hep_prescription_item SET dosage_json=? WHERE tenant_id=? AND version_id=(SELECT current_version_id FROM rehab_hep_prescription WHERE id=?)",
            "{\"sets\":2,\"reps\":10,\"allowedPain\":3}",162L,prescription);
        // Two independent transactions and tenant contexts race for the same
        // original version. This tests database locks, not a synchronized mock.
        TransactionTemplate tx=new TransactionTemplate(new DataSourceTransactionManager(data));
        java.util.concurrent.ExecutorService pool=java.util.concurrent.Executors.newFixedThreadPool(2);
        java.util.concurrent.CountDownLatch ready=new java.util.concurrent.CountDownLatch(2);
        java.util.concurrent.CountDownLatch go=new java.util.concurrent.CountDownLatch(1);
        java.util.concurrent.Callable<Boolean> sign=()->{
            TenantContextHolder.setTenantId(162L);
            try {
                ready.countDown();
                if(!go.await(5,java.util.concurrent.TimeUnit.SECONDS)) throw new IllegalStateException("race not started");
                tx.execute(s->{clinical.issuePrescription(prescription,revisedVersion,206L);return null;});
                return true;
            } catch(cn.iocoder.yudao.framework.common.exception.ServiceException ex) {
                assertEquals(HEP_REVIEW_STALE.getCode(),ex.getCode());
                return false;
            } finally {TenantContextHolder.clear();}
        };
        try {
            java.util.concurrent.Future<Boolean> first=pool.submit(sign);
            java.util.concurrent.Future<Boolean> second=pool.submit(sign);
            assertTrue(ready.await(5,java.util.concurrent.TimeUnit.SECONDS));
            go.countDown();
            assertNotEquals(first.get(15,java.util.concurrent.TimeUnit.SECONDS),second.get(15,java.util.concurrent.TimeUnit.SECONDS));
        } finally {go.countDown();pool.shutdownNow();}
        assertEquals(1,db.queryForObject("SELECT COUNT(*) FROM rehab_hep_prescription_audit WHERE prescription_id=? AND action='ISSUED'",Integer.class,prescription));
        assertEquals(1,db.queryForObject("SELECT COUNT(*) FROM rehab_hep_prescription_audit WHERE prescription_id=? AND action='RETURNED' AND reason='synthetic dose correction'",Integer.class,prescription));
        assertEquals("HEP_SYNTHETIC_01",db.queryForObject("SELECT prescription_no FROM rehab_hep_prescription WHERE id=?",String.class,prescription));
        assertEquals("QA Reviewer",clinical.listPrescriptions(202L,203L,205L).get(0).get("signer_name"));
        assertEquals(205L,db.queryForObject("SELECT therapist_user_id FROM rehab_hep_prescription WHERE id=?",Long.class,prescription));
        assertEquals(206L,db.queryForObject("SELECT issued_by FROM rehab_hep_prescription_version WHERE id=?",Long.class,revisedVersion));
        assertEquals("ISSUED",db.queryForObject("SELECT status FROM rehab_hep_prescription WHERE id=?",
            String.class,prescription));
        assertEquals("ISSUED",db.queryForObject(
            "SELECT status FROM rehab_hep_prescription_version WHERE id=?",
            String.class,revisedVersion));
        assertThrows(RuntimeException.class,()->clinical.issuePrescription(prescription,revisedVersion,206L),
            "An issued clinical prescription cannot be reissued silently");
        Long versionId=db.queryForObject("SELECT current_version_id FROM rehab_hep_prescription WHERE id=?",Long.class,prescription);
        Long trainingDayId=db.queryForObject("SELECT id FROM rehab_hep_training_day WHERE tenant_id=? AND version_id=?",Long.class,162L,versionId);
        when(bindings.selectActiveByAppUserId(204L)).thenReturn(RehabPatientUserBindingDO.builder().patientId(202L).appUserId(204L).build());
        Map<String,Object> feedback=new HashMap<>();
        feedback.put("prescriptionId",prescription);feedback.put("versionId",versionId);
        feedback.put("trainingDayId",trainingDayId);feedback.put("groupCode","A");
        feedback.put("completionStatus","COMPLETED");feedback.put("painBefore",3.0);feedback.put("painAfter",2.0);
        feedback.put("rpe",4.0);feedback.put("abnormalFlag",false);feedback.put("feedbackText","Synthetic feedback");
        Map<String,Object> wrongVersion=new HashMap<>(feedback);wrongVersion.put("versionId",versionId+999);
        assertEquals(PATIENT_NO_PERMISSION.getCode(),assertThrows(cn.iocoder.yudao.framework.common.exception.ServiceException.class,
            ()->clinical.submitFeedback(wrongVersion,204L)).getCode());
        Map<String,Object> wrongDay=new HashMap<>(feedback);wrongDay.put("trainingDayId",trainingDayId+999);
        assertEquals(HEP_FEEDBACK_INVALID.getCode(),assertThrows(cn.iocoder.yudao.framework.common.exception.ServiceException.class,
            ()->clinical.submitFeedback(wrongDay,204L)).getCode());
        Map<String,Object> wrongPain=new HashMap<>(feedback);wrongPain.put("painAfter",11.0);
        assertEquals(HEP_FEEDBACK_INVALID.getCode(),assertThrows(cn.iocoder.yudao.framework.common.exception.ServiceException.class,
            ()->clinical.submitFeedback(wrongPain,204L)).getCode());
        Map<String,Object> wrongCompletion=new HashMap<>(feedback);wrongCompletion.put("completionStatus","DONE");
        assertEquals(HEP_FEEDBACK_INVALID.getCode(),assertThrows(cn.iocoder.yudao.framework.common.exception.ServiceException.class,
            ()->clinical.submitFeedback(wrongCompletion,204L)).getCode());
        Long feedbackId=clinical.submitFeedback(feedback,204L);
        assertEquals("PENDING",db.queryForObject("SELECT therapist_review_status FROM rehab_hep_execution_feedback WHERE id=?",String.class,feedbackId));
        assertEquals(HEP_FEEDBACK_REVIEW_FORBIDDEN.getCode(),assertThrows(cn.iocoder.yudao.framework.common.exception.ServiceException.class,
            ()->clinical.reviewFeedback(feedbackId,999L,"REVIEWED")).getCode());
        assertEquals("PENDING",db.queryForObject("SELECT therapist_review_status FROM rehab_hep_execution_feedback WHERE id=?",String.class,feedbackId));
        assertEquals(HEP_FEEDBACK_INVALID.getCode(),assertThrows(cn.iocoder.yudao.framework.common.exception.ServiceException.class,
            ()->clinical.reviewFeedback(feedbackId,205L,"APPROVED")).getCode());
        clinical.reviewFeedback(feedbackId,205L,"REVIEWED");
        assertEquals(205L,db.queryForObject("SELECT reviewed_by FROM rehab_hep_execution_feedback WHERE id=?",Long.class,feedbackId));
        assertEquals(HEP_FEEDBACK_REVIEW_FORBIDDEN.getCode(),assertThrows(cn.iocoder.yudao.framework.common.exception.ServiceException.class,
            ()->clinical.reviewFeedback(feedbackId,205L,"REVIEWED")).getCode());
        RehabHepBridgeController bridge=new RehabHepBridgeController(db,"synthetic-machine-key-longer-than-32");
        ReflectionTestUtils.setField(bridge,"hepTenantGate",mock(RehabHepTenantGate.class));
        RehabHepBridgeController.PrescriptionLookup lookup=new RehabHepBridgeController.PrescriptionLookup();
        lookup.tenantId=162L;lookup.patientId=202L;lookup.episodeId=203L;
        lookup.therapistUserId=205L;lookup.prescriptionId=prescription;
        db.update("INSERT INTO member_user(id,tenant_id,mobile,status,deleted) VALUES(204,162,'13800000000',0,false)");
        db.update("INSERT INTO rehab_patient_user_binding(tenant_id,patient_id,app_user_id,phone,bind_status) VALUES(162,202,204,'13800000000','active')");
        RehabHepBridgeController.Binding binding=new RehabHepBridgeController.Binding();
        binding.tenantId=162L;binding.patientId=202L;binding.episodeId=203L;
        binding.therapistUserId=205L;binding.patientAppUserId=204L;
        org.springframework.http.ResponseEntity<?> verified=bridge.verify("synthetic-machine-key-longer-than-32",binding);
        assertEquals(200,verified.getStatusCodeValue());
        Map<String,Object> verifiedBody=(Map<String,Object>)verified.getBody();
        assertEquals(204L,((Number)verifiedBody.get("patientAppUserId")).longValue());
        RehabHepBridgeController.PatientContextRequest contextRequest=new RehabHepBridgeController.PatientContextRequest();
        contextRequest.tenantId=162L;contextRequest.patientAppUserId=204L;
        // Two simultaneously active episodes are ambiguous; the patient
        // context must fail closed until only one is active.
        assertEquals(403,bridge.patientContext("synthetic-machine-key-longer-than-32",contextRequest).getStatusCodeValue());
        db.update("UPDATE rehab_episode SET status='paused' WHERE id=210 AND tenant_id=162");
        org.springframework.http.ResponseEntity<?> context=bridge.patientContext("synthetic-machine-key-longer-than-32",contextRequest);
        assertEquals(200,context.getStatusCodeValue());
        Map<String,Object> patientContext=(Map<String,Object>)context.getBody();
        assertEquals(202L,((Number)patientContext.get("patientId")).longValue());
        assertEquals(203L,((Number)patientContext.get("episodeId")).longValue());
        assertEquals(205L,((Number)patientContext.get("therapistUserId")).longValue());
        assertEquals(List.of(prescription),patientContext.get("issuedPrescriptionIds"));
        contextRequest.patientAppUserId=999L;
        assertEquals(403,bridge.patientContext("synthetic-machine-key-longer-than-32",contextRequest).getStatusCodeValue());
        contextRequest.patientAppUserId=204L;
        db.update("UPDATE rehab_patient SET data_origin='SYNTHETIC_ARCHIVED' WHERE id=202");
        assertEquals(403,bridge.patientContext("synthetic-machine-key-longer-than-32",contextRequest).getStatusCodeValue());
        assertTrue(clinical.listPrescriptions(202L,203L,205L).isEmpty());
        assertThrows(RuntimeException.class,()->clinical.assignReviewer(202L,203L,206L,208L));
        db.update("UPDATE rehab_patient SET data_origin='REAL' WHERE id=202");
        binding.patientAppUserId=999L;
        assertEquals(400,bridge.verify("synthetic-machine-key-longer-than-32",binding).getStatusCodeValue());
        binding.patientAppUserId=204L;
        org.springframework.http.ResponseEntity<?> exported=
            bridge.exportPrescription("synthetic-machine-key-longer-than-32",lookup);
        assertEquals(200,exported.getStatusCodeValue());
        Map<String,Object> result=(Map<String,Object>)exported.getBody();
        assertNotNull(result);
        assertEquals("HEP_SYNTHETIC_01",result.get("prescriptionNo"));
        assertEquals(LocalDate.now().plusDays(2).toString(),result.get("endDate"));
        List<Map<String,Object>> items=(List<Map<String,Object>>)result.get("items");
        assertEquals(2,items.size());
        assertEquals(action.longValue(),((Number)items.get(0).get("exerciseId")).longValue());
        assertEquals(secondAction.longValue(),((Number)items.get(1).get("exerciseId")).longValue());
        assertEquals(401,bridge.exportPrescription("not-authorized",lookup).getStatusCodeValue());
        lookup.tenantId=999L;
        assertEquals(400,bridge.exportPrescription("synthetic-machine-key-longer-than-32",lookup).getStatusCodeValue());
        assertEquals(1,db.queryForObject("SELECT COUNT(*) FROM rehab_hep_training_day",Integer.class));
        // Optional cross-repository contract: connect the HEP test to this
        // very same issued prescription and real controller/inbox. The HTTP
        // adapter is test-only; no application authentication is substituted.
        if (Boolean.getBoolean("rehab.test.crossRepoCourse")) {
            runCrossRepoCourse(db,bridge,prescription,revisedVersion);
        }
    }

    private void runCrossRepoCourse(JdbcTemplate db,RehabHepBridgeController bridge,Long prescription,Long version) throws Exception {
        db.execute("CREATE TABLE rehab_hep_bridge_event(id BIGINT AUTO_INCREMENT PRIMARY KEY,tenant_id BIGINT,event_id VARCHAR(80),patient_id BIGINT,episode_id BIGINT,event_type VARCHAR(40),session_id VARCHAR(80),payload_json VARCHAR(12000),review_status VARCHAR(20) DEFAULT 'PENDING',created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,UNIQUE(tenant_id,event_id))");
        ObjectMapper json=new ObjectMapper();
        // Signed test policies are generated using an ephemeral key, entirely
        // separate from the deployment signer. Only public key and signed
        // fixture documents are shared with the HEP test process.
        java.nio.file.Path policyDir=java.nio.file.Files.createTempDirectory("cross-course-test-policy-");
        java.security.KeyPair key=java.security.KeyPairGenerator.getInstance("Ed25519").generateKeyPair();
        java.nio.file.Path pub=policyDir.resolve("public.pem");
        java.nio.file.Files.write(pub,("-----BEGIN PUBLIC KEY-----\n"+
            Base64.getMimeEncoder(64,new byte[]{'\n'}).encodeToString(key.getPublic().getEncoded())+
            "\n-----END PUBLIC KEY-----\n").getBytes(java.nio.charset.StandardCharsets.US_ASCII));
        String[] stages={"frozen","test","revoked","normal"};
        for(int i=0;i<stages.length;i++){
            String stage=stages[i];
            Map<String,Object> subjects=new LinkedHashMap<>();
            for(String group:List.of("CORE_ADMIN","CORE_MEMBER","HEP_PATIENT","HEP_THERAPIST","HEP_ADMIN","MOTION"))
                subjects.put(group,Collections.emptyList());
            if("test".equals(stage)){
                subjects.put("CORE_ADMIN",List.of("205","206"));
                subjects.put("CORE_MEMBER",List.of("204"));
                subjects.put("HEP_PATIENT",List.of("204"));
                subjects.put("HEP_THERAPIST",List.of("205"));
            }
            String mode="test".equals(stage)||"revoked".equals(stage)?"TEST":stage.toUpperCase(java.util.Locale.ROOT);
            Map<String,Object> body=Map.of("schema","rehab.v6.maintenance/1","window","QA_COURSE_CONTRACT",
                "revision",i+1,"mode",mode,"expires_epoch",java.time.Instant.now().getEpochSecond()+300,
                "tenant_id","162","subjects",subjects,"events","test".equals(stage)?
                List.of(Map.of("tenant_id","162","patient_id","202","episode_id","203","type","HEP_SESSION_COMPLETED")):Collections.emptyList());
            byte[] raw=json.writeValueAsBytes(body);
            java.security.Signature signature=java.security.Signature.getInstance("Ed25519");
            signature.initSign(key.getPrivate());signature.update(raw);
            java.nio.file.Files.write(policyDir.resolve(stage+".json"),raw);
            java.nio.file.Files.write(policyDir.resolve(stage+".sig"),Base64.getEncoder().encode(signature.sign()));
        }
        java.nio.file.Files.copy(policyDir.resolve("frozen.json"),policyDir.resolve("policy.json"));
        java.nio.file.Files.copy(policyDir.resolve("frozen.sig"),policyDir.resolve("policy.sig"));
        cn.iocoder.yudao.module.system.framework.maintenance.V6MaintenancePolicy gate=
            new cn.iocoder.yudao.module.system.framework.maintenance.V6MaintenancePolicy(policyDir,pub);
        ReflectionTestUtils.setField(bridge,"maintenancePolicy",gate);
        com.sun.net.httpserver.HttpServer peer=com.sun.net.httpserver.HttpServer.create(new java.net.InetSocketAddress("127.0.0.1",0),0);
        java.util.concurrent.atomic.AtomicBoolean lost=new java.util.concurrent.atomic.AtomicBoolean(false);
        java.util.concurrent.atomic.AtomicInteger replay=new java.util.concurrent.atomic.AtomicInteger();
        String prefix="/admin-api/rehab/hep-bridge/internal/";
        peer.createContext(prefix,exchange->{
            try {
                String token=exchange.getRequestHeaders().getFirst("X-HEP-Core-Token");
                byte[] bytes=org.springframework.util.StreamUtils.copyToByteArray(exchange.getRequestBody());
                String path=exchange.getRequestURI().getPath().substring(prefix.length());
                org.springframework.http.ResponseEntity<?> response;
                switch(path) {
                    case "patient-context":
                        response=bridge.patientContext(token,json.readValue(bytes,RehabHepBridgeController.PatientContextRequest.class));break;
                    case "verify-binding":
                        response=bridge.verify(token,json.readValue(bytes,RehabHepBridgeController.Binding.class));break;
                    case "prescriptions/export":
                        response=bridge.exportPrescription(token,json.readValue(bytes,RehabHepBridgeController.PrescriptionLookup.class));break;
                    case "events":
                        RehabHepBridgeController.Event event=json.readValue(bytes,RehabHepBridgeController.Event.class);
                        response=bridge.receive(token,event);
                        if ("HEP_SESSION_COMPLETED".equals(event.type) && response.getStatusCodeValue()==200) {
                            if (Boolean.TRUE.equals(((Map<?,?>)response.getBody()).get("duplicate"))) replay.incrementAndGet();
                            else if (lost.compareAndSet(false,true)) {
                                // Actual inbox commit succeeded, but return a
                                // transport failure before HEP sees the ack.
                                exchange.sendResponseHeaders(503,-1);return;
                            }
                        }
                        break;
                    default: exchange.sendResponseHeaders(404,-1);return;
                }
                byte[] body=json.writeValueAsBytes(response.getBody());
                exchange.getResponseHeaders().set("Content-Type","application/json");
                exchange.sendResponseHeaders(response.getStatusCodeValue(),body.length);
                exchange.getResponseBody().write(body);
            } catch(Exception e) {
                exchange.sendResponseHeaders(500,-1);
            } finally {exchange.close();}
        });
        peer.start();
        try {
            ProcessBuilder child=new ProcessBuilder("mvn","-o","-q","-Dtest=ActualCoreCourseContractTest","test");
            String hepBackend=System.getenv("REHAB_TEST_HEP_BACKEND_DIR");
            assertTrue(hepBackend!=null&&!hepBackend.isBlank(),"Cross-repository contract requires an explicit HEP backend checkout");
            java.nio.file.Path hepCheckout=java.nio.file.Path.of(hepBackend).toRealPath();
            assertTrue(java.nio.file.Files.isRegularFile(hepCheckout.resolve("pom.xml")),"HEP backend pom.xml missing");
            child.directory(hepCheckout.toFile());
            child.environment().put("REHAB_TEST_ACTUAL_CORE_URL","http://127.0.0.1:"+peer.getAddress().getPort());
            child.environment().put("REHAB_TEST_ACTUAL_CORE_KEY","synthetic-machine-key-longer-than-32");
            child.environment().put("REHAB_TEST_ACTUAL_CORE_POLICY_DIR",policyDir.toString());
            child.inheritIO();
            Process process=child.start();
            if(!process.waitFor(90,java.util.concurrent.TimeUnit.SECONDS)){
                process.destroyForcibly();fail("HEP contract process timed out");
            }
            assertEquals(0,process.exitValue(),"HEP contract test failed");
            assertTrue(lost.get(),"first actual Core inbox acknowledgment must be lost");
            assertEquals(1,replay.get(),"one duplicate replay of the original completion");
            assertEquals(1,db.queryForObject("SELECT COUNT(*) FROM rehab_hep_bridge_event WHERE tenant_id=162 AND patient_id=202 AND episode_id=203 AND event_type='HEP_SESSION_COMPLETED'",Integer.class));
            assertEquals(1,db.queryForObject("SELECT COUNT(*) FROM rehab_hep_bridge_event WHERE tenant_id=162 AND patient_id=202 AND episode_id=203 AND event_type='HEP_FEEDBACK_REVIEWED'",Integer.class));
            assertEquals(1,db.queryForObject("SELECT COUNT(DISTINCT session_id) FROM rehab_hep_bridge_event",Integer.class));
            assertEquals(version,db.queryForObject("SELECT current_version_id FROM rehab_hep_prescription WHERE id=?",Long.class,prescription));
            assertEquals("ISSUED",db.queryForObject("SELECT status FROM rehab_hep_prescription WHERE id=?",String.class,prescription));
            assertEquals("NORMAL",gate.current().mode);
            System.out.println("CROSS_REPO_CONTRACT_PASS original=HEP_SYNTHETIC_01 version=2 completion=1 review=1 duplicateAck=1 signedFreezeTestRevokeResume=PASS");
        } finally {
            peer.stop(0);
            ReflectionTestUtils.setField(bridge,"maintenancePolicy",null);
            try(java.util.stream.Stream<java.nio.file.Path> files=java.nio.file.Files.list(policyDir)){
                for(java.nio.file.Path file:(Iterable<java.nio.file.Path>)files::iterator)java.nio.file.Files.deleteIfExists(file);
            }
            java.nio.file.Files.deleteIfExists(policyDir);
        }
    }
}
