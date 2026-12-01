package cn.iocoder.yudao.module.system.service.saas;

import cn.iocoder.yudao.framework.tenant.core.util.TenantUtils;
import cn.iocoder.yudao.framework.security.core.LoginUser;
import cn.iocoder.yudao.framework.security.core.util.SecurityFrameworkUtils;
import cn.iocoder.yudao.module.system.controller.admin.tenant.vo.tenant.TenantSaveReqVO;
import cn.iocoder.yudao.module.system.service.tenant.TenantService;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.security.authentication.UsernamePasswordAuthenticationToken;
import org.springframework.security.core.Authentication;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import lombok.extern.slf4j.Slf4j;
import javax.validation.ConstraintViolationException;

import java.sql.Timestamp;
import java.time.Instant;
import java.time.LocalDateTime;
import java.time.ZoneId;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.regex.Pattern;

/**
 * Idempotent handoff from the owner control plane to the main system.
 * The endpoint deliberately returns FAILED instead of rolling back the request row,
 * so an owner can retry a transient failure with the same idempotency key.
 */
@Service
@Slf4j
public class SaasProvisioningService {
    private static final Pattern UUID_PATTERN = Pattern.compile("^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$");
    private static final Pattern USERNAME_PATTERN = Pattern.compile("^[a-zA-Z0-9]{4,30}$");
    private final JdbcTemplate jdbc;
    private final TenantService tenants;

    public SaasProvisioningService(JdbcTemplate jdbc, TenantService tenants) {
        this.jdbc = jdbc;
        this.tenants = tenants;
    }

