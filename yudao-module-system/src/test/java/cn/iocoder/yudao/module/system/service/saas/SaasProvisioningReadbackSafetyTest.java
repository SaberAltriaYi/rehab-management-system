package cn.iocoder.yudao.module.system.service.saas;

import cn.iocoder.yudao.module.system.service.tenant.TenantService;
import cn.iocoder.yudao.module.system.controller.admin.saas.SaasProvisioningController;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.web.server.ResponseStatusException;
import java.util.UUID;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

class SaasProvisioningReadbackSafetyTest {
    @Test
    void readbackRequiresExactImmutableScopeAndActualActiveAdminAndPackage() {
        JdbcTemplate db = new JdbcTemplate(new DriverManagerDataSource(
                "jdbc:h2:mem:readback_"+UUID.randomUUID()+";MODE=MySQL;DB_CLOSE_DELAY=-1","sa",""));
        db.execute("CREATE TABLE saas_provisioning_requests(id BIGINT PRIMARY KEY,idempotency_key VARCHAR(36),tenant_uuid VARCHAR(36),plan_id BIGINT,package_id BIGINT,tenant_id BIGINT,status VARCHAR(30))");
        db.execute("CREATE TABLE system_tenant(id BIGINT PRIMARY KEY,tenant_uuid VARCHAR(36),package_id BIGINT,status INT,deleted INT,registration_source VARCHAR(40),registration_status VARCHAR(20),expire_time TIMESTAMP,contact_user_id BIGINT,account_count INT)");
        db.execute("CREATE TABLE system_tenant_package(id BIGINT PRIMARY KEY,status INT,deleted INT)");
        db.execute("CREATE TABLE tenant_subscriptions(tenant_id BIGINT,plan_id BIGINT,status VARCHAR(20),start_time TIMESTAMP,expire_time TIMESTAMP)");
        db.execute("CREATE TABLE saas_plans(id BIGINT PRIMARY KEY,status INT,max_users INT)");
        db.execute("CREATE TABLE system_users(id BIGINT PRIMARY KEY,tenant_id BIGINT,status INT,deleted INT)");
        db.execute("CREATE TABLE system_user_role(user_id BIGINT,tenant_id BIGINT,role_id BIGINT,deleted INT)");
        db.execute("CREATE TABLE system_role(id BIGINT PRIMARY KEY,tenant_id BIGINT,status INT,deleted INT,code VARCHAR(40))");
        SaasProvisioningReadbackRequest req = new SaasProvisioningReadbackRequest();
        req.idempotencyKey=UUID.randomUUID().toString(); req.tenantUuid=UUID.randomUUID().toString();
        req.planId=2;req.packageId=113;req.seatLimit=12;
        TenantService tenants=mock(TenantService.class);
        SaasProvisioningService svc=new SaasProvisioningService(db,tenants);
        assertEquals("NOT_FOUND",svc.readback(req).get("status"));
        db.update("INSERT INTO saas_provisioning_requests VALUES(1,?,?,2,113,41,'ACTIVE')",req.idempotencyKey,req.tenantUuid);
        assertEquals("RECONCILIATION_REQUIRED",svc.readback(req).get("status"));
        db.update("INSERT INTO system_tenant VALUES(41,?,113,0,0,'owner-control-plane','active',DATEADD('DAY',2,CURRENT_TIMESTAMP),51,12)",req.tenantUuid);
        db.update("INSERT INTO system_tenant_package VALUES(113,0,0)");
        db.update("INSERT INTO saas_plans VALUES(2,1,20)");
        db.update("INSERT INTO tenant_subscriptions VALUES(41,2,'active',DATEADD('DAY',-1,CURRENT_TIMESTAMP),DATEADD('DAY',2,CURRENT_TIMESTAMP))");
        db.update("INSERT INTO system_users VALUES(51,41,0,0)");
        db.update("INSERT INTO system_role VALUES(61,41,0,0,'tenant_admin')");
        db.update("INSERT INTO system_user_role VALUES(51,41,61,0)");
        assertEquals("ACTIVE",svc.readback(req).get("status"));
        assertEquals(41L,svc.readback(req).get("tenant_id"));
        assertEquals(true,svc.readback(req).get("admin_bound"));
        assertEquals(12,svc.readback(req).get("seat_limit"));
        req.seatLimit=13;
        assertEquals("RECONCILIATION_REQUIRED",svc.readback(req).get("status"));
        req.seatLimit=12;
        db.update("UPDATE system_users SET status=1 WHERE id=51");
        assertEquals("RECONCILIATION_REQUIRED",svc.readback(req).get("status"));
        db.update("UPDATE system_users SET status=0 WHERE id=51");
        db.update("UPDATE system_user_role SET tenant_id=42 WHERE user_id=51");
        assertEquals("RECONCILIATION_REQUIRED",svc.readback(req).get("status"));
        db.update("UPDATE system_user_role SET tenant_id=41 WHERE user_id=51");
        db.update("UPDATE tenant_subscriptions SET status='cancelled'");
        assertEquals("RECONCILIATION_REQUIRED",svc.readback(req).get("status"));
        req.packageId=114;
        assertThrows(IllegalArgumentException.class,()->svc.readback(req));
        req.packageId=113;
        req.idempotencyKey=UUID.randomUUID().toString();
        assertThrows(IllegalArgumentException.class,()->svc.readback(req));
        assertEquals(1,db.queryForObject("SELECT COUNT(*) FROM saas_provisioning_requests",Integer.class));
        verifyNoInteractions(tenants);
    }

    @Test
    void readbackRejectsMissingAndWrongMachineIdentity() {
        SaasProvisioningService svc=mock(SaasProvisioningService.class);
        SaasProvisioningController controller=new SaasProvisioningController(svc,"synthetic-machine-identity-only-12345");
        assertThrows(ResponseStatusException.class,()->controller.readback(null,new SaasProvisioningReadbackRequest()));
        assertThrows(ResponseStatusException.class,()->controller.readback("wrong",new SaasProvisioningReadbackRequest()));
        verifyNoInteractions(svc);
    }
}
