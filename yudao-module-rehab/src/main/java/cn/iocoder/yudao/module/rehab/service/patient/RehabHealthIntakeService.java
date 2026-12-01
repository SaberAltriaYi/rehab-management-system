package cn.iocoder.yudao.module.rehab.service.patient;

import cn.iocoder.yudao.framework.common.exception.ServiceException;
import cn.iocoder.yudao.framework.common.util.json.JsonUtils;
import cn.iocoder.yudao.framework.tenant.core.context.TenantContextHolder;
import cn.iocoder.yudao.module.rehab.dal.dataobject.patient.RehabPatientDO;
import cn.iocoder.yudao.module.rehab.dal.dataobject.episode.RehabEpisodeDO;
import cn.iocoder.yudao.module.rehab.service.RehabClinicalSources;
import cn.iocoder.yudao.module.rehab.service.RehabDataPermissionService;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import javax.annotation.Resource;
import java.time.LocalDate;
import java.util.*;
import static cn.iocoder.yudao.framework.common.exception.util.ServiceExceptionUtil.exception;
import static cn.iocoder.yudao.module.rehab.enums.ErrorCodeConstants.*;

/** A dated intake is append-only; the patient master remains the demographic source.
 * Existing patient/episode access checks apply; no new visibility grants.
 */
@Service
public class RehabHealthIntakeService {
    @Resource private JdbcTemplate jdbcTemplate;
    @Resource private RehabClinicalSources clinicalSources;
    @Resource private RehabDataPermissionService dataPermissionService;