    public Map<String, Object> provision(SaasProvisioningRequest request) {
        validate(request);
        List<Map<String, Object>> existing = jdbc.queryForList(
                "SELECT id,tenant_id,tenant_uuid,organization_name,plan_id,package_id,status,failure_reason FROM saas_provisioning_requests WHERE idempotency_key=?",
                request.idempotencyKey);
        if (!existing.isEmpty()) {
            Map<String, Object> row = existing.get(0);
            // An idempotency key can only retry its original organization and
            // immutable Owner tenant. Otherwise an ACTIVE response could
            // incorrectly bind another institution to the previous tenant.
            if (!request.tenantUuid.equals(row.get("tenant_uuid"))
                    || !request.organizationName.equals(row.get("organization_name"))
                    || request.planId != ((Number) row.get("plan_id")).longValue()
                    || request.packageId != ((Number) row.get("package_id")).longValue()) {
                throw new IllegalArgumentException("幂等申请与原机构不一致");
            }
            String status = String.valueOf(row.get("status"));
            if ("ACTIVE".equals(status)) {
                Object tenantId = row.get("tenant_id");
                if (!(tenantId instanceof Number) ||
                        jdbc.queryForList("SELECT id FROM system_tenant WHERE id=? AND tenant_uuid=? "
                                + "AND package_id=? AND registration_source='owner-control-plane' AND deleted=0",
                                ((Number) tenantId).longValue(), request.tenantUuid,
                                request.packageId).size() != 1) {
                    // Do not re-issue an old ACTIVE claim when the actual
                    // tenant has disappeared, been deactivated or rebound.
                    // The Owner must reconcile it; never silently recreate.
                    throw new IllegalStateException("CORE_TENANT_BINDING_REQUIRES_RECONCILIATION");
                }
                return response(status, row);
            }
            if ("PROVISIONING".equals(status)) return response(status, row);
            if (jdbc.update("UPDATE saas_provisioning_requests SET status='PROVISIONING',failure_reason=NULL WHERE id=? AND status='FAILED'", row.get("id")) != 1)
                return response("PROVISIONING", map("tenant_uuid", request.tenantUuid));
        } else {
            // A different request must never reuse the same immutable Owner
            // tenant UUID even if it also supplies a unique application ID.
            if (!jdbc.queryForList("SELECT idempotency_key FROM saas_provisioning_requests WHERE tenant_uuid=?",
                    request.tenantUuid).isEmpty()) {
                throw new IllegalArgumentException("机构 UUID 已绑定其他申请");
            }
            try {
                jdbc.update("INSERT INTO saas_provisioning_requests(idempotency_key,tenant_uuid,organization_name,contact_name,contact_mobile,plan_id,package_id,status) VALUES (?,?,?,?,?,?,?,'PROVISIONING')",
                        request.idempotencyKey, request.tenantUuid, request.organizationName, request.contactName,
                        request.contactMobile, request.planId, request.packageId);
            } catch (DuplicateKeyException concurrentClaim) {
                // Another request won the unique application/tenant claim.
                // Return uncertainty; the caller must read back before retry.
                return response("PROVISIONING", map("tenant_uuid", request.tenantUuid));
            }
        }

        try {
            // Check the effective SaaS package on both first provisioning and
            // retries; a half-finished prior attempt must not bypass the plan.
            int planMaxUsers = maxUsers(request.planId);
            int seats = resolveSeatLimit(planMaxUsers, request.seatLimit, planMaxUsers);
            List<Map<String, Object>> byUuid = jdbc.queryForList(
                    "SELECT id,registration_source,package_id FROM system_tenant "
                    + "WHERE tenant_uuid=? AND deleted=0", request.tenantUuid);
            Long tenantId;
            if (byUuid.isEmpty()) {
                TenantSaveReqVO create = new TenantSaveReqVO();
                create.setName(request.organizationName);
                create.setContactName(request.contactName);
                create.setContactMobile(request.contactMobile);
                create.setStatus(0);
                create.setPackageId(request.packageId);
                create.setExpireTime(request.expiresAt);
                // An absent Owner seat override means the plan limit, NEVER
                // an unbounded number of accounts.
                create.setAccountCount(seats);
                create.setUsername(request.adminUsername);
                create.setPassword(request.adminPassword);
                create.setWebsites(Collections.emptyList());
                tenantId = createTenantAsProvisioningOwner(create);
                jdbc.update("UPDATE system_tenant SET tenant_uuid=?,registration_status='active',registration_source='owner-control-plane' WHERE id=?",
                        request.tenantUuid, tenantId);
            } else {
                if (byUuid.size() != 1
                        || !"owner-control-plane".equals(byUuid.get(0).get("registration_source"))
                        || !(byUuid.get(0).get("package_id") instanceof Number)
                        || ((Number) byUuid.get(0).get("package_id")).longValue() != request.packageId) {
                    throw new IllegalArgumentException("CORE_TENANT_BINDING_REQUIRES_RECONCILIATION");
                }
                tenantId = ((Number) byUuid.get(0).get("id")).longValue();
            }
            jdbc.update("INSERT INTO tenant_subscriptions(tenant_id,plan_id,status,start_time,expire_time) VALUES (?,?,'active',CURRENT_TIMESTAMP,?) ON DUPLICATE KEY UPDATE plan_id=VALUES(plan_id),status='active',expire_time=VALUES(expire_time)",
                    tenantId, request.planId, Timestamp.valueOf(request.expiresAt));
            jdbc.update("INSERT INTO tenant_usage(tenant_id,user_count) VALUES (?,1) ON DUPLICATE KEY UPDATE tenant_id=VALUES(tenant_id)", tenantId);
            jdbc.update("UPDATE saas_provisioning_requests SET tenant_id=?,status='ACTIVE',failure_reason=NULL WHERE idempotency_key=?",
                    tenantId, request.idempotencyKey);
            return response("ACTIVE", map("tenant_id", tenantId, "tenant_uuid", request.tenantUuid));
        } catch (RuntimeException ex) {
            // Opt-in, disposable QA diagnostics: only exception classes and
            // validation field names, never messages, SQL or credentials.
            // Normal deployments do not emit this diagnostic.
            if ("true".equalsIgnoreCase(System.getenv("REHAB_QA_SAFE_DIAGNOSTICS"))) {
                Throwable current = ex;
                for (int i = 0; i < 5 && current != null; i++, current = current.getCause()) {
                    String fields = "";
                    if (current instanceof ConstraintViolationException) {
                        fields = ((ConstraintViolationException) current).getConstraintViolations()
                                .stream().map(v -> v.getPropertyPath().toString())
                                .sorted().distinct().toList().toString();
                    }
                    log.warn("QA_PROVISION_DIAGNOSTIC level={} class={} fields={}",
                            i, current.getClass().getSimpleName(), fields);
                }
            }
            String reason = safeMessage(ex);
            jdbc.update("UPDATE saas_provisioning_requests SET status='FAILED',failure_reason=? WHERE idempotency_key=?", reason, request.idempotencyKey);
            return response("FAILED", map("tenant_uuid", request.tenantUuid, "failure_reason", reason));
        }
    }

