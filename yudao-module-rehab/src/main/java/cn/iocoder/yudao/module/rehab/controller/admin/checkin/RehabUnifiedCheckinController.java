package cn.iocoder.yudao.module.rehab.controller.admin.checkin;

import cn.iocoder.yudao.framework.common.pojo.CommonResult;
import cn.iocoder.yudao.framework.common.pojo.PageResult;
import cn.iocoder.yudao.framework.tenant.core.context.TenantContextHolder;
import cn.iocoder.yudao.module.rehab.service.RehabDataPermissionService;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.format.annotation.DateTimeFormat;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.security.access.prepost.PreAuthorize;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import javax.annotation.Resource;
import java.time.LocalDate;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

import static cn.iocoder.yudao.framework.common.exception.util.ServiceExceptionUtil.exception;
import static cn.iocoder.yudao.module.rehab.enums.ErrorCodeConstants.PATIENT_NO_PERMISSION;
import static cn.iocoder.yudao.framework.security.core.util.SecurityFrameworkUtils.getLoginUserId;
import static cn.iocoder.yudao.framework.common.pojo.CommonResult.success;

/**
 * Read-only union of the existing Core checkin ledger and verified inbound
 * HEP sessions. Source records are never copied, rewritten or combined by date.
 *
 * Activated only after the independently approved 037 bridge migration. All
 * Core and HEP rows share the identical tenant, visible-patient, date and
 * pagination gates; HEP details require the existing checkin:detail privilege.
 */
@RestController
@RequestMapping("/rehab/checkin")
@ConditionalOnProperty(name = "REHAB_HEP_BRIDGE_ENABLED", havingValue = "true")
public class RehabUnifiedCheckinController {

    @Resource private JdbcTemplate jdbc;
    @Resource private RehabDataPermissionService dataPermission;

    // HEP completedAt is an ISO-8601 instant (normally UTC "Z"). Derive the
    // business calendar date in Core's configured Asia/Shanghai (+08:00) zone;
    // taking the first ten UTC characters misdates sessions around midnight.
    private static final String COMPLETED_AT =
            "JSON_UNQUOTE(JSON_EXTRACT(h.payload_json,'$.completedAt'))";
    private static final String COMPLETED_DATE =
            "COALESCE(DATE(CONVERT_TZ(STR_TO_DATE(LEFT("+COMPLETED_AT+",19),"+
            "'%Y-%m-%dT%H:%i:%s'),COALESCE(REGEXP_SUBSTR("+COMPLETED_AT+","+
            "'[+-][0-9]{2}:[0-9]{2}$'),'+00:00'),'+08:00')),DATE(h.created_at))";

    private static final String CORE_ROW =
            "SELECT CONCAT('CORE:',c.id) AS rowKey,'CORE' AS source,c.id AS sourceId," +
            "c.tenant_id AS tenantId,c.patient_id AS patientId,c.episode_id AS episodeId," +
            "c.plan_id AS planId,cp.plan_no AS planNo,p.patient_no AS patientNo,p.name AS patientName," +
            "c.checkin_date AS checkinDate,c.create_time AS createdAt," +
            "c.overall_comment AS overallComment,c.overall_completion_rate AS overallCompletionRate," +
            "c.submit_role_type AS submitRoleType," +
            "CASE WHEN EXISTS (SELECT 1 FROM rehab_task_execution x WHERE x.checkin_id=c.id AND x.deleted=b'0') THEN 0 ELSE 1 END AS courseAttendance," +
            "NULL AS eventId,NULL AS sessionId,NULL AS reviewStatus," +
            "'COMPLETED' AS completionStatus,0 AS estimatedDate " +
            "FROM rehab_daily_checkin c JOIN rehab_patient p ON p.id=c.patient_id AND p.tenant_id=c.tenant_id AND p.deleted=b'0' " +
            "LEFT JOIN rehab_care_plan cp ON cp.id=c.plan_id AND cp.tenant_id=c.tenant_id AND cp.deleted=b'0' " +
            "WHERE c.deleted=b'0' AND c.tenant_id=?";