    private long tenant() {
        if (TenantContextHolder.isIgnore()) throw exception(PATIENT_NO_PERMISSION);
        return TenantContextHolder.getRequiredTenantId();
    }
    private void authorize(Long patientId, Long operator) {
        if (patientId == null || patientId <= 0 || !dataPermissionService.canReadPatient(patientId, operator)) {
            throw exception(PATIENT_NO_PERMISSION);
        }
    }
    private List<Map<String,Object>> records(Long patientId, String suffix, Object... extra) {
        List<Object> args = new ArrayList<>(Arrays.asList(tenant(), patientId));
        args.addAll(Arrays.asList(extra));
        return jdbcTemplate.queryForList("SELECT id,episode_id,operator_user_id,visit_date,payload_json,create_time FROM rehab_health_intake WHERE tenant_id=? AND patient_id=? "+suffix,args.toArray());
    }
    private Map<String,Object> decode(Map<String,Object> row) {
        Map<String,Object> result = new LinkedHashMap<>(row);
        // A SQL DATE is a calendar day, not an instant. Preserve the day at
        // the API/snapshot boundary, independent of Jackson's Date timezone.
        Object visitDate = result.get("visit_date");
        if (visitDate instanceof java.sql.Date) {
            result.put("visit_date", ((java.sql.Date) visitDate).toLocalDate().toString());
        } else if (visitDate instanceof LocalDate) {
            result.put("visit_date", visitDate.toString());
        }
        result.put("payload",JsonUtils.parseObject(String.valueOf(result.remove("payload_json")),Map.class));
        return result;
    }
    @Transactional(readOnly=true)
    public Map<String,Object> get(Long patientId, Long operator) {
        authorize(patientId,operator);
        List<Map<String,Object>> base=jdbcTemplate.queryForList("SELECT name,birthday,age,height_cm,weight_kg,chief_complaint,pain_area,pain_score,medical_history,injury_history FROM rehab_patient WHERE tenant_id=? AND id=? AND deleted=FALSE",tenant(),patientId);
        if(base.isEmpty())throw exception(PATIENT_NOT_EXISTS);
        List<Map<String,Object>> rows=records(patientId,"ORDER BY id DESC LIMIT 50");
        Map<String,Object> result=new LinkedHashMap<>();
        result.put("patientBase",base.get(0));
        List<Map<String,Object>> history=new ArrayList<>();
        for(Map<String,Object> row:rows)history.add(decode(row));
        result.put("history",history);
        return result;
    }
    @Transactional(rollbackFor=Exception.class)
    public Long save(Long patientId, Long episodeId, LocalDate visitDate, String requestId, Long previousId, Map<String,Object> payload, Long operator) {
        authorize(patientId,operator);
        clinicalSources.patient(patientId);
        if(episodeId!=null){
            RehabEpisodeDO ep=clinicalSources.episode(episodeId);
            if(!Objects.equals(ep.getPatientId(),patientId))throw exception(ASSESSMENT_PATIENT_EPISODE_MISMATCH);
        }
        if(visitDate==null||requestId==null||!requestId.matches("[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-4[0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}")||payload==null)
            throw new ServiceException(400,"健康档案日期或请求编号无效");
        String json=JsonUtils.toJsonString(payload);
        if(json.length()>100000)throw new ServiceException(400,"健康档案记录过长");
        validatePayload(payload);
        List<Map<String,Object>> replay=records(patientId,"AND request_id=? FOR UPDATE",requestId);
        if(!replay.isEmpty()){
            Map<String,Object> row=replay.get(0);
            if(!Objects.equals(((Number)row.get("operator_user_id")).longValue(),operator)||!json.equals(row.get("payload_json"))||!Objects.equals(String.valueOf(row.get("visit_date")),visitDate.toString())||!Objects.equals(row.get("episode_id")==null?null:((Number)row.get("episode_id")).longValue(),episodeId))
                throw new ServiceException(409,"原健康档案请求已保存，请重新读取");
            return ((Number)row.get("id")).longValue();
        }
        List<Map<String,Object>> latest=records(patientId,"ORDER BY id DESC LIMIT 1 FOR UPDATE");
        Long actual=latest.isEmpty()?null:((Number)latest.get(0).get("id")).longValue();
        if(!Objects.equals(actual,previousId))throw new ServiceException(409,"健康档案已更新，请重新读取后补充");
        jdbcTemplate.update("INSERT INTO rehab_health_intake(tenant_id,patient_id,episode_id,operator_user_id,visit_date,request_id,payload_json) VALUES(?,?,?,?,?,?,?)",tenant(),patientId,episodeId,operator,visitDate,requestId,json);
        return ((Number)records(patientId,"AND request_id=?",requestId).get(0).get("id")).longValue();
    }
    @SuppressWarnings("unchecked")
    static void validatePayload(Map<String,Object> payload) {
        Object pain=payload.get("pain");
        if(!(pain instanceof Map))throw new ServiceException(400,"缺少疼痛状态");
        Map<String,Object> p=(Map<String,Object>)pain;
        if(!Arrays.asList("yes","no","unknown").contains(p.get("state")))throw new ServiceException(400,"疼痛状态无效");
        for(String k:Arrays.asList("current","worst")){
            Object v=p.get(k);
            if(v==null)continue;
            if(!"yes".equals(p.get("state"))||Boolean.TRUE.equals(p.get("unscored"))||!(v instanceof Number)||!Double.isFinite(((Number)v).doubleValue())||((Number)v).doubleValue()<0||((Number)v).doubleValue()>10)
                throw new ServiceException(400,"疼痛评分与状态不一致");
        }
    }
    /** Only called within assessment creation after patient authorization/lock. */
    public void capture(Long assessmentId, RehabPatientDO patient, LocalDate assessmentDate) {
        Map<String,Object> base=new LinkedHashMap<>();
        base.put("patientNo",patient.getPatientNo());base.put("name",patient.getName());
        base.put("gender",patient.getGender());base.put("birthday",patient.getBirthday());base.put("age",patient.getAge());
        base.put("heightCm",patient.getHeightCm());base.put("weightKg",patient.getWeightKg());base.put("bmi",patient.getBmi());
        base.put("dominantSide",patient.getDominantSide());base.put("sportType",patient.getSportType());base.put("schoolOrCompany",patient.getSchoolOrCompany());
        base.put("chiefComplaint",patient.getChiefComplaint());base.put("painArea",patient.getPainArea());base.put("painScore",patient.getPainScore());
        base.put("medicalHistory",patient.getMedicalHistory());base.put("injuryHistory",patient.getInjuryHistory());base.put("trainingHistory",patient.getTrainingHistory());
        List<Map<String,Object>> latest=records(patient.getId(),"AND visit_date<=? ORDER BY visit_date DESC,id DESC LIMIT 1 FOR UPDATE",assessmentDate);
        Map<String,Object> snapshot=new LinkedHashMap<>();snapshot.put("patient",base);
        snapshot.put("intake",latest.isEmpty()?null:decode(latest.get(0)));
        jdbcTemplate.update("INSERT INTO rehab_assessment_intake_snapshot(tenant_id,assessment_id,patient_id,payload_json) VALUES(?,?,?,?)",tenant(),assessmentId,patient.getId(),JsonUtils.toJsonString(snapshot));
    }
    /** Report caller already authorizes patient and assessment. */
    public Map<String,Object> snapshot(Long assessmentId,Long patientId){
        List<String> rows=jdbcTemplate.queryForList("SELECT payload_json FROM rehab_assessment_intake_snapshot WHERE tenant_id=? AND assessment_id=? AND patient_id=?",String.class,tenant(),assessmentId,patientId);
        return rows.isEmpty()?null:JsonUtils.parseObject(rows.get(0),Map.class);
    }
}
