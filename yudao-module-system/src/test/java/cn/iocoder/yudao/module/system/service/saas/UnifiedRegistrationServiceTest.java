package cn.iocoder.yudao.module.system.service.saas;

import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.security.crypto.bcrypt.BCryptPasswordEncoder;
import org.springframework.transaction.support.TransactionTemplate;
import java.util.*;
import static org.junit.jupiter.api.Assertions.*;

/** All data generated here; H2 never connects to Core, Owner or patient stores. */
class UnifiedRegistrationServiceTest {
    private Object service;
    private JdbcTemplate db;
    private TransactionTemplate tx;
    private final String key=UUID.randomUUID().toString(), uuid=UUID.randomUUID().toString();
    private void setup() throws Exception {
        Class<?> type=null;
        try {type=Class.forName("cn.iocoder.yudao.module.system.service.saas.UnifiedRegistrationService");} catch(ClassNotFoundException absent) { }
        assertNotNull(type,"Rule A must have an independently gated transactional service");
        DriverManagerDataSource ds=new DriverManagerDataSource("jdbc:h2:mem:rulea_"+UUID.randomUUID()+";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1","sa","");
        db=new JdbcTemplate(ds);tx=new TransactionTemplate(new DataSourceTransactionManager(ds));
        db.execute("CREATE TABLE system_menu(id BIGINT PRIMARY KEY,name VARCHAR(80),permission VARCHAR(100),parent_id BIGINT,status INT DEFAULT 0,deleted INT DEFAULT 0)");
        db.execute("CREATE TABLE system_tenant_package(id BIGINT AUTO_INCREMENT PRIMARY KEY,name VARCHAR(30),menu_ids VARCHAR(4096),status INT DEFAULT 0,remark VARCHAR(256),deleted INT DEFAULT 0)");
        db.execute("CREATE TABLE saas_plans(id BIGINT PRIMARY KEY,max_users INT,max_patients INT,motion_quota BIGINT,storage_quota BIGINT,status INT)");
        db.execute("CREATE TABLE system_tenant(id BIGINT AUTO_INCREMENT PRIMARY KEY,name VARCHAR(30),tenant_uuid VARCHAR(36) UNIQUE,contact_name VARCHAR(30),contact_mobile VARCHAR(500),contact_user_id BIGINT,status INT,package_id BIGINT,expire_time TIMESTAMP,account_count INT,registration_source VARCHAR(32),registration_status VARCHAR(20),websites VARCHAR(100),deleted INT DEFAULT 0)");
        db.execute("CREATE TABLE system_users(id BIGINT AUTO_INCREMENT PRIMARY KEY,username VARCHAR(30),password VARCHAR(100),nickname VARCHAR(30),tenant_id BIGINT,status INT,deleted INT DEFAULT 0)");
        db.execute("CREATE TABLE system_role(id BIGINT AUTO_INCREMENT PRIMARY KEY,name VARCHAR(30),code VARCHAR(100),sort INT,data_scope INT,data_scope_dept_ids VARCHAR(500),status INT,type INT,tenant_id BIGINT,deleted INT DEFAULT 0)");
        db.execute("CREATE TABLE system_role_menu(id BIGINT AUTO_INCREMENT PRIMARY KEY,role_id BIGINT,menu_id BIGINT,tenant_id BIGINT,deleted INT DEFAULT 0)");
        db.execute("CREATE TABLE system_user_role(id BIGINT AUTO_INCREMENT PRIMARY KEY,user_id BIGINT,role_id BIGINT,tenant_id BIGINT,deleted INT DEFAULT 0)");
        db.execute("CREATE TABLE tenant_subscriptions(tenant_id BIGINT PRIMARY KEY,plan_id BIGINT,status VARCHAR(20),start_time TIMESTAMP,expire_time TIMESTAMP)");
        db.execute("CREATE TABLE tenant_usage(tenant_id BIGINT PRIMARY KEY,user_count INT)");
        db.execute("CREATE TABLE rehab_owner_permission_ceiling(tenant_id BIGINT,tenant_uuid VARCHAR(36),package_id BIGINT,plan_id BIGINT,menu_ids VARCHAR(4096),approval_ref VARCHAR(128),approved_at TIMESTAMP,active INT,PRIMARY KEY(tenant_id,tenant_uuid,package_id,plan_id))");
        db.execute("CREATE TABLE saas_provisioning_requests(id BIGINT AUTO_INCREMENT PRIMARY KEY,idempotency_key VARCHAR(36) UNIQUE,tenant_uuid VARCHAR(36) UNIQUE,organization_name VARCHAR(120),contact_name VARCHAR(80),contact_mobile VARCHAR(40),tenant_id BIGINT,plan_id BIGINT,package_id BIGINT,rule_version VARCHAR(20) DEFAULT 'LEGACY',effective_package_id BIGINT,admin_user_id BIGINT,status VARCHAR(20),failure_reason VARCHAR(500),entitlement_revision BIGINT DEFAULT 0)");
        db.execute("INSERT INTO saas_plans VALUES(2,20,400,2000,5368709120,1)");
        db.execute("INSERT INTO system_tenant_package(id,name,menu_ids,status) VALUES(113,'Approved base','[9000,9001,96000]',0)");
        db.execute("INSERT INTO system_menu(id,name,permission,parent_id) VALUES(9000,'康复管理','',0),(9001,'康复工作台','rehab:dashboard:view',9000),(96000,'运动查询','rehab:motion:query',9000)");
        db.execute("INSERT INTO system_menu(id,name,permission,parent_id) VALUES(9700,'动作评估','rehab:motion:query',9000),(99718,'进入运动学工作区','rehab:motion:workspace',9700),(9719,'接收运动学结果','rehab:motion:sync',9700),(9716,'动作报告导出','rehab:motion:export',9700)");
        String[] names={"家庭康复 HEP","HEP动作库查看","HEP动作创建","HEP动作审核","HEP模板查看","HEP模板创建","HEP处方创建","HEP处方签发","HEP反馈审核","HEP机构集成管理","邀请家庭训练"};
        String[] perms={"workspace:view","exercise:view","exercise:create","exercise:review","template:view","template:create","prescription:create","prescription:issue","feedback:review","integration:admin","INVITE"};
        for(int i=0;i<names.length;i++)db.update("INSERT INTO system_menu(id,name,permission,parent_id) VALUES(?,?,?,?)",98900+i,names[i],i==10?"rehab:patient:app-invite":"rehab:hep:"+perms[i],i==0?9000:98900);
        service=type.getConstructor(JdbcTemplate.class,org.springframework.security.crypto.password.PasswordEncoder.class,boolean.class).newInstance(db,new BCryptPasswordEncoder(4),true);
    }
    private Map<String,Object> request() {Map<String,Object> r=new HashMap<>();r.put("idempotencyKey",key);r.put("tenantUuid",uuid);r.put("ruleVersion","RULE_A_V1");r.put("organizationName","合成机构");r.put("contactName","合成联系人");r.put("planId",2);r.put("packageId",113);r.put("seatLimit",20);r.put("expiresAt",System.currentTimeMillis()+86400000);r.put("approvalRef","RULE_A_V1:"+key);return r;}
    @SuppressWarnings("unchecked") private Map<String,Object> call(String method,Map<String,Object> r) {
        return tx.execute(status->{try{return (Map<String,Object>)service.getClass().getMethod(method,Map.class).invoke(service,r);}catch(java.lang.reflect.InvocationTargetException ex){throw (RuntimeException)ex.getCause();}catch(Exception ex){throw new RuntimeException(ex);}});
    }
    @Test void prepareIsAtomicScopedAndPendingThenActivationReusesSameTenantAndSeat() throws Exception {
        setup();Map<String,Object> req=request();Map<String,Object> a=call("prepare",req);
        assertEquals("PREPARED",a.get("status"));assertEquals(false,a.get("admin_enabled"));
        assertEquals(1,db.queryForObject("SELECT COUNT(*) FROM system_users WHERE status=1",Integer.class));
        assertEquals("[9000,9001,96000]",db.queryForObject("SELECT menu_ids FROM system_tenant_package WHERE id=113",String.class));
        assertEquals(1,db.queryForObject("SELECT COUNT(*) FROM rehab_owner_permission_ceiling WHERE active=1 AND plan_id=2 AND package_id<>113",Integer.class));
        assertEquals(0,db.queryForObject("SELECT COUNT(*) FROM system_user_role ur JOIN system_role_menu rm ON rm.role_id=ur.role_id JOIN system_menu m ON m.id=rm.menu_id WHERE m.permission IN ('rehab:hep:prescription:issue','rehab:hep:exercise:review','rehab:hep:feedback:review','rehab:motion:sign')",Integer.class));
        assertEquals(a.get("tenant_id"),call("prepare",req).get("tenant_id"));
        req.put("adminUsername","syntheticadmin");req.put("adminPassword","SynthPass12345");
        Map<String,Object> active=call("activate",req);assertEquals("ACTIVE",active.get("status"));assertEquals(a.get("tenant_id"),active.get("tenant_id"));
        assertEquals(active,call("activate",req));
        assertEquals(1,db.queryForObject("SELECT COUNT(*) FROM system_tenant",Integer.class));
        assertEquals(1,db.queryForObject("SELECT SUM(user_count) FROM tenant_usage",Integer.class));
        req.put("adminPassword","OtherPass12345");assertThrows(IllegalArgumentException.class,()->call("activate",req));
    }
    @Test void invalidMenuNameOrPlanNeverCreatesAnyInstitutionOrPackage() throws Exception {
        setup();db.update("UPDATE system_menu SET name='伪造菜单' WHERE id=98907");
        assertThrows(IllegalArgumentException.class,()->call("prepare",request()));
        assertEquals(0,db.queryForObject("SELECT COUNT(*) FROM system_tenant",Integer.class));
        assertEquals(1,db.queryForObject("SELECT COUNT(*) FROM system_tenant_package",Integer.class));
        assertEquals(0,db.queryForObject("SELECT COUNT(*) FROM saas_provisioning_requests",Integer.class));
    }
    @Test void preboundCredentialIsInstalledOnlyAfterPreparedTenantAndReusesExistingSeat() throws Exception {
        setup();
        Map<String,Object> req=request();
        String synthetic="SyntheticPass123";
        req.put("adminPassword",synthetic);
        Map<String,Object> bound=call("credentialHash",req);
        assertEquals(uuid,bound.get("tenant_uuid"));
        String encoded=(String)bound.get("password_hash");
        assertTrue(new BCryptPasswordEncoder().matches(synthetic,encoded));
        assertEquals(0,db.queryForObject("SELECT COUNT(*) FROM system_users",Integer.class));
        req.remove("adminPassword");
        req.put("adminUsername","syntheticadmin");
        req.put("adminPasswordHash",encoded);
        assertThrows(IllegalArgumentException.class,()->call("activate",req));
        Map<String,Object> prepared=call("prepare",req);
        assertEquals(false,prepared.get("admin_enabled"));
        Map<String,Object> active=call("activate",req);
        assertEquals("ACTIVE",active.get("status"));
        assertEquals(prepared.get("tenant_id"),active.get("tenant_id"));
        assertEquals(active,call("activate",req));
        assertEquals(1,db.queryForObject("SELECT SUM(user_count) FROM tenant_usage",Integer.class));
        assertEquals(1,db.queryForObject("SELECT COUNT(*) FROM system_users WHERE status=0",Integer.class));
        assertEquals(encoded,db.queryForObject("SELECT password FROM system_users",String.class));
        req.put("adminPasswordHash",new BCryptPasswordEncoder(4).encode("DifferentSynthetic1"));
        assertThrows(IllegalArgumentException.class,()->call("activate",req));
    }
    @Test void approvalReplayCannotChangeIdentityOrBindDifferentPlan() throws Exception {
        setup();Map<String,Object> r=request();call("prepare",r);r.put("organizationName","另一个机构");
        assertThrows(IllegalArgumentException.class,()->call("prepare",r));
        Map<String,Object> wrong=request();wrong.put("planId",1);
        assertThrows(IllegalArgumentException.class,()->call("prepare",wrong));
        assertEquals(1,db.queryForObject("SELECT COUNT(*) FROM system_tenant",Integer.class));
    }
    @Test void concurrentApprovalClaimsShareOneTenantPackageAndAdministrator() throws Exception {
        setup();Map<String,Object> req=request();
        java.util.concurrent.ExecutorService pool=java.util.concurrent.Executors.newFixedThreadPool(2);
        java.util.concurrent.CountDownLatch go=new java.util.concurrent.CountDownLatch(1);
        try {
            java.util.concurrent.Callable<Map<String,Object>> task=()->{go.await();return call("prepare",req);};
            java.util.concurrent.Future<Map<String,Object>> a=pool.submit(task);java.util.concurrent.Future<Map<String,Object>> b=pool.submit(task);go.countDown();
            assertEquals(a.get(10,java.util.concurrent.TimeUnit.SECONDS).get("tenant_id"),b.get(10,java.util.concurrent.TimeUnit.SECONDS).get("tenant_id"));
            assertEquals(1,db.queryForObject("SELECT COUNT(*) FROM system_tenant",Integer.class));
            assertEquals(2,db.queryForObject("SELECT COUNT(*) FROM system_tenant_package",Integer.class));
            assertEquals(1,db.queryForObject("SELECT COUNT(*) FROM system_users",Integer.class));
        } finally{pool.shutdownNow();}
    }
    @Test void lateLedgerFailureRollsBackPackageInstitutionAdminSubscriptionAndCeiling() throws Exception {
        setup();db.execute("ALTER TABLE saas_provisioning_requests ADD CONSTRAINT synthetic_late_failure CHECK (organization_name<>'合成机构')");
        assertThrows(org.springframework.dao.DataIntegrityViolationException.class,()->call("prepare",request()));
        for(String table:List.of("system_tenant","system_users","system_role","system_user_role","tenant_subscriptions","tenant_usage","rehab_owner_permission_ceiling"))
            assertEquals(0,db.queryForObject("SELECT COUNT(*) FROM "+table,Integer.class),table);
        assertEquals(1,db.queryForObject("SELECT COUNT(*) FROM system_tenant_package",Integer.class));
    }
    @Test void missingParentOrWrongQuotaFailsClosedAndNewInstitutionsHaveSeparatePackages() throws Exception {
        setup();db.update("UPDATE saas_plans SET max_users=21 WHERE id=2");
        assertThrows(IllegalArgumentException.class,()->call("prepare",request()));
        db.update("UPDATE saas_plans SET max_users=20 WHERE id=2");
        db.update("UPDATE system_menu SET parent_id=123456 WHERE id=98909");
        assertThrows(IllegalArgumentException.class,()->call("prepare",request()));
        db.update("UPDATE system_menu SET parent_id=98900 WHERE id=98909");
        Map<String,Object> a=call("prepare",request()),second=request();
        second.put("idempotencyKey",UUID.randomUUID().toString());second.put("tenantUuid",UUID.randomUUID().toString());
        second.put("approvalRef","RULE_A_V1:"+second.get("idempotencyKey"));second.put("organizationName","另一合成机构");
        Map<String,Object> b=call("prepare",second);
        assertNotEquals(a.get("tenant_id"),b.get("tenant_id"));assertNotEquals(a.get("package_id"),b.get("package_id"));
        assertEquals(2,db.queryForObject("SELECT COUNT(*) FROM rehab_owner_permission_ceiling",Integer.class));
    }

}