    /** Read-only recovery check. A ledger receipt alone is not proof of a
     * currently usable Core institution or its initial administrator. */
    @Transactional(readOnly = true)
    public Map<String, Object> readback(SaasProvisioningReadbackRequest request) {
        if (request == null || !UUID_PATTERN.matcher(value(request.idempotencyKey)).matches()
                || !UUID_PATTERN.matcher(value(request.tenantUuid)).matches()
                || request.planId < 1 || request.packageId < 1
                || (request.seatLimit != null && request.seatLimit < 1)) {
            throw new IllegalArgumentException("INVALID_PROVISIONING_SCOPE");
        }
        List<Map<String, Object>> rows = jdbc.queryForList(
                "SELECT tenant_id,tenant_uuid,plan_id,package_id,status FROM saas_provisioning_requests WHERE idempotency_key=?",
                request.idempotencyKey);
        if (rows.isEmpty()) {
            if (!jdbc.queryForList("SELECT id FROM saas_provisioning_requests WHERE tenant_uuid=?", request.tenantUuid).isEmpty())
                throw new IllegalArgumentException("INVALID_PROVISIONING_SCOPE");
            return response("NOT_FOUND", map("tenant_uuid", request.tenantUuid));
        }
        Map<String, Object> row = rows.get(0);
        if (!request.tenantUuid.equals(row.get("tenant_uuid"))
                || request.planId != ((Number) row.get("plan_id")).longValue()
                || request.packageId != ((Number) row.get("package_id")).longValue())
            throw new IllegalArgumentException("INVALID_PROVISIONING_SCOPE");
        String status = String.valueOf(row.get("status"));
        if (!"ACTIVE".equals(status)) return response(status, map("tenant_uuid", request.tenantUuid));
        Object tenantId = row.get("tenant_id");
        if (!(tenantId instanceof Number))
            return response("RECONCILIATION_REQUIRED", map("tenant_uuid", request.tenantUuid));
        long id = ((Number) tenantId).longValue();
        List<Map<String,Object>> actual = jdbc.queryForList(
                "SELECT t.account_count,pl.max_users FROM system_tenant t " +
                "JOIN system_tenant_package p ON p.id=t.package_id AND p.status=0 AND p.deleted=0 " +
                "JOIN tenant_subscriptions s ON s.tenant_id=t.id AND s.plan_id=? AND s.status='active' " +
                "JOIN saas_plans pl ON pl.id=s.plan_id AND pl.status=1 " +
                "WHERE t.id=? AND t.tenant_uuid=? AND t.package_id=? AND t.status=0 AND t.deleted=0 " +
                "AND t.registration_source='owner-control-plane' AND t.registration_status='active' " +
                "AND t.expire_time>CURRENT_TIMESTAMP AND s.start_time<=CURRENT_TIMESTAMP " +
                "AND (s.expire_time IS NULL OR s.expire_time>CURRENT_TIMESTAMP) " +
                "AND EXISTS (SELECT 1 FROM system_users u JOIN system_user_role ur ON ur.user_id=u.id AND ur.tenant_id=u.tenant_id " +
                "JOIN system_role r ON r.id=ur.role_id AND r.tenant_id=ur.tenant_id " +
                "WHERE u.id=t.contact_user_id AND u.tenant_id=t.id AND u.status=0 AND u.deleted=0 " +
                "AND ur.deleted=0 AND r.deleted=0 AND r.status=0 AND r.code='tenant_admin')",
                request.planId,id,request.tenantUuid,request.packageId);
        if (actual.size()!=1)
            return response("RECONCILIATION_REQUIRED", map("tenant_uuid",request.tenantUuid));
        int max = ((Number)actual.get(0).get("max_users")).intValue();
        int seats = ((Number)actual.get(0).get("account_count")).intValue();
        if (seats<1 || seats>max || seats!=(request.seatLimit==null?max:request.seatLimit))
            return response("RECONCILIATION_REQUIRED", map("tenant_uuid",request.tenantUuid));
        return response("ACTIVE",map("tenant_uuid",request.tenantUuid,"tenant_id",id,
                "plan_id",request.planId,"package_id",request.packageId,"seat_limit",seats,"admin_bound",true));
    }

