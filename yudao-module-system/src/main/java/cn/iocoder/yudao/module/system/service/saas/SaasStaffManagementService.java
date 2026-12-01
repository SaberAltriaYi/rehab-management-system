package cn.iocoder.yudao.module.system.service.saas;

import cn.iocoder.yudao.framework.tenant.core.context.TenantContextHolder;
import cn.iocoder.yudao.module.system.service.permission.PermissionService;
import cn.iocoder.yudao.module.system.service.oauth2.OAuth2TokenService;
import cn.iocoder.yudao.module.system.service.tenant.TenantRolePermissionTemplate;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.security.access.AccessDeniedException;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import java.util.*;

@Service
@org.springframework.boot.autoconfigure.condition.ConditionalOnProperty(name="yudao.deployment.mode",havingValue="saas")
public class SaasStaffManagementService {
    private final JdbcTemplate db;
    private final SaasTenantAdministrator administrator;
    private final SaasTenantAccessService access;
    private final SaasStaffWriteGuard guard;
    private final PermissionService permissions;
    private final OAuth2TokenService tokens;
    private static final Set<String> ROLES=Set.of("tenant_admin","tenant_rehab_therapist");
    public SaasStaffManagementService(JdbcTemplate db,SaasTenantAdministrator administrator,SaasTenantAccessService access,
            SaasStaffWriteGuard guard,PermissionService permissions,OAuth2TokenService tokens) {
        this.db=db;this.administrator=administrator;this.access=access;this.guard=guard;this.permissions=permissions;this.tokens=tokens;
    }
    private static AccessDeniedException denied(){return new AccessDeniedException("STAFF_OPERATION_NOT_ALLOWED");}
    public List<Map<String,Object>> list(long afterId) {
        administrator.requireCurrent();access.requireCurrentTenant();long tenant=TenantContextHolder.getRequiredTenantId();
        List<Map<String,Object>> rows=db.queryForList("SELECT id,username,nickname,status FROM system_users WHERE tenant_id=? AND deleted=0 AND id>? ORDER BY id LIMIT 100",tenant,afterId);
        for(Map<String,Object> row:rows)row.put("roles",db.queryForList("SELECT r.code FROM system_user_role ur JOIN system_role r ON r.id=ur.role_id AND r.tenant_id=ur.tenant_id WHERE ur.tenant_id=? AND ur.user_id=? AND ur.deleted=0 AND r.deleted=0 AND r.status=0 ORDER BY r.code",String.class,tenant,row.get("id")));
        return rows;
    }
    @Transactional(rollbackFor=Exception.class)
    public void changeRole(long user,String code) {
        long actor=administrator.requireCurrent();long tenant=guard.lock();verifyActor(tenant,actor);access.requireCurrentTenant();target(tenant,user);
        if(!ROLES.contains(code))throw denied();
        // Protected/clinical identities cannot be overwritten by the self-service UI.
        List<String> current=db.queryForList("SELECT r.code FROM system_user_role ur JOIN system_role r ON r.id=ur.role_id AND r.tenant_id=ur.tenant_id WHERE ur.tenant_id=? AND ur.user_id=? AND ur.deleted=0 AND r.deleted=0",String.class,tenant,user);
        if(current.stream().anyMatch(r->!ROLES.contains(r)))throw denied();
        List<Long> roles=db.queryForList("SELECT id FROM system_role WHERE tenant_id=? AND code=? AND type=1 AND status=0 AND deleted=0",Long.class,tenant,code);
        if(roles.size()!=1)throw denied();long role=roles.get(0);
        Set<String> allowed=new HashSet<>(TenantRolePermissionTemplate.definition(code).getPermissions());
        if(db.queryForObject("SELECT COUNT(*) FROM saas_provisioning_requests WHERE tenant_id=? AND rule_version='RULE_A_V1' AND status='ACTIVE'",Integer.class,tenant)==1)
            allowed.addAll(TenantRolePermissionTemplate.ruleAExtras(code));
        List<String> effective=db.queryForList("SELECT m.permission FROM system_role_menu rm JOIN system_menu m ON m.id=rm.menu_id AND m.deleted=0 AND m.status=0 WHERE rm.tenant_id=? AND rm.role_id=? AND rm.deleted=0",String.class,tenant,role);
        if(effective.stream().anyMatch(p->p!=null&&!p.isEmpty()&&!allowed.contains(p)))throw denied();
        guard.protectRoleAssignment(user,Collections.singleton(role));
        permissions.assignUserRole(user,Collections.singleton(role));
        tokens.removeAccessToken(user,2);
        audit(tenant,actor,user,"ROLE_CHANGED",code);
    }
    @Transactional(rollbackFor=Exception.class)
    public void disable(long user) {
        long actor=administrator.requireCurrent();long tenant=guard.lock();verifyActor(tenant,actor);access.requireCurrentTenant();target(tenant,user);
        guard.protectRemoval(Collections.singleton(user));
        if(db.update("UPDATE system_users SET status=1 WHERE tenant_id=? AND id=? AND deleted=0",tenant,user)!=1)throw denied();
        tokens.removeAccessToken(user,2);
        audit(tenant,actor,user,"DISABLED",null);
    }
    private void verifyActor(long tenant,long actor) {
        if(db.queryForList("SELECT u.id FROM system_users u JOIN system_user_role ur ON ur.user_id=u.id AND ur.tenant_id=u.tenant_id JOIN system_role r ON r.id=ur.role_id AND r.tenant_id=u.tenant_id " +
            "WHERE u.id=? AND u.tenant_id=? AND u.status=0 AND u.deleted=0 AND ur.deleted=0 AND r.code='tenant_admin' AND r.status=0 AND r.deleted=0 FOR UPDATE",Long.class,actor,tenant).isEmpty())throw denied();
    }
    private void target(long tenant,long user) {if(user<1||db.queryForList("SELECT id FROM system_users WHERE tenant_id=? AND id=? AND deleted=0",Long.class,tenant,user).size()!=1)throw denied();}
    private void audit(long tenant,long actor,long user,String action,String role) {
        db.update("INSERT INTO saas_staff_management_audit(tenant_id,actor_user_id,target_user_id,action,role_code) VALUES(?,?,?,?,?)",tenant,actor,user,action,role);
    }
}
