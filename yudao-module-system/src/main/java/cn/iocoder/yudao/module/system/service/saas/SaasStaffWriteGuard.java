package cn.iocoder.yudao.module.system.service.saas;

import cn.iocoder.yudao.framework.tenant.core.context.TenantContextHolder;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.security.access.AccessDeniedException;
import org.springframework.stereotype.Service;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import java.util.*;

/** Shared by legacy user status/delete/import and permission assignment writers.
 * The subscription row lock is retained until the caller's transaction commits. */
@Service
@ConditionalOnProperty(name="yudao.deployment.mode",havingValue="saas")
public class SaasStaffWriteGuard {
    private final JdbcTemplate db;
    public SaasStaffWriteGuard(JdbcTemplate db){this.db=db;}
    private static AccessDeniedException denied(){return new AccessDeniedException("STAFF_SCOPE_OR_LAST_ADMIN_PROTECTED");}
    public long lock() {
        Long tenant=TenantContextHolder.getTenantId();
        if(tenant==null||tenant<=0||TenantContextHolder.isIgnore()||!TransactionSynchronizationManager.isActualTransactionActive())throw denied();
        if(db.queryForList("SELECT tenant_id FROM tenant_subscriptions WHERE tenant_id=? FOR UPDATE",Long.class,tenant).size()!=1)throw denied();
        return tenant;
    }
    public void protectRemoval(Collection<Long> users) {
        if(users==null||users.isEmpty())return;
        long tenant=lock();
        for(Long id:users)if(id==null||db.queryForList("SELECT id FROM system_users WHERE tenant_id=? AND id=? AND deleted=0",Long.class,tenant,id).size()!=1)throw denied();
        List<Long> admins=db.queryForList("SELECT u.id FROM system_users u JOIN system_user_role ur ON ur.user_id=u.id AND ur.tenant_id=u.tenant_id " +
            "JOIN system_role r ON r.id=ur.role_id AND r.tenant_id=ur.tenant_id WHERE u.tenant_id=? AND u.status=0 AND u.deleted=0 " +
            "AND ur.deleted=0 AND r.deleted=0 AND r.status=0 AND r.code='tenant_admin' FOR UPDATE",Long.class,tenant);
        if(admins.stream().anyMatch(users::contains)&&admins.stream().allMatch(users::contains))throw denied();
    }
    public void protectRoleAssignment(Long user,Set<Long> proposed) {
        Long tenant=TenantContextHolder.getTenantId();if(tenant==null||tenant<=0||TenantContextHolder.isIgnore())throw denied();
        List<Long> current=db.queryForList("SELECT r.id FROM system_user_role ur JOIN system_role r ON r.id=ur.role_id AND r.tenant_id=ur.tenant_id " +
            "WHERE ur.tenant_id=? AND ur.user_id=? AND ur.deleted=0 AND r.deleted=0 AND r.status=0 AND r.code='tenant_admin'",Long.class,tenant,user);
        // Bootstrap creates a user's first role before its subscription exists.
        // No administrator is removed in that case. All removals take the mutex.
        if(current.stream().anyMatch(id->proposed==null||!proposed.contains(id)))protectRemoval(Collections.singleton(user));
    }
}
