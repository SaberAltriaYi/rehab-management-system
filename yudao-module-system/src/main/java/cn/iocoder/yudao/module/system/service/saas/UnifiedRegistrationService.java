package cn.iocoder.yudao.module.system.service.saas;

import cn.iocoder.yudao.framework.common.util.json.JsonUtils;
import cn.iocoder.yudao.module.system.dal.dataobject.permission.MenuDO;
import cn.iocoder.yudao.module.system.service.tenant.TenantRolePermissionTemplate;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.support.GeneratedKeyHolder;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import java.sql.*;
import java.util.*;

/** Rule A uses JDBC on one Spring-managed connection: no nested dynamic-datasource
 * createTenant transaction, no remote call in the transaction, no cleartext secrets. */
@Service
public class UnifiedRegistrationService {
    private final JdbcTemplate db;
    private final PasswordEncoder passwords;
    private final boolean enabled;
    private static final String RULE="RULE_A_V1";
    private static final String[] NAMES={"家庭康复 HEP","HEP动作库查看","HEP动作创建","HEP动作审核","HEP模板查看","HEP模板创建","HEP处方创建","HEP处方签发","HEP反馈审核","HEP机构集成管理","邀请家庭训练"};
    private static final String[] PERMS={"rehab:hep:workspace:view","rehab:hep:exercise:view","rehab:hep:exercise:create","rehab:hep:exercise:review","rehab:hep:template:view","rehab:hep:template:create","rehab:hep:prescription:create","rehab:hep:prescription:issue","rehab:hep:feedback:review","rehab:hep:integration:admin","rehab:patient:app-invite"};
    private static final Set<String> ADMIN_HEP=Set.of(PERMS[0],PERMS[1],PERMS[2],PERMS[4],PERMS[5],PERMS[9]);
    public UnifiedRegistrationService(JdbcTemplate db,PasswordEncoder passwords,
            @Value("${yudao.provisioning.unified-registration-a-enabled:false}") boolean enabled) {
        this.db=db;this.passwords=passwords;this.enabled=enabled;
    }
    private static IllegalArgumentException invalid(){return new IllegalArgumentException("INVALID_RULE_A_SCOPE");}
    private void check(Map<String,Object> r,boolean mutation) {
        if(!enabled)throw invalid();
        if(mutation&&!TransactionSynchronizationManager.isActualTransactionActive())throw new IllegalStateException("RULE_A_TRANSACTION_REQUIRED");
        if(r==null||!RULE.equals(r.get("ruleVersion")))throw invalid();
        for(String k:List.of("idempotencyKey","tenantUuid")) {
            Object v=r.get(k);
            if(!(v instanceof String)||!v.toString().matches("[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}"))throw invalid();
        }
    }
    private static String string(Map<String,Object> r,String key,int min,int max) {
        Object v=r.get(key);if(!(v instanceof String)||v.toString().length()<min||v.toString().length()>max||v.toString().chars().anyMatch(c->c<32))throw invalid();return v.toString();
    }
    private static long number(Map<String,Object> r,String k){Object v=r.get(k);if(!(v instanceof Number))throw invalid();try{return new java.math.BigDecimal(v.toString()).longValueExact();}catch(ArithmeticException|NumberFormatException ex){throw invalid();}}
    private List<Map<String,Object>> ledger(Map<String,Object> r,boolean lock) {
        return db.queryForList("SELECT * FROM saas_provisioning_requests WHERE idempotency_key=?"+(lock?" FOR UPDATE":""),r.get("idempotencyKey"));
    }
    private void scope(Map<String,Object> row,Map<String,Object> r) {
        if(!RULE.equals(row.get("rule_version"))||!Objects.equals(row.get("tenant_uuid"),r.get("tenantUuid")))throw invalid();
    }
    @Transactional(rollbackFor=Exception.class)
    public Map<String,Object> prepare(Map<String,Object> r) {
        check(r,true);
        if(number(r,"planId")!=2||number(r,"packageId")!=113||number(r,"seatLimit")!=20)throw invalid();
        String name=string(r,"organizationName",2,30),contact=string(r,"contactName",2,30);
        String approval=string(r,"approvalRef",5,128);
        if(!approval.equals(RULE+":"+r.get("idempotencyKey")))throw invalid();
        long expiry=number(r,"expiresAt");if(expiry<=System.currentTimeMillis())throw invalid();
        // A stable plan row is the creation mutex, including the absent-ledger case.
        List<Map<String,Object>> plans=db.queryForList("SELECT max_users,max_patients,motion_quota,storage_quota FROM saas_plans WHERE id=2 AND status=1 FOR UPDATE");
        if(plans.size()!=1)throw invalid();Map<String,Object> plan=plans.get(0);
        if(number(plan,"max_users")!=20||number(plan,"max_patients")!=400||number(plan,"motion_quota")!=2000||number(plan,"storage_quota")!=5368709120L)throw invalid();
        List<Map<String,Object>> prior=ledger(r,true);
        if(!prior.isEmpty()) {
            Map<String,Object> row=prior.get(0);scope(row,r);
            if(!name.equals(row.get("organization_name"))||!contact.equals(row.get("contact_name"))||number(row,"plan_id")!=2||number(row,"package_id")!=113)throw invalid();
            return receipt(row);
        }
        if(!db.queryForList("SELECT id FROM saas_provisioning_requests WHERE tenant_uuid=?",r.get("tenantUuid")).isEmpty() ||
            !db.queryForList("SELECT id FROM system_tenant WHERE tenant_uuid=? OR (name=? AND deleted=0)",r.get("tenantUuid"),name).isEmpty())throw invalid();
        List<Map<String,Object>> base=db.queryForList("SELECT menu_ids FROM system_tenant_package WHERE id=113 AND status=0 AND deleted=0 FOR UPDATE");
        if(base.size()!=1)throw invalid();
        Set<Long> menus=new LinkedHashSet<>(JsonUtils.parseArray(String.valueOf(base.get(0).get("menu_ids")),Long.class));
        List<MenuDO> actual=db.query("SELECT id,name,permission,parent_id,status FROM system_menu WHERE deleted=0",(rs,i)->new MenuDO().setId(rs.getLong("id")).setName(rs.getString("name")).setPermission(rs.getString("permission")).setParentId(rs.getLong("parent_id")).setStatus(rs.getInt("status")));
        Map<Long,MenuDO> byId=new HashMap<>();for(MenuDO m:actual){if(byId.put(m.getId(),m)!=null)throw invalid();}
        MenuDO root=byId.get(9000L);
        if(root==null||!"康复管理".equals(root.getName())||root.getParentId()!=0||root.getStatus()!=0)throw invalid();
        for(int i=0;i<NAMES.length;i++) {
            MenuDO m=byId.get(98900L+i);
            if(m==null||!NAMES[i].equals(m.getName())||!PERMS[i].equals(m.getPermission())||m.getStatus()!=0||m.getParentId()!=(i==0?9000L:98900L))throw invalid();
            long matches=actual.stream().filter(x->m.getPermission().equals(x.getPermission())&&x.getStatus()==0).count();if(matches!=1)throw invalid();
            menus.add(m.getId());
        }
        MenuDO motionRoot=byId.get(9700L);
        if(motionRoot==null||!"动作评估".equals(motionRoot.getName())||!"rehab:motion:query".equals(motionRoot.getPermission())||motionRoot.getStatus()!=0||motionRoot.getParentId()!=9000L)throw invalid();
        long[] motionIds={99718L,9719L,9716L};
        String[] motionNames={"进入运动学工作区","接收运动学结果","动作报告导出"};
        String[] motionPerms={"rehab:motion:workspace","rehab:motion:sync","rehab:motion:export"};
        for(int i=0;i<motionIds.length;i++){
            MenuDO m=byId.get(motionIds[i]);
            if(m==null||!motionNames[i].equals(m.getName())||!motionPerms[i].equals(m.getPermission())||m.getStatus()!=0||m.getParentId()!=9700L)throw invalid();
            if(actual.stream().filter(x->m.getPermission().equals(x.getPermission())&&x.getStatus()==0).count()!=1)throw invalid();
            menus.add(m.getId());
        }
        menus.add(9700L);menus.add(9000L);
        // Reject malformed base trees instead of silently introducing orphan access.
        for(Long id:new ArrayList<>(menus))path(id,byId,menus,new HashSet<>());
        String json=JsonUtils.toJsonString(menus);if(json.length()>4096)throw invalid();
        long packageId=insert("INSERT INTO system_tenant_package(name,status,remark,menu_ids) VALUES(?,0,?,?)",
            "A-"+r.get("idempotencyKey").toString().substring(0,20),approval,json);
        Timestamp expires=new Timestamp(expiry);
        long tenant=insert("INSERT INTO system_tenant(name,contact_name,contact_mobile,status,package_id,expire_time,account_count,tenant_uuid,registration_status,registration_source,websites) VALUES(?,?,?,0,?,?,20,?,'pending','owner-control-plane','[]')",
            name,contact,r.get("contactMobile"),packageId,expires,r.get("tenantUuid"));
        Map<String,Long> roles=new HashMap<>();
        for(TenantRolePermissionTemplate.Definition def:TenantRolePermissionTemplate.definitions()) {
            long role=insert("INSERT INTO system_role(name,code,sort,data_scope,data_scope_dept_ids,status,type,tenant_id) VALUES(?,?,?,?,'[]',0,1,?)",
                def.getName(),def.getCode(),def.getSort(),def.getDataScope(),tenant);
            roles.put(def.getCode(),role);
            Set<Long> grants=TenantRolePermissionTemplate.resolveRuleAMenuIds(def.getCode(),menus,actual);
            for(Long id:grants)db.update("INSERT INTO system_role_menu(role_id,menu_id,tenant_id) VALUES(?,?,?)",role,id,tenant);
        }
        String unknown=UUID.randomUUID().toString()+UUID.randomUUID();
        long admin=insert("INSERT INTO system_users(username,password,nickname,status,tenant_id) VALUES(?,?,?,1,?)",
            "pending"+UUID.randomUUID().toString().replace("-","").substring(0,20),passwords.encode(unknown),contact,tenant);
        db.update("INSERT INTO system_user_role(user_id,role_id,tenant_id) VALUES(?,?,?)",admin,roles.get("tenant_admin"),tenant);
        db.update("UPDATE system_tenant SET contact_user_id=? WHERE id=?",admin,tenant);
        db.update("INSERT INTO tenant_subscriptions(tenant_id,plan_id,status,start_time,expire_time) VALUES(?,2,'active',CURRENT_TIMESTAMP,?)",tenant,expires);
        db.update("INSERT INTO tenant_usage(tenant_id,user_count) VALUES(?,1)",tenant);
        db.update("INSERT INTO rehab_owner_permission_ceiling(tenant_id,tenant_uuid,package_id,plan_id,menu_ids,approval_ref,approved_at,active) VALUES(?,?,?,2,?,?,CURRENT_TIMESTAMP,1)",tenant,r.get("tenantUuid"),packageId,json,approval);
        db.update("INSERT INTO saas_provisioning_requests(idempotency_key,tenant_uuid,organization_name,contact_name,contact_mobile,tenant_id,plan_id,package_id,rule_version,effective_package_id,admin_user_id,status) VALUES(?,?,?,?,?,?,2,113,?,?,?,'PREPARED')",
            r.get("idempotencyKey"),r.get("tenantUuid"),name,contact,r.get("contactMobile"),tenant,RULE,packageId,admin);
        return receipt(ledger(r,true).get(0));
    }
    @Transactional
    public Map<String,Object> readback(Map<String,Object> r) {
        check(r,true);List<Map<String,Object>> rows=ledger(r,true);
        if(rows.isEmpty()) {
            if(!db.queryForList("SELECT id FROM saas_provisioning_requests WHERE tenant_uuid=?",r.get("tenantUuid")).isEmpty())throw invalid();
            return Map.of("status","NOT_FOUND","tenant_uuid",r.get("tenantUuid"));
        }
        scope(rows.get(0),r);return receipt(rows.get(0));
    }
    @Transactional(rollbackFor=Exception.class)
    public Map<String,Object> credentialHash(Map<String,Object> r) {
        check(r,true);
        String password=string(r,"adminPassword",12,16);
        return Map.of("password_hash",passwords.encode(password),"tenant_uuid",r.get("tenantUuid"));
    }
    @Transactional(rollbackFor=Exception.class)
    public Map<String,Object> activate(Map<String,Object> r) {
        check(r,true);List<Map<String,Object>> rows=ledger(r,true);if(rows.size()!=1)throw invalid();
        Map<String,Object> row=rows.get(0);scope(row,r);receipt(row);
        String username=string(r,"adminUsername",4,30);
        boolean prebound=r.containsKey("adminPasswordHash");
        if(prebound && r.containsKey("adminPassword"))throw invalid();
        String password=prebound?string(r,"adminPasswordHash",60,60):string(r,"adminPassword",12,16);
        if(prebound&&!password.matches("\\$2[aby]\\$[0-9]{2}\\$[./A-Za-z0-9]{53}"))throw invalid();
        if(!username.matches("[a-zA-Z0-9]{4,30}"))throw invalid();
        long tenant=number(row,"tenant_id"),admin=number(row,"admin_user_id");
        Map<String,Object> user=db.queryForMap("SELECT username,password FROM system_users WHERE id=? AND tenant_id=? AND deleted=0 FOR UPDATE",admin,tenant);
        if("ACTIVE".equals(row.get("status"))) {
            if(!username.equals(user.get("username"))||!(prebound?password.equals(user.get("password")):passwords.matches(password,String.valueOf(user.get("password")))))throw invalid();
            return receipt(row);
        }
        if(!"PREPARED".equals(row.get("status"))||!db.queryForList("SELECT id FROM system_users WHERE tenant_id=? AND username=? AND id<>? AND deleted=0",tenant,username,admin).isEmpty())throw invalid();
        if(db.update("UPDATE system_users SET username=?,password=?,status=0 WHERE id=? AND tenant_id=? AND status=1 AND deleted=0",username,prebound?password:passwords.encode(password),admin,tenant)!=1)throw invalid();
        if(db.update("UPDATE system_tenant SET registration_status='active' WHERE id=? AND tenant_uuid=? AND registration_status='pending'",tenant,r.get("tenantUuid"))!=1)throw invalid();
        db.update("UPDATE saas_provisioning_requests SET status='ACTIVE' WHERE id=? AND status='PREPARED'",row.get("id"));
        return receipt(ledger(r,true).get(0));
    }
    private Map<String,Object> receipt(Map<String,Object> row) {
        long tenant=number(row,"tenant_id"),pkg=number(row,"effective_package_id"),admin=number(row,"admin_user_id");
        boolean active="ACTIVE".equals(row.get("status"));
        if(!active&&!"PREPARED".equals(row.get("status")))throw invalid();
        List<Map<String,Object>> valid=db.queryForList("SELECT t.id FROM system_tenant t JOIN system_users u ON u.id=t.contact_user_id AND u.tenant_id=t.id " +
            "JOIN system_tenant_package p ON p.id=t.package_id AND p.status=0 AND p.deleted=0 " +
            "JOIN tenant_subscriptions s ON s.tenant_id=t.id AND s.plan_id=2 AND s.status='active' " +
            "JOIN saas_plans pl ON pl.id=s.plan_id AND pl.status=1 AND pl.max_users=20 AND pl.max_patients=400 AND pl.motion_quota=2000 AND pl.storage_quota=5368709120 " +
            "JOIN rehab_owner_permission_ceiling c ON c.tenant_id=t.id AND c.tenant_uuid=t.tenant_uuid AND c.package_id=p.id AND c.plan_id=2 AND c.active=1 " +
            "WHERE t.id=? AND t.tenant_uuid=? AND t.package_id=? AND t.status=0 AND t.deleted=0 AND t.registration_source='owner-control-plane' " +
            "AND t.registration_status=? AND t.account_count=20 AND t.expire_time>CURRENT_TIMESTAMP AND s.start_time<=CURRENT_TIMESTAMP AND s.expire_time>CURRENT_TIMESTAMP " +
            "AND u.id=? AND u.status=? AND u.deleted=0 AND EXISTS(SELECT 1 FROM system_user_role ur JOIN system_role r ON r.id=ur.role_id AND r.tenant_id=ur.tenant_id " +
            "WHERE ur.user_id=u.id AND ur.tenant_id=t.id AND ur.deleted=0 AND r.deleted=0 AND r.status=0 AND r.code='tenant_admin')",
            tenant,row.get("tenant_uuid"),pkg,active?"active":"pending",admin,active?0:1);
        if(valid.size()!=1)throw invalid();
        return Map.of("status",active?"ACTIVE":"PREPARED","tenant_uuid",row.get("tenant_uuid"),"tenant_id",tenant,"package_id",pkg,"plan_id",2,
            "admin_bound",true,"admin_enabled",active,"service_states",Map.of("core","PENDING_VERIFICATION","motion","PENDING_VERIFICATION","hep","PENDING_VERIFICATION"));
    }
    private static void path(Long id,Map<Long,MenuDO> byId,Set<Long> ids,Set<Long> seen) {
        MenuDO m=byId.get(id);if(m==null||m.getStatus()!=0||!seen.add(id))throw invalid();
        Long p=m.getParentId();if(p!=null&&p!=0){if(!ids.contains(p))throw invalid();path(p,byId,ids,seen);}
    }
    private static void addPath(Long id,Map<Long,MenuDO> byId,Set<Long> grants) {MenuDO m=byId.get(id);if(m.getParentId()!=null&&m.getParentId()!=0)addPath(m.getParentId(),byId,grants);grants.add(id);}
    private long insert(String sql,Object... args) {
        GeneratedKeyHolder key=new GeneratedKeyHolder();
        db.update(c->{PreparedStatement p=c.prepareStatement(sql,Statement.RETURN_GENERATED_KEYS);for(int i=0;i<args.length;i++)p.setObject(i+1,args[i]);return p;},key);
        return Objects.requireNonNull(key.getKey()).longValue();
    }
}