    /** Revision-ordered, authenticated Owner updates for existing Core tenants only. */
    @Transactional
    public Map<String, Object> syncEntitlements(SaasEntitlementSyncRequest request) {
        if (request == null || !UUID_PATTERN.matcher(value(request.tenantUuid)).matches()
                || request.revision < 1 || request.expiresAtMs <= System.currentTimeMillis()
                || (request.seatLimit != null && request.seatLimit < 1)) {
            throw new IllegalArgumentException("主系统授权同步参数无效");
        }
        LocalDateTime expiry = LocalDateTime.ofInstant(Instant.ofEpochMilli(request.expiresAtMs), ZoneId.systemDefault());
        List<Map<String, Object>> records = jdbc.queryForList(
                "SELECT tenant_id,status,entitlement_revision FROM saas_provisioning_requests WHERE tenant_uuid=? FOR UPDATE",
                request.tenantUuid);
        if (records.size() != 1 || !"ACTIVE".equals(records.get(0).get("status"))
                || !(records.get(0).get("tenant_id") instanceof Number)) {
            throw new IllegalArgumentException("机构尚未通过 Owner 开通");
        }
        long current = ((Number) records.get(0).get("entitlement_revision")).longValue();
        if (request.revision <= current) return response("ACTIVE", map("revision", current));
        long tenantId = ((Number) records.get(0).get("tenant_id")).longValue();
        // Resolve the plan on every entitlement change: Owner is not allowed
        // to exceed the signed SaaS plan just by omitting its seat override.
        List<Map<String, Object>> planRows = jdbc.queryForList(
                "SELECT t.account_count,p.max_users FROM system_tenant t " +
                "JOIN tenant_subscriptions s ON s.tenant_id=t.id " +
                "JOIN saas_plans p ON p.id=s.plan_id WHERE t.id=? AND t.tenant_uuid=? " +
                "AND t.deleted=0 AND t.registration_source='owner-control-plane' " +
                "AND s.status IN ('active','trialing') AND p.status=1 FOR UPDATE",
                tenantId, request.tenantUuid);
        if (planRows.size() != 1) throw new IllegalArgumentException("主系统套餐或租户未验证");
        Map<String, Object> plan = planRows.get(0);
        int seats = resolveSeatLimit(((Number) plan.get("max_users")).intValue(),
                request.seatLimit, ((Number) plan.get("account_count")).intValue());
        if (jdbc.update("UPDATE system_tenant SET expire_time=?,account_count=? WHERE id=? AND tenant_uuid=? AND deleted=0 AND registration_source='owner-control-plane'",
                Timestamp.valueOf(expiry), seats, tenantId, request.tenantUuid) != 1) {
            throw new IllegalArgumentException("Owner 授权机构不存在或已失效");
        }
        if (jdbc.update("UPDATE tenant_subscriptions SET expire_time=? WHERE tenant_id=? AND status<>'cancelled'",
                Timestamp.valueOf(expiry), tenantId) != 1) {
            throw new IllegalArgumentException("机构订阅不可更新");
        }
        jdbc.update("UPDATE saas_provisioning_requests SET entitlement_revision=? WHERE tenant_uuid=?",
                request.revision, request.tenantUuid);
        return response("ACTIVE", map("tenant_id", tenantId, "revision", request.revision));
    }

