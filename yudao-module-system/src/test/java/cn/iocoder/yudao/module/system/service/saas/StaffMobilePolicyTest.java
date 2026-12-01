package cn.iocoder.yudao.module.system.service.saas;

import cn.iocoder.yudao.framework.tenant.core.context.TenantContextHolder;
import org.junit.jupiter.api.*;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.mock.web.MockHttpServletResponse;
import org.springframework.security.access.AccessDeniedException;
import java.util.*;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;
import static org.mockito.ArgumentMatchers.*;

class StaffMobilePolicyTest {
    final JdbcTemplate db=mock(JdbcTemplate.class);
    final SaasTenantAdministrator admin=mock(SaasTenantAdministrator.class);
    final SaasTenantAccessService access=mock(SaasTenantAccessService.class);
    final StaffMobileIngress ingress=mock(StaffMobileIngress.class);
    final StaffMobilePolicyService policy=new StaffMobilePolicyService(db,admin,access,ingress);
    final StaffMobileSessionGuard guard=new StaffMobileSessionGuard(ingress,policy);
    @AfterEach void clear(){TenantContextHolder.clear();StaffMobileIngress.clear();}
    void request(String method,String path) { StaffMobileIngress.bind(new MockHttpServletRequest(method,"/admin-api"+path)); }
    void row(long tenant,boolean enabled,boolean therapist,boolean manager,long rev) {
        when(db.query(anyString(),any(RowMapper.class),eq(tenant))).thenReturn(List.of(new StaffMobilePolicyService.Policy(enabled,therapist,manager,rev)));
    }
    void roles(long tenant,long user,String... roles) {
        when(db.queryForList(anyString(),eq(String.class),eq(tenant),eq(user))).thenReturn(List.of(roles));
    }
    @Test void absentRowDefaultsClosedAndTenantIndependent(){
        when(db.query(anyString(),any(RowMapper.class),eq(11L))).thenReturn(List.of());
        row(22,true,true,true,1);roles(22,4,"tenant_admin");
        assertFalse(policy.policy(11).enabled());
        assertThrows(AccessDeniedException.class,()->policy.requireAllowed(11L,4L));
        assertEquals(1,policy.requireAllowed(22L,4L));
    }
    @Test void rolesNarrowAccessAndNonStaffDenied(){
        row(11,true,true,false,4);roles(11,1,"tenant_admin");roles(11,2,"tenant_rehab_therapist");roles(11,3,"rehab_clinical_reviewer");
        assertThrows(AccessDeniedException.class,()->policy.requireAllowed(11L,1L));
        assertEquals(4,policy.requireAllowed(11L,2L));
        assertThrows(AccessDeniedException.class,()->policy.requireAllowed(11L,3L));
    }
    @Test void ordinaryManagerCannotManageEvenWithTenantAdminRole(){
        TenantContextHolder.setTenantId(11L);when(admin.requireCurrent()).thenReturn(2L);
        when(db.queryForObject(anyString(),eq(Integer.class),eq(11L),eq(2L))).thenReturn(0);
        assertFalse(policy.canManage()); assertThrows(AccessDeniedException.class,policy::get);
        assertThrows(AccessDeniedException.class,()->policy.update(true,true,true,0));
        verifyNoInteractions(access);
    }
    @Test void responsibleManagerCanReadLocallyButNotViaMobile(){
        TenantContextHolder.setTenantId(11L);when(admin.requireCurrent()).thenReturn(2L);
        when(db.queryForObject(anyString(),eq(Integer.class),eq(11L),eq(2L))).thenReturn(1);
        when(db.query(anyString(),any(RowMapper.class),eq(11L))).thenReturn(List.of());
        assertTrue(policy.canManage());assertFalse(policy.get().policy().enabled());
        when(ingress.mobile()).thenReturn(true);assertFalse(policy.canManage());
    }
    @Test void policyChangeRevokesReadWriteAndRefreshWithoutRevivingOldSession(){
        when(ingress.mobile()).thenReturn(true);
        row(11,true,true,true,1);roles(11,2,"tenant_rehab_therapist");
        request("POST","/system/auth/login");
        List<String> marks=guard.issue(11L,2L,2,"default",null);
        request("GET","/rehab/patient/get");guard.verify(11L,2L,2,marks,false);
        request("POST","/rehab/assessment/module-data/save");guard.verify(11L,2L,2,marks,false);
        request("POST","/system/auth/refresh-token");guard.verify(11L,2L,2,marks,false);
        row(11,false,true,true,2);
        for(String[] r:new String[][]{{"GET","/rehab/patient/get"},{"POST","/rehab/assessment/module-data/save"},{"POST","/system/auth/refresh-token"}}){
            request(r[0],r[1]);assertThrows(AccessDeniedException.class,()->guard.verify(11L,2L,2,marks,false));
        }
        request("POST","/system/auth/login");assertThrows(AccessDeniedException.class,()->guard.issue(11L,2L,2,"default",null));
        row(11,true,true,true,3);
        assertThrows(AccessDeniedException.class,()->guard.verify(11L,2L,2,marks,false));
        List<String> next=guard.issue(11L,2L,2,"default",null);
        assertNotEquals(marks,next);
        guard.verify(11L,2L,2,next,false);
    }
    @Test void sessionChannelAndPatientAreNotInterchangeable(){
        row(11,true,true,true,1);roles(11,2,"tenant_admin");
        when(ingress.mobile()).thenReturn(true);request("POST","/system/auth/login");
        List<String> marks=guard.issue(11L,2L,2,"default",null);
        assertThrows(AccessDeniedException.class,()->guard.verify(11L,2L,2,null,false));
        assertThrows(AccessDeniedException.class,()->guard.verify(11L,2L,2,marks,true));
        assertThrows(AccessDeniedException.class,()->guard.issue(11L,2L,1,"default",null));
        assertThrows(AccessDeniedException.class,()->guard.issue(11L,2L,2,"default",marks));
        when(ingress.mobile()).thenReturn(false);
        assertThrows(AccessDeniedException.class,()->guard.verify(11L,2L,2,marks,false));
        guard.verify(11L,2L,2,null,false);guard.verify(11L,2L,1,null,false);
        assertNull(guard.issue(11L,2L,2,"default",null));
    }
    @Test void routeRestrictionsExcludeDelegatedSessionsAndInternalEndpoints(){
        assertTrue(StaffMobileSessionGuard.routeAllowed("POST","/admin-api/rehab/assessment/module-data/save"));
        assertTrue(StaffMobileSessionGuard.routeAllowed("POST","/admin-api/system/saas/staff/role"));
        for(String p:List.of("/admin-api/rehab/hep-auth/therapist-token","/admin-api/rehab/motion/workspace/launch","/admin-api/system/saas/staff-mobile","/admin-api/rehab/hep-bridge/internal/events","/app-api/member/auth/login"))
            assertFalse(StaffMobileSessionGuard.routeAllowed("POST",p));
        assertFalse(StaffMobileSessionGuard.routeAllowed("GET","/admin-api/rehab/patient/export"));
        assertFalse(StaffMobileSessionGuard.routeAllowed("GET","/admin-api/rehab/patient/%67et"));
    }
    @Test void defaultIngressRejectsForgedHeaderAndDoesNotGenerateLoopbackQr() throws Exception {
        StaffMobileIngress disabled=new StaffMobileIngress("","","");
        assertNull(disabled.network().entry());
        MockHttpServletRequest req=new MockHttpServletRequest("GET","/admin-api/rehab/patient/get");
        assertFalse(disabled.mobile(req));
        req.addHeader(StaffMobileIngress.HEADER,"synthetic-untrusted");
        MockHttpServletResponse res=new MockHttpServletResponse();
        new StaffMobileIngressFilter(disabled).doFilter(req,res,(a,b)->fail("must not reach business handler"));
        assertEquals(403,res.getStatus());
        assertNull(StaffMobileIngress.currentRequest());
        assertEquals("INVALID_ORIGIN",new StaffMobileIngress("https://127.0.0.1:9444","","").network().state());
        assertFalse(StaffMobileIngress.privateHost("localhost"));assertFalse(StaffMobileIngress.privateHost("8.8.8.8"));
        assertTrue(StaffMobileIngress.privateHost("192.168.1.20"));
    }
}
