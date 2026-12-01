package cn.iocoder.yudao.module.rehab.service.hep;

import cn.iocoder.yudao.framework.tenant.core.context.TenantContextHolder;
import org.aspectj.lang.annotation.Aspect;
import org.aspectj.lang.annotation.Before;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;
import static cn.iocoder.yudao.framework.common.exception.enums.GlobalErrorCodeConstants.FORBIDDEN;
import static cn.iocoder.yudao.framework.common.exception.util.ServiceExceptionUtil.exception;

/**
 * SaaS HEP feature gate. Reuses the existing tenant package menu capability;
 * the signed Owner/Core subscription remains authoritative independently.
 * Users must ALSO hold their own role permissions. Never use a tenant-ID allowlist.
 */
@Aspect
@Component
public class RehabHepTenantGate {
    private final JdbcTemplate jdbc;
    private final String deploymentMode;
    private final boolean bridgeEnabled;

    @Autowired
    public RehabHepTenantGate(JdbcTemplate jdbc,
            @Value("${yudao.deployment.mode:internal}") String deploymentMode,
            @Value("${REHAB_HEP_BRIDGE_ENABLED:false}") boolean bridgeEnabled) {
        this.jdbc = jdbc;
        this.deploymentMode = deploymentMode;
        this.bridgeEnabled = bridgeEnabled;
    }

    /** Explicit test constructor; production wiring always uses the three-argument fail-closed constructor. */
    public RehabHepTenantGate(JdbcTemplate jdbc, String deploymentMode) {
        this(jdbc, deploymentMode, true);
    }

    /** Patient enrollment/token issuance must not create an unusable Core binding when HEP is disabled. */
    public void requirePatientAccess(Long tenantId) {
        if (!bridgeEnabled) deny();
        requireTenant(tenantId);
    }

    public void requireCurrentTenant() {
        requireTenant(TenantContextHolder.getRequiredTenantId());
    }

    public void requireTenant(Long tenantId) {
        if (tenantId == null || tenantId <= 0) deny();
        // A legacy "internal" deployment may now host multiple licensed
        // tenants: never silently bypass the package gate just because the
        // runtime profile was not changed during an upgrade.
        // Standalone mode is an EXPLICIT exception and only for an actual
        // single institution without any SaaS subscription rows.
        if ("standalone".equalsIgnoreCase(deploymentMode)) {
            Integer tenants=jdbc.queryForObject(
                "SELECT COUNT(*) FROM system_tenant WHERE deleted=0",Integer.class);
            Integer subscriptions=jdbc.queryForObject(
                "SELECT COUNT(*) FROM tenant_subscriptions",Integer.class);
            if (Integer.valueOf(1).equals(tenants)&&Integer.valueOf(0).equals(subscriptions)) return;
        }
        Integer granted = jdbc.queryForObject(
            "SELECT COUNT(DISTINCT t.id) FROM system_tenant t " +
            "JOIN system_tenant_package p ON p.id=t.package_id AND p.status=0 AND p.deleted=0 " +
            "JOIN system_menu m ON m.permission='rehab:hep:workspace:view' AND m.status=0 AND m.deleted=0 " +
            "JOIN tenant_subscriptions s ON s.tenant_id=t.id AND s.status IN ('trialing','active') " +
            "JOIN saas_plans pl ON pl.id=s.plan_id AND pl.status=1 " +
            "WHERE t.id=? AND t.status=0 AND t.deleted=0 AND t.registration_status='active' " +
            "AND t.expire_time>CURRENT_TIMESTAMP AND s.start_time<=CURRENT_TIMESTAMP " +
            "AND (s.expire_time IS NULL OR s.expire_time>CURRENT_TIMESTAMP) " +
            "AND JSON_CONTAINS(p.menu_ids,CAST(m.id AS CHAR))=1",
            Integer.class,tenantId);
        if (!Integer.valueOf(1).equals(granted)) deny();
    }

    private static void deny() {
        // Core's global handler maps ResponseStatusException to generic code
        // 500, despite the request being a normal authorization denial.
        // Reuse the established FORBIDDEN business code (no tenant leakage).
        throw exception(FORBIDDEN);
    }

    @Before("execution(* cn.iocoder.yudao.module.rehab.controller.admin.hep.RehabHepController.*(..)) || " +
            "execution(* cn.iocoder.yudao.module.rehab.controller.admin.hep.RehabHepWorkspaceController.*(..))")
    public void protectHepBusinessControllers() { requireCurrentTenant(); }
}