    /** TenantService relies on the normal request user for creator/updater audit fields.
     * Provisioning is an authenticated machine-to-machine operation, so provide a
     * short-lived internal principal without exposing it to the rest of the request.
     */
    private Long createTenantAsProvisioningOwner(TenantSaveReqVO create) {
        Authentication previous = SecurityFrameworkUtils.getAuthentication();
        try {
            LoginUser provisioningOwner = new LoginUser();
            provisioningOwner.setId(1L);
            SecurityContextHolder.getContext().setAuthentication(
                    new UsernamePasswordAuthenticationToken(provisioningOwner, null, Collections.emptyList()));
            return TenantUtils.executeIgnore(() -> tenants.createTenant(create));
        } finally {
            if (previous == null) {
                SecurityContextHolder.clearContext();
            } else {
                SecurityContextHolder.getContext().setAuthentication(previous);
            }
        }
    }

    private int maxUsers(long planId) {
        List<Map<String, Object>> rows = jdbc.queryForList("SELECT max_users FROM saas_plans WHERE id=? AND status=1", planId);
        if (rows.isEmpty()) throw new IllegalArgumentException("套餐不可用");
        return ((Number) rows.get(0).get("max_users")).intValue();
    }
    /** Never permit an Owner entitlement to exceed its active SaaS plan. */
    static int resolveSeatLimit(int planMaxUsers, Integer requested, int current) {
        if (planMaxUsers < 1) throw new IllegalArgumentException("套餐用户数无效");
        int seats = requested == null ? current : requested;
        if (seats < 1 || seats > planMaxUsers)
            throw new IllegalArgumentException("授权席位超出套餐上限");
        return seats;
    }

    private void validate(SaasProvisioningRequest request) {
        if (request == null || !UUID_PATTERN.matcher(value(request.idempotencyKey)).matches()
                || !UUID_PATTERN.matcher(value(request.tenantUuid)).matches()) throw new IllegalArgumentException("幂等键或租户 UUID 不合法");
        if (blank(request.organizationName) || request.organizationName.length() > 120
                || blank(request.contactName) || request.contactName.length() > 80) throw new IllegalArgumentException("机构信息不合法");
        if (request.planId < 1) throw new IllegalArgumentException("套餐计划不合法");
        if (request.packageId < 1) throw new IllegalArgumentException("租户套餐不合法");
        if (request.seatLimit != null && request.seatLimit < 1) throw new IllegalArgumentException("主系统授权席位数不合法");
        if (request.expiresAt == null || !request.expiresAt.isAfter(LocalDateTime.now())) throw new IllegalArgumentException("到期时间不合法");
        if (!USERNAME_PATTERN.matcher(value(request.adminUsername)).matches() || request.adminPassword == null || request.adminPassword.length() < 12 || request.adminPassword.length() > 72) throw new IllegalArgumentException("初始管理员凭据不合法");
    }

    private static String value(String value) { return value == null ? "" : value; }
    private static boolean blank(String value) { return value == null || value.trim().isEmpty(); }
    // Untrusted JDBC/TenantService exception text may contain raw SQL
    // parameters, phone numbers or administrator credentials. Never persist
    // it in failure_reason (which is exposed to the Owner control plane).
    static String safeMessage(RuntimeException ex) {
        return "CORE_PROVISIONING_REQUIRES_REVIEW";
    }
    private static Map<String, Object> map(Object... values) { Map<String, Object> result = new HashMap<>(); for (int i = 0; i + 1 < values.length; i += 2) result.put(String.valueOf(values[i]), values[i + 1]); return result; }
    private static Map<String, Object> response(String status, Map<String, Object> row) { Map<String, Object> response = new HashMap<>(row); response.put("status", status); return response; }
}