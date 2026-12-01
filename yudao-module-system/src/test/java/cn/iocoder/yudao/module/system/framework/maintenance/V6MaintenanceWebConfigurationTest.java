package cn.iocoder.yudao.module.system.framework.maintenance;

import cn.iocoder.yudao.framework.security.core.LoginUser;
import cn.iocoder.yudao.framework.tenant.core.context.TenantContextHolder;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.mock.web.MockHttpServletResponse;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.security.authentication.UsernamePasswordAuthenticationToken;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.web.servlet.HandlerInterceptor;
import org.springframework.web.servlet.config.annotation.InterceptorRegistry;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.Signature;
import java.time.Instant;
import java.util.Base64;
import java.util.Collections;
import static org.junit.jupiter.api.Assertions.*;

class V6MaintenanceWebConfigurationTest {
    @TempDir Path dir;
    private static final class TestRegistry extends InterceptorRegistry {
        java.util.List<Object> installed() {return getInterceptors();}
    }
    @AfterEach void clear() {
        SecurityContextHolder.clearContext();
        TenantContextHolder.clear();
    }
    private static String json(String mode) {
        return "{\"schema\":\"rehab.v6.maintenance/1\",\"window\":\"V6QA_20261123\","+
                "\"revision\":3,\"mode\":\""+mode+"\",\"expires_epoch\":"+
                (Instant.now().getEpochSecond()+300)+",\"tenant_id\":\"162\",\"subjects\":{"+
                "\"CORE_ADMIN\":[\"111\"],\"CORE_MEMBER\":[\"205\"],\"HEP_PATIENT\":[],"+
                "\"HEP_THERAPIST\":[],\"HEP_ADMIN\":[],\"MOTION\":[]},"+
                "\"events\":[{\"tenant_id\":\"162\",\"patient_id\":\"405\",\"episode_id\":\"70\","+
                "\"type\":\"HEP_SESSION_COMPLETED\"}]}";
    }
    private void sign(KeyPair key,String mode) throws Exception {
        byte[] bytes=json(mode).getBytes(StandardCharsets.UTF_8);
        Signature signer=Signature.getInstance("Ed25519");
        signer.initSign(key.getPrivate());
        signer.update(bytes);
        Files.write(dir.resolve("policy.json"),bytes);
        Files.writeString(dir.resolve("policy.sig"),
                Base64.getEncoder().encodeToString(signer.sign()));
    }
    private void asAuthenticated(long tenant,long id,int userType) {
        LoginUser user=new LoginUser().setId(id).setUserType(userType).setTenantId(tenant)
                .setVisitTenantId(tenant);
        SecurityContextHolder.getContext().setAuthentication(
                new UsernamePasswordAuthenticationToken(user,null,Collections.emptyList()));
        TenantContextHolder.setTenantId(tenant);
    }
    private boolean post(HandlerInterceptor interceptor,String path,int expected) throws Exception {
        MockHttpServletRequest req=new MockHttpServletRequest("POST",path);
        req.addHeader("tenant-id","162"); // Untrusted spoofing never upgrades another tenant.
        MockHttpServletResponse response=new MockHttpServletResponse();
        boolean passed=interceptor.preHandle(req,response,new Object());
        if(expected==0)assertTrue(passed);
        else {assertFalse(passed);assertEquals(expected,response.getStatus());}
        if(passed)interceptor.afterCompletion(req,response,new Object(),null);
        return passed;
    }
    @Test void fullFreezeAllowListedSubjectsMustMatchVerifiedTenantAndRevocation() throws Exception {
        KeyPair pair=KeyPairGenerator.getInstance("Ed25519").generateKeyPair();
        Files.writeString(dir.resolve("public.pem"),"-----BEGIN PUBLIC KEY-----\n"+
                Base64.getMimeEncoder(64,new byte[]{'\n'}).encodeToString(pair.getPublic().getEncoded())+
                "\n-----END PUBLIC KEY-----\n");
        V6MaintenanceWebConfiguration config=new V6MaintenanceWebConfiguration(
                dir.toString(),dir.resolve("public.pem").toString());
        TestRegistry registry=new TestRegistry();
        config.addInterceptors(registry);
        HandlerInterceptor interceptor= (HandlerInterceptor) registry.installed().get(0);
        asAuthenticated(162,111,2);
        sign(pair,"FROZEN");
        post(interceptor,"/admin-api/rehab/hep/create",503);
        SecurityContextHolder.clearContext();
        TenantContextHolder.clear();
        post(interceptor,"/admin-api/system/saas/internal/permissions/snapshot",0);
        post(interceptor,"/admin-api/system/saas/internal/permissions/history",0);
        post(interceptor,"/admin-api/system/saas/internal/permissions/commit",503);
        post(interceptor,"/admin-api/system/saas/internal/permissions/preview",503);
        post(interceptor,"/admin-api/system/saas/internal/permissions/restore-preview",503);
        post(interceptor,"/admin-api/system/saas/internal/provisioning",503);
        asAuthenticated(162,111,2);
        sign(pair,"TEST");
        post(interceptor,"/admin-api/rehab/hep/create",0);
        asAuthenticated(162,999,2);
        post(interceptor,"/admin-api/rehab/hep/create",503);
        asAuthenticated(1,111,2);
        post(interceptor,"/admin-api/rehab/hep/create",503);
        asAuthenticated(162,205,1);
        post(interceptor,"/app-api/app-patient/auth/bind",0);
        asAuthenticated(162,111,2);
        sign(pair,"FROZEN");
        post(interceptor,"/admin-api/rehab/hep/create",503);
        // Explicit NORMAL is the only policy that can resume ordinary writes.
        sign(pair,"NORMAL");
        asAuthenticated(1,999,2);
        post(interceptor,"/admin-api/rehab/hep/create",0);
    }

