package cn.iocoder.yudao.module.member.service.auth;

import cn.iocoder.yudao.framework.tenant.core.context.TenantContextHolder;
import cn.iocoder.yudao.module.member.dal.dataobject.user.MemberUserDO;
import cn.iocoder.yudao.module.member.service.user.MemberUserService;
import cn.iocoder.yudao.module.system.framework.maintenance.V6MaintenancePolicy;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.test.util.ReflectionTestUtils;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.Signature;
import java.time.Instant;
import java.util.Base64;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

/** SMS issuance and redemption accept only a verified PRE-EXISTING member. */
class V6MemberSmsMaintenanceGateTest {
    @TempDir Path dir;
    @AfterEach void clearTenant() {TenantContextHolder.clear();}

    @Test void signedTestOnlyExistingMemberMayReachRealOtpService() throws Exception {
        KeyPair keys=KeyPairGenerator.getInstance("Ed25519").generateKeyPair();
        Files.writeString(dir.resolve("issuer.pem"),"-----BEGIN PUBLIC KEY-----\n"+
            Base64.getMimeEncoder(64,new byte[]{'\n'})
                .encodeToString(keys.getPublic().getEncoded())+
            "\n-----END PUBLIC KEY-----\n");
        V6MaintenancePolicy policy=new V6MaintenancePolicy(dir,dir.resolve("issuer.pem"));
        String data="{\"schema\":\"rehab.v6.maintenance/1\",\"window\":\"V6QA_20261123\","+
            "\"revision\":1,\"mode\":\"TEST\",\"expires_epoch\":"+
            (Instant.now().getEpochSecond()+300)+",\"tenant_id\":\"162\",\"subjects\":{"+
            "\"CORE_ADMIN\":[],\"CORE_MEMBER\":[\"205\"],\"HEP_PATIENT\":[],"+
            "\"HEP_THERAPIST\":[],\"HEP_ADMIN\":[],\"MOTION\":[]},\"events\":[]}";
        byte[] signed=data.getBytes(StandardCharsets.UTF_8);
        Signature signature=Signature.getInstance("Ed25519");
        signature.initSign(keys.getPrivate());signature.update(signed);
        Files.write(dir.resolve("policy.json"),signed);
        Files.writeString(dir.resolve("policy.sig"),
            Base64.getEncoder().encodeToString(signature.sign()));

        MemberAuthServiceImpl service=new MemberAuthServiceImpl();
        MemberUserService members=mock(MemberUserService.class);
        ReflectionTestUtils.setField(service,"v6MaintenancePolicy",policy);
        ReflectionTestUtils.setField(service,"userService",members);
        String syntheticMobile="17800000123";
        TenantContextHolder.setTenantId(162L);
        MemberUserDO good=new MemberUserDO();
        good.setId(205L);
        good.setMobile(syntheticMobile);
        good.setTenantId(162L);
        good.setStatus(0);
        when(members.getUserByMobile(syntheticMobile)).thenReturn(good);
        assertDoesNotThrow(() ->ReflectionTestUtils.invokeMethod(
            service,"requireV6ApprovedMemberSms",syntheticMobile));
        verify(members).getUserByMobile(syntheticMobile);

        // Attempt to generate OTP for another account is not permitted.
        MemberUserDO unlisted=new MemberUserDO();
        unlisted.setId(206L);
        unlisted.setTenantId(162L);
        unlisted.setStatus(0);
        when(members.getUserByMobile(syntheticMobile)).thenReturn(unlisted);
        assertThrows(RuntimeException.class,() ->ReflectionTestUtils.invokeMethod(
            service,"requireV6ApprovedMemberSms",syntheticMobile));
        // A forged tenant header cannot make a real tenant-1 member test.
        when(members.getUserByMobile(syntheticMobile)).thenReturn(good);
        TenantContextHolder.setTenantId(1L);
        assertThrows(RuntimeException.class,() ->ReflectionTestUtils.invokeMethod(
            service,"requireV6ApprovedMemberSms",syntheticMobile));
        // Nonexistent member MUST NOT hit createUserIfAbsent during TEST.
        TenantContextHolder.setTenantId(162L);
        when(members.getUserByMobile(syntheticMobile)).thenReturn(null);
        assertThrows(RuntimeException.class,() ->ReflectionTestUtils.invokeMethod(
            service,"requireV6ApprovedMemberSms",syntheticMobile));
        verify(members,never()).createUserIfAbsent(anyString(),anyString(),anyInt());
    }
}