    private static final String HEP_ROW =
            "SELECT CONCAT('HEP:',h.id) AS rowKey,'HEP' AS source,h.id AS sourceId," +
            "h.tenant_id AS tenantId,h.patient_id AS patientId,h.episode_id AS episodeId," +
            "NULL AS planId,NULL AS planNo,p.patient_no AS patientNo,p.name AS patientName," +
            COMPLETED_DATE+" AS checkinDate,h.created_at AS createdAt," +
            "NULL AS overallComment,NULL AS overallCompletionRate,NULL AS submitRoleType," +
            "0 AS courseAttendance,h.event_id AS eventId,h.session_id AS sessionId,h.review_status AS reviewStatus," +
            "'COMPLETED' AS completionStatus," +
            "CASE WHEN JSON_EXTRACT(h.payload_json,'$.completedAt') IS NULL THEN 1 ELSE 0 END AS estimatedDate " +
            "FROM rehab_hep_bridge_event h JOIN rehab_patient p ON p.id=h.patient_id AND p.tenant_id=h.tenant_id AND p.deleted=b'0' " +
            "WHERE h.event_type='HEP_SESSION_COMPLETED' AND h.tenant_id=?";

    @GetMapping("/unified-page")
    @PreAuthorize("@ss.hasPermission('rehab:checkin:view')")
    public CommonResult<PageResult<Map<String,Object>>> page(
            @RequestParam(defaultValue = "1") int pageNo,
            @RequestParam(defaultValue = "10") int pageSize,
            @RequestParam(defaultValue = "ALL") String source,
            @RequestParam(required = false) Long patientId,
            @RequestParam(required = false) Long episodeId,
            @RequestParam(required = false) Long planId,
            @RequestParam(required = false) String submitRoleType,
            @RequestParam(required = false) @DateTimeFormat(iso = DateTimeFormat.ISO.DATE)
            LocalDate[] checkinDate) {
        if (!List.of("ALL","CORE","HEP").contains(source) || pageNo<1 || pageSize<1 || pageSize>100 ||
                checkinDate!=null && (checkinDate.length!=2 || checkinDate[0]==null ||
                checkinDate[1]==null || checkinDate[1].isBefore(checkinDate[0]))) {
            throw new IllegalArgumentException("Invalid unified checkin filters");
        }
        Long actor=getLoginUserId();
        Long tenant=TenantContextHolder.getRequiredTenantId();
        Set<Long> visible=dataPermission.getVisiblePatientIds(actor);
        if (visible!=null && visible.isEmpty()) return success(PageResult.empty());
        if (patientId!=null && !dataPermission.canReadPatient(patientId,actor)) {
            throw exception(PATIENT_NO_PERMISSION);
        }
        if (planId!=null) {
            List<Long> planPatients=jdbc.queryForList(
                    "SELECT patient_id FROM rehab_care_plan WHERE id=? AND tenant_id=? AND deleted=b'0'",
                    Long.class,planId,tenant);
            if (planPatients.size()!=1 || !dataPermission.canReadPatient(planPatients.get(0),actor)) {
                throw exception(PATIENT_NO_PERMISSION);
            }
        }
        // A Core plan is a separate entity from a HEP prescription. Never
        // silently imply an HEP event belongs to the filtered Core plan.
        boolean coreEnabled=!"HEP".equals(source);
        boolean hepEnabled=!"CORE".equals(source) && planId==null && submitRoleType==null;
        if (!coreEnabled && !hepEnabled) return success(PageResult.empty());
        String union=coreEnabled && hepEnabled ? CORE_ROW+" UNION ALL "+HEP_ROW
                : coreEnabled ? CORE_ROW : HEP_ROW;
        List<Object> args=new ArrayList<>();
        if (coreEnabled) args.add(tenant);
        if (hepEnabled) args.add(tenant);
        StringBuilder filter=new StringBuilder(" WHERE 1=1");
        if (visible!=null) {
            filter.append(" AND q.patientId IN (");
            for (int i=0;i<visible.size();i++) filter.append(i==0?"?":",?");
            filter.append(')');
            args.addAll(visible);
        }
        if (patientId!=null) {filter.append(" AND q.patientId=?");args.add(patientId);}
        if (episodeId!=null) {filter.append(" AND q.episodeId=?");args.add(episodeId);}
        if (planId!=null) {filter.append(" AND q.planId=?");args.add(planId);}
        if (submitRoleType!=null && !submitRoleType.isBlank()) {
            filter.append(" AND q.submitRoleType=?");args.add(submitRoleType);
        }
        if (checkinDate!=null) {
            filter.append(" AND q.checkinDate BETWEEN ? AND ?");
            args.add(java.sql.Date.valueOf(checkinDate[0]));
            args.add(java.sql.Date.valueOf(checkinDate[1]));
        }
        String query=" FROM ("+union+") q"+filter;
        Long total=jdbc.queryForObject("SELECT COUNT(*)"+query,Long.class,args.toArray());
        if (total==null || total==0) return success(PageResult.empty());
        List<Object> paged=new ArrayList<>(args);
        paged.add(pageSize);paged.add((pageNo-1L)*pageSize);
        List<Map<String,Object>> rows=jdbc.queryForList(
                "SELECT q.*"+query+" ORDER BY q.checkinDate DESC,q.createdAt DESC,q.source DESC,q.sourceId DESC LIMIT ? OFFSET ?",
                paged.toArray());
        // JDBC DATE defaults to epoch milliseconds in the global Jackson
        // configuration. Send ISO calendar dates to avoid timezone drift and
        // make Core and HEP records use the same date-filter representation.
        rows.forEach(row -> asIsoDate(row,"checkinDate"));
        return success(new PageResult<>(rows,total));
    }