    @Test void loopbackStatusExposesOnlyModeAndDrainCounters() throws Exception {
        KeyPair pair=KeyPairGenerator.getInstance("Ed25519").generateKeyPair();
        Files.writeString(dir.resolve("public.pem"),"-----BEGIN PUBLIC KEY-----\n"+
            Base64.getMimeEncoder(64,new byte[]{'\n'}).encodeToString(pair.getPublic().getEncoded())+
            "\n-----END PUBLIC KEY-----\n");
        V6MaintenancePolicy policy=new V6MaintenancePolicy(dir,dir.resolve("public.pem"));
        sign(pair,"FROZEN");
        java.util.concurrent.atomic.AtomicInteger writes=new java.util.concurrent.atomic.AtomicInteger(2);
        java.util.concurrent.atomic.AtomicInteger jobs=new java.util.concurrent.atomic.AtomicInteger(1);
        V6MaintenanceStatusController controller=new V6MaintenanceStatusController(
            policy,writes,new V6MaintenanceJobGate(policy,jobs));
        MockHttpServletRequest local=new MockHttpServletRequest();
        local.setRemoteAddr("127.0.0.1");
        java.util.Map<String,Object> status=controller.status(local);
        assertEquals("FROZEN",status.get("mode"));
        assertEquals(2,status.get("active_mutations"));
        assertEquals(1,status.get("active_jobs"));
        MockHttpServletRequest remote=new MockHttpServletRequest();
        remote.setRemoteAddr("10.0.0.5");
        assertThrows(org.springframework.web.server.ResponseStatusException.class,
            ()->controller.status(remote));
    }

    @Test void reportExportGetIsCountedAsMutationButPreviewRemainsReadOnly() throws Exception {
        KeyPair pair=KeyPairGenerator.getInstance("Ed25519").generateKeyPair();
        Files.writeString(dir.resolve("public.pem"),"-----BEGIN PUBLIC KEY-----\n"+
            Base64.getMimeEncoder(64,new byte[]{'\n'}).encodeToString(pair.getPublic().getEncoded())+
            "\n-----END PUBLIC KEY-----\n");
        V6MaintenanceWebConfiguration config=new V6MaintenanceWebConfiguration(
            dir.toString(),dir.resolve("public.pem").toString());
        TestRegistry registry=new TestRegistry();
        config.addInterceptors(registry);
        HandlerInterceptor interceptor=(HandlerInterceptor)registry.installed().get(0);
        asAuthenticated(162,111,2);
        sign(pair,"FROZEN");
        for(String format:java.util.List.of("docx","pdf")){
            MockHttpServletRequest req=new MockHttpServletRequest("GET","/admin-api/rehab/report/export-"+format);
            MockHttpServletResponse res=new MockHttpServletResponse();
            assertFalse(interceptor.preHandle(req,res,new Object()));
            assertEquals(503,res.getStatus());
            assertEquals(0,config.v6ActiveMutations().get());
        }
        MockHttpServletRequest preview=new MockHttpServletRequest("GET","/admin-api/rehab/report/preview");
        assertTrue(interceptor.preHandle(preview,new MockHttpServletResponse(),new Object()));
        assertEquals(0,config.v6ActiveMutations().get());
        sign(pair,"NORMAL");
        MockHttpServletRequest export=new MockHttpServletRequest("GET","/admin-api/rehab/report/export-docx");
        assertTrue(interceptor.preHandle(export,new MockHttpServletResponse(),new Object()));
        assertEquals(1,config.v6ActiveMutations().get());
        interceptor.afterCompletion(export,new MockHttpServletResponse(),new Object(),null);
        assertEquals(0,config.v6ActiveMutations().get());
    }
}
