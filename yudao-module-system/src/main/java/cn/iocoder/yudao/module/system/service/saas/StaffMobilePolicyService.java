package cn.iocoder.yudao.module.system.service.saas;

import cn.iocoder.yudao.framework.tenant.core.context.TenantContextHolder;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.security.access.AccessDeniedException;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import java.util.*;

@Service
public class StaffMobilePolicyService {
    private final JdbcTemplate db;
    private final SaasTenantAdministrator administrator;
    private final SaasTenantAccessService access;
    private final StaffMobileIngress ingress;
    public StaffMobilePolicyService(JdbcTemplate db, SaasTenantAdministrator administrator,
                                    SaasTenantAccessService access, StaffMobileIngress ingress) {
        this.db=db; this.administrator=administrator; this.access=access; this.ingress=ingress;
    }
    public record Policy(boolean enabled, boolean therapistAllowed, boolean managerAllowed, long revision) {}
    public record Settings(Policy policy, StaffMobileIngress.Network network) {}
    private static AccessDeniedException denied(){return new AccessDeniedException("员工手机访问未获允许，请联系机构负责人");}
    public boolean isMobileChannel() { return ingress.mobile(); }
    public boolean canManage() {
        try { requireManager(); return true; } catch(AccessDeniedException e){return false;}
    }
    private long requireManager() {
        if(ingress.mobile()) throw denied();
        long actor=administrator.requireCurrent();
        long tenant=TenantContextHolder.getRequiredTenantId();
        // tenant_admin is assignable. The recorded institution responsible
        // administrator is the narrower existing authority, not an added role.
        Integer count=db.queryForObject("SELECT COUNT(*) FROM system_tenant WHERE id=? AND contact_user_id=? AND deleted=0 AND status=0",
                Integer.class,tenant,actor);
        if(count==null || count!=1) throw denied();
        return actor;
    }
    public Settings get() {
        requireManager(); access.requireCurrentTenant();
        return new Settings(policy(TenantContextHolder.getRequiredTenantId()),ingress.network());
    }
    Policy policy(long tenant) {
        List<Policy> rows=db.query("SELECT enabled,therapist_allowed,manager_allowed,revision FROM saas_staff_mobile_policy WHERE tenant_id=?",
                (rs,i)->new Policy(rs.getBoolean(1),rs.getBoolean(2),rs.getBoolean(3),rs.getLong(4)),tenant);
        return rows.isEmpty()?new Policy(false,true,true,0):rows.get(0);
    }
    @Transactional(rollbackFor=Exception.class)
    public Settings update(boolean enabled, boolean therapist, boolean manager,long expectedRevision) {
        long actor=requireManager(), tenant=TenantContextHolder.getRequiredTenantId();
        if(db.queryForList("SELECT tenant_id FROM tenant_subscriptions WHERE tenant_id=? FOR UPDATE",Long.class,tenant).size()!=1) throw denied();
        requireManager(); access.requireCurrentTenant();
        if(enabled && !therapist && !manager) throw new IllegalArgumentException("开启时至少选择一个岗位");
        Policy old=policy(tenant);
        if(old.revision()!=expectedRevision) throw new IllegalStateException("设置已变化，请刷新后重试");
        if(old.enabled()==enabled && old.therapistAllowed()==therapist && old.managerAllowed()==manager)
            return new Settings(old,ingress.network());
        long next=Math.addExact(old.revision(),1);
        if(old.revision()==0) db.update("INSERT INTO saas_staff_mobile_policy(tenant_id,enabled,therapist_allowed,manager_allowed,revision,updated_by) VALUES(?,?,?,?,?,?)",tenant,enabled,therapist,manager,next,actor);
        else if(db.update("UPDATE saas_staff_mobile_policy SET enabled=?,therapist_allowed=?,manager_allowed=?,revision=?,updated_by=? WHERE tenant_id=? AND revision=?",
                enabled,therapist,manager,next,actor,tenant,expectedRevision)!=1) throw new IllegalStateException("设置已变化，请刷新");
        db.update("INSERT INTO saas_staff_management_audit(tenant_id,actor_user_id,target_user_id,action,role_code) VALUES(?,?,?,?,?)",
                tenant,actor,actor,"MOBILE_POLICY_CHANGED",(enabled?"ON":"OFF")+":therapist="+therapist+":manager="+manager+":rev="+next);
        return new Settings(new Policy(enabled,therapist,manager,next),ingress.network());
    }
    public long requireAllowed(Long tenant,Long user) {
        if(tenant==null || tenant<=0 || user==null || user<=0) throw denied();
        Policy p=policy(tenant);
        if(!p.enabled()) throw denied();
        List<String> roles=db.queryForList("SELECT r.code FROM system_user_role ur JOIN system_role r ON r.id=ur.role_id AND r.tenant_id=ur.tenant_id "+
                "JOIN system_users u ON u.id=ur.user_id AND u.tenant_id=ur.tenant_id JOIN system_tenant t ON t.id=u.tenant_id "+
                "WHERE ur.tenant_id=? AND ur.user_id=? AND ur.deleted=0 AND r.deleted=0 AND r.status=0 AND u.deleted=0 AND u.status=0 AND t.deleted=0 AND t.status=0 AND t.registration_status='active' AND t.expire_time>CURRENT_TIMESTAMP",
                String.class,tenant,user);
        if(!(p.therapistAllowed()&&roles.contains("tenant_rehab_therapist") || p.managerAllowed()&&roles.contains("tenant_admin"))) throw denied();
        return p.revision();
    }
}
