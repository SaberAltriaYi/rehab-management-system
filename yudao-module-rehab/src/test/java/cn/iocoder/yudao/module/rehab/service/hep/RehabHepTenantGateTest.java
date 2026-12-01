package cn.iocoder.yudao.module.rehab.service.hep;

import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import cn.iocoder.yudao.framework.common.exception.ServiceException;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

class RehabHepTenantGateTest {
    @Test void enabledOrgHasHepButUnenabledOrgCannotUseHep() {
        JdbcTemplate jdbc=mock(JdbcTemplate.class);
        when(jdbc.queryForObject(anyString(),eq(Integer.class),eq(125L))).thenReturn(1);
        when(jdbc.queryForObject(anyString(),eq(Integer.class),eq(126L))).thenReturn(0);
        RehabHepTenantGate gate=new RehabHepTenantGate(jdbc,"saas");
        assertDoesNotThrow(()->gate.requireTenant(125L));
        assertThrows(ServiceException.class,()->gate.requireTenant(126L));
        assertThrows(ServiceException.class,()->gate.requireTenant(null));
        verify(jdbc,never()).update(anyString(),any(Object[].class));
    }
    @Test void entitlementIsDerivedFromMenuAndActiveSubscriptionNotHardcodedTenantIds() {
        JdbcTemplate jdbc=mock(JdbcTemplate.class);
        RehabHepTenantGate gate=new RehabHepTenantGate(jdbc,"saas");
        assertThrows(ServiceException.class,()->gate.requireTenant(991L));
        org.mockito.ArgumentCaptor<String> query=org.mockito.ArgumentCaptor.forClass(String.class);
        verify(jdbc).queryForObject(query.capture(),eq(Integer.class),eq(991L));
        assertTrue(query.getValue().contains("JSON_CONTAINS"));
        assertTrue(query.getValue().contains("rehab:hep:workspace:view"));
        assertTrue(query.getValue().contains("tenant_subscriptions"));
    }
    @Test void standaloneRequiresExplicitProfileAndExactlyOneTenantWithoutSubscriptions() {
        JdbcTemplate jdbc=mock(JdbcTemplate.class);
        when(jdbc.queryForObject("SELECT COUNT(*) FROM system_tenant WHERE deleted=0",Integer.class)).thenReturn(1);
        when(jdbc.queryForObject("SELECT COUNT(*) FROM tenant_subscriptions",Integer.class)).thenReturn(0);
        assertDoesNotThrow(()->new RehabHepTenantGate(jdbc,"standalone").requireTenant(1L));
        verify(jdbc,times(2)).queryForObject(anyString(),eq(Integer.class));
    }
    @Test void legacyInternalModeDoesNotBypassMultiTenantMenuLimits() {
        JdbcTemplate jdbc=mock(JdbcTemplate.class);
        when(jdbc.queryForObject(anyString(),eq(Integer.class),eq(101L))).thenReturn(1);
        when(jdbc.queryForObject(anyString(),eq(Integer.class),eq(102L))).thenReturn(0);
        RehabHepTenantGate gate=new RehabHepTenantGate(jdbc,"internal");
        assertDoesNotThrow(()->gate.requireTenant(101L));
        assertThrows(ServiceException.class,()->gate.requireTenant(102L));
    }
    @Test void patientEnrollmentIsClosedWhenTheHepBridgeIsDisabled() {
        JdbcTemplate jdbc=mock(JdbcTemplate.class);
        RehabHepTenantGate disabled=new RehabHepTenantGate(jdbc,"internal",false);
        assertThrows(ServiceException.class,()->disabled.requirePatientAccess(1L));
        verifyNoInteractions(jdbc);
        when(jdbc.queryForObject("SELECT COUNT(*) FROM system_tenant WHERE deleted=0",Integer.class)).thenReturn(1);
        when(jdbc.queryForObject("SELECT COUNT(*) FROM tenant_subscriptions",Integer.class)).thenReturn(0);
        RehabHepTenantGate enabled=new RehabHepTenantGate(jdbc,"standalone",true);
        assertDoesNotThrow(()->enabled.requirePatientAccess(1L));
    }
}
