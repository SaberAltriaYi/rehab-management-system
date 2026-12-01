package cn.iocoder.yudao.module.system.service.saas;
import cn.iocoder.yudao.framework.tenant.core.context.TenantContextHolder;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.*;
import org.springframework.transaction.support.TransactionTemplate;
import java.util.*;
import static org.junit.jupiter.api.Assertions.*;

class SaasStaffWriteGuardTest {
    @Test void lastEffectiveAdministratorCannotBeDisabledDeletedOrDemotedAndBatchCannotRemoveBoth() throws Exception {
        Class<?> cls=null;try{cls=Class.forName("cn.iocoder.yudao.module.system.service.saas.SaasStaffWriteGuard");}catch(ClassNotFoundException absent){}
        assertNotNull(cls,"All staff write entrances need the same serialized administrator guard");
        DriverManagerDataSource ds=new DriverManagerDataSource("jdbc:h2:mem:staff_"+UUID.randomUUID()+";MODE=MySQL;DATABASE_TO_LOWER=TRUE","sa","");
        JdbcTemplate db=new JdbcTemplate(ds);
        // Keep a connection alive for this synthetic database's entire lifetime.
        try(java.sql.Connection ignored=ds.getConnection()) {
            db.execute("CREATE TABLE tenant_subscriptions(tenant_id BIGINT PRIMARY KEY)");db.execute("INSERT INTO tenant_subscriptions VALUES(70001)");
            db.execute("CREATE TABLE system_users(id BIGINT PRIMARY KEY,tenant_id BIGINT,status INT,deleted INT)");
            db.execute("CREATE TABLE system_role(id BIGINT PRIMARY KEY,tenant_id BIGINT,code VARCHAR(80),status INT,deleted INT)");
            db.execute("CREATE TABLE system_user_role(user_id BIGINT,role_id BIGINT,tenant_id BIGINT,deleted INT)");
            db.execute("INSERT INTO system_users VALUES(1,70001,0,0),(2,70001,1,0),(3,70002,0,0)");
            db.execute("INSERT INTO system_role VALUES(10,70001,'tenant_admin',0,0),(20,70002,'tenant_admin',0,0)");
            db.execute("INSERT INTO system_user_role VALUES(1,10,70001,0),(2,10,70001,0),(3,20,70002,0)");
            Object guard=cls.getConstructor(JdbcTemplate.class).newInstance(db);
            TransactionTemplate tx=new TransactionTemplate(new DataSourceTransactionManager(ds));
            TenantContextHolder.setTenantId(70001L);
            try {
                java.lang.reflect.Method protect=cls.getMethod("protectRemoval",Collection.class);
                java.lang.reflect.Method roles=cls.getMethod("protectRoleAssignment",Long.class,Set.class);
                assertThrows(org.springframework.security.access.AccessDeniedException.class,()->tx.execute(s->{invoke(protect,guard,List.of(1L));return null;}));
                assertThrows(org.springframework.security.access.AccessDeniedException.class,()->tx.execute(s->{invoke(roles,guard,1L,Set.of(11L));return null;}));
                db.update("UPDATE system_users SET status=0 WHERE id=2");
                assertDoesNotThrow(()->tx.execute(s->{invoke(protect,guard,List.of(1L));return null;}));
                assertThrows(org.springframework.security.access.AccessDeniedException.class,()->tx.execute(s->{invoke(protect,guard,List.of(1L,2L));return null;}));
                assertDoesNotThrow(()->tx.execute(s->{invoke(roles,guard,1L,Set.of(10L));return null;}));
                assertThrows(org.springframework.security.access.AccessDeniedException.class,()->tx.execute(s->{invoke(protect,guard,List.of(3L));return null;}));
            } finally{TenantContextHolder.clear();}
        }
    }
    private static void invoke(java.lang.reflect.Method m,Object target,Object... args){try{m.invoke(target,args);}catch(java.lang.reflect.InvocationTargetException e){throw (RuntimeException)e.getCause();}catch(Exception e){throw new RuntimeException(e);}}
}