    @GetMapping("/hep-event-detail")
    @PreAuthorize("@ss.hasPermission('rehab:checkin:detail')")
    public CommonResult<Map<String,Object>> eventDetail(@RequestParam String eventId) {
        if (eventId==null || !eventId.matches("[A-Za-z0-9_-]{8,80}")) {
            throw new IllegalArgumentException("Invalid HEP event id");
        }
        Long tenant=TenantContextHolder.getRequiredTenantId();
        List<Map<String,Object>> records=jdbc.queryForList(
                "SELECT h.id,h.patient_id AS patientId,h.episode_id AS episodeId," +
                "h.event_id AS eventId,h.session_id AS sessionId,h.review_status AS reviewStatus," +
                "h.created_at AS receivedAt,"+COMPLETED_DATE+" AS trainingDate," +
                "CASE WHEN JSON_EXTRACT(h.payload_json,'$.completedAt') IS NULL THEN 1 ELSE 0 END AS estimatedDate," +
                "p.name AS patientName,p.patient_no AS patientNo " +
                "FROM rehab_hep_bridge_event h JOIN rehab_patient p ON p.id=h.patient_id AND p.tenant_id=h.tenant_id AND p.deleted=b'0' " +
                "WHERE h.tenant_id=? AND h.event_id=? AND h.event_type='HEP_SESSION_COMPLETED'",
                tenant,eventId);
        if (records.size()!=1 || !dataPermission.canReadPatient(
                ((Number)records.get(0).get("patientId")).longValue(),getLoginUserId())) {
            throw exception(PATIENT_NO_PERMISSION);
        }
        asIsoDate(records.get(0),"trainingDate");
        return success(records.get(0));
    }

    private static void asIsoDate(Map<String,Object> record,String property) {
        Object value=record.get(property);
        if (value instanceof java.sql.Date) {
            record.put(property,((java.sql.Date)value).toLocalDate().toString());
        } else if (value instanceof LocalDate) {
            record.put(property,value.toString());
        }
    }
}
