package cn.iocoder.yudao.module.system.service.saas;
import cn.iocoder.yudao.framework.security.core.LoginUser;
import cn.iocoder.yudao.framework.tenant.core.context.TenantContextHolder;
import cn.iocoder.yudao.module.system.service.oauth2.OAuth2TokenService;
import cn.iocoder.yudao.module.system.service.permission.PermissionService;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.*;
import org.springframework.transaction.support.TransactionTemplate;
import org.springframework.security.authentication.UsernamePasswordAuthenticationToken;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.security.access.AccessDeniedException;
import java.util.*;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

class SaasStaffManagementServiceTest {
    @Test void sameTenantRoleChangeAndDisablePersistWhileClinicalForeignAndLastAdminWritesAreDenied() {
        DriverManagerDataSource ds=new DriverManagerDataSource("jdbc:h2:mem:staff_management_"+UUID.randomUUID()+";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1","sa","");
        JdbcTemplate db=new JdbcTemplate(ds);TransactionTemplate tx=new TransactionTemplate(new DataSourceTransactionManager(ds));
        db.execute("CREATE TABLE system_users(id BIGINT PRIMARY KEY,username VARCHAR(30),nickname VARCHAR(30),tenant_id BIGINT,status INT,deleted INT DEFAULT 0)");
        db.execute("CREATE TABLE system_role(id BIGINT PRIMARY KEY,tenant_id BIGINT,code VARCHAR(100),status INT,type INT,deleted INT DEFAULT 0)");
        db.execute("CREATE TABLE system_user_role(user_id BIGINT,role_id BIGINT,tenant_id BIGINT,deleted INT DEFAULT 0)");
        db.execute("CREATE TABLE system_menu(id BIGINT PRIMARY KEY,permission VARCHAR(100),status INT,deleted INT DEFAULT 0)");
        db.execute("CREATE TABLE system_role_menu(role_id BIGINT,menu_id BIGINT,tenant_id BIGINT,deleted INT DEFAULT 0)");
        db.execute("CREATE TABLE system_tenant(id BIGINT PRIMARY KEY,registration_source VARCHAR(32),account_count INT,deleted INT,status INT,registration_status VARCHAR(20),expire_time TIMESTAMP)");
        db.execute("CREATE TABLE saas_plans(id BIGINT PRIMARY KEY,status INT,max_users INT,max_patients INT,motion_quota BIGINT,storage_quota BIGINT)");
        db.execute("CREATE TABLE tenant_subscriptions(tenant_id BIGINT PRIMARY KEY,plan_id BIGINT,status VARCHAR(20),start_time TIMESTAMP,expire_time TIMESTAMP)");
        db.execute("CREATE TABLE saas_provisioning_requests(tenant_id BIGINT,rule_version VARCHAR(20),status VARCHAR(20))");
        db.execute("INSERT INTO saas_provisioning_requests VALUES(71001,'RULE_A_V1','ACTIVE')");
        db.execute("CREATE TABLE saas_staff_management_audit(tenant_id BIGINT,actor_user_id BIGINT,target_user_id BIGINT,action VARCHAR(32),role_code VARCHAR(100))");
        db.execute("INSERT INTO system_users(id,username,nickname,tenant_id,status) VALUES(1,'adminone','合成管理',71001,0),(2,'stafftwo','合成员工',71001,0),(3,'foreignthree','外机构',71002,0)");
        db.execute("INSERT INTO system_role(id,tenant_id,code,status,type) VALUES(10,71001,'tenant_admin',0,1),(11,71001,'tenant_rehab_therapist',0,1),(12,71001,'rehab_clinical_reviewer',0,1)");
        db.execute("INSERT INTO system_user_role(user_id,role_id,tenant_id) VALUES(1,10,71001),(2,11,71001)");
        db.execute("INSERT INTO system_tenant VALUES(71001,'owner-control-plane',20,0,0,'active',DATEADD('DAY',1,CURRENT_TIMESTAMP))");
        db.execute("INSERT INTO saas_plans VALUES(2,1,20,400,2000,5368709120)");
        db.execute("INSERT INTO tenant_subscriptions VALUES(71001,2,'active',CURRENT_TIMESTAMP,DATEADD('DAY',1,CURRENT_TIMESTAMP))");
        PermissionService permissions=mock(PermissionService.class);OAuth2TokenService tokens=mock(OAuth2TokenService.class);
        // The established MyBatis role writer is a boundary double; persist its
        // real contract in this isolated DB so assertions measure resulting state.
        doAnswer(inv->{long user=inv.getArgument(0);Set<Long> roles=inv.getArgument(1);db.update("DELETE FROM system_user_role WHERE tenant_id=71001 AND user_id=?",user);for(long role:roles)db.update("INSERT INTO system_user_role(user_id,role_id,tenant_id) VALUES(?,?,71001)",user,role);return null;}).when(permissions).assignUserRole(anyLong(),anySet());
        SaasStaffManagementService service=new SaasStaffManagementService(db,new SaasTenantAdministrator(db),new SaasTenantAccessService(db),new SaasStaffWriteGuard(db),permissions,tokens);
        LoginUser actor=new LoginUser().setId(1L).setUserType(2).setTenantId(71001L);
        TenantContextHolder.setTenantId(71001L);SecurityContextHolder.getContext().setAuthentication(new UsernamePasswordAuthenticationToken(actor,null,List.of()));
        try {
            assertEquals(2,service.list(0).size());
            assertThrows(AccessDeniedException.class,()->tx.execute(s->{service.changeRole(2,"rehab_clinical_reviewer");return null;}));
            assertThrows(AccessDeniedException.class,()->tx.execute(s->{service.disable(3);return null;}));
            db.execute("INSERT INTO system_menu(id,permission,status) VALUES(99,'rehab:motion:sign',0)");db.execute("INSERT INTO system_role_menu(role_id,menu_id,tenant_id) VALUES(10,99,71001)");
            assertThrows(AccessDeniedException.class,()->tx.execute(s->{service.changeRole(2,"tenant_admin");return null;}));
            db.execute("DELETE FROM system_role_menu");
            tx.execute(s->{service.changeRole(2,"tenant_admin");return null;});
            assertEquals(10,db.queryForObject("SELECT role_id FROM system_user_role WHERE user_id=2",Integer.class));
            tx.execute(s->{service.disable(1);return null;});
            assertEquals(1,db.queryForObject("SELECT status FROM system_users WHERE id=1",Integer.class));
            actor.setId(2L);
            assertThrows(AccessDeniedException.class,()->tx.execute(s->{service.disable(2);return null;}));
            assertEquals(0,db.queryForObject("SELECT status FROM system_users WHERE id=2",Integer.class));
            assertEquals(2,db.queryForObject("SELECT COUNT(*) FROM saas_staff_management_audit",Integer.class));
            verify(tokens).removeAccessToken(2L,2);verify(tokens).removeAccessToken(1L,2);
        }finally{SecurityContextHolder.clearContext();TenantContextHolder.clear();}
    }
}
