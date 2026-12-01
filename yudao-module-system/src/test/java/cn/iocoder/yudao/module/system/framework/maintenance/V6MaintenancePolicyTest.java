package cn.iocoder.yudao.module.system.framework.maintenance;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.Signature;
import java.time.Instant;
import java.util.Base64;

import static org.junit.jupiter.api.Assertions.*;

class V6MaintenancePolicyTest {
    @TempDir Path root;

    private static String signedJson(String mode, long expiry, String subject) {
        String allow = mode.equals("TEST") ? "[" + "\"" + subject + "\"" + "]" : "[]";
        return "{\"schema\":\"rehab.v6.maintenance/1\",\"window\":\"V6QA_20261123\",\"revision\":1," +
                "\"mode\":\"" + mode + "\",\"expires_epoch\":" + expiry +
                ",\"tenant_id\":\"162\",\"subjects\":{" +
                "\"CORE_ADMIN\":" + allow + ",\"CORE_MEMBER\":[],\"HEP_PATIENT\":[]," +
                "\"HEP_THERAPIST\":[],\"HEP_ADMIN\":[],\"MOTION\":[]}," +
                "\"events\":[{\"tenant_id\":\"162\",\"patient_id\":\"405\",\"episode_id\":\"7\"," +
                "\"type\":\"HEP_SESSION_COMPLETED\"}]}";
    }

    private V6MaintenancePolicy build(KeyPair pair) throws Exception {
        Files.writeString(root.resolve("trusted.pem"), "-----BEGIN PUBLIC KEY-----\n" +
                Base64.getMimeEncoder(64, new byte[]{'\n'})
                        .encodeToString(pair.getPublic().getEncoded()) + "\n-----END PUBLIC KEY-----\n");
        return new V6MaintenancePolicy(root, root.resolve("trusted.pem"));
    }

    private void sign(KeyPair pair, String json) throws Exception {
        byte[] bytes = json.getBytes(StandardCharsets.UTF_8);
        Signature signer = Signature.getInstance("Ed25519");
        signer.initSign(pair.getPrivate());
        signer.update(bytes);
        Files.write(root.resolve("policy.json"),bytes);
        Files.writeString(root.resolve("policy.sig"),
                Base64.getEncoder().encodeToString(signer.sign()) + "\n");
    }

    @Test void missingOrExpiredOrTamperedMustFreeze() throws Exception {
        KeyPair pair = KeyPairGenerator.getInstance("Ed25519").generateKeyPair();
        V6MaintenancePolicy policy = build(pair);
        assertEquals("FROZEN",policy.current().mode);
        long now = Instant.now().getEpochSecond();
        sign(pair,signedJson("TEST",now + 400,"101"));
        assertEquals("TEST",policy.current().mode);
        assertTrue(policy.current().user("CORE_ADMIN",162,101));
        assertFalse(policy.current().user("CORE_ADMIN",1,101));
        assertFalse(policy.current().user("CORE_ADMIN",162,999));
        assertFalse(policy.current().user("HEP_PATIENT",162,101));
        assertTrue(policy.current().event(162,405,7,"HEP_SESSION_COMPLETED"));
        assertFalse(policy.current().event(1,405,7,"HEP_SESSION_COMPLETED"));
        assertFalse(policy.current().event(162,405,8,"HEP_SESSION_COMPLETED"));
        assertFalse(policy.current().event(162,405,7,"ILLEGAL_EVENT"));
        Files.writeString(root.resolve("policy.json"),
                signedJson("TEST", now+400,"999")); // signature is no longer valid
        assertEquals("FROZEN",policy.current().mode);
        sign(pair,signedJson("TEST",now-1,"101"));
        assertEquals("FROZEN",policy.current().mode);
        sign(pair,signedJson("TEST",now+86400,"101"));
        assertEquals("FROZEN",policy.current().mode);
    }

    @Test void revokeToFrozenThenExplicitSignedNormal() throws Exception {
        KeyPair pair = KeyPairGenerator.getInstance("Ed25519").generateKeyPair();
        V6MaintenancePolicy policy = build(pair);
        long now = Instant.now().getEpochSecond();
        sign(pair,signedJson("TEST", now+300,"101"));
        assertTrue(policy.current().user("CORE_ADMIN",162,101));
        sign(pair,signedJson("FROZEN",now+300,"101"));
        assertFalse(policy.current().user("CORE_ADMIN",162,101));
        assertFalse(policy.current().event(162,405,7,"HEP_SESSION_COMPLETED"));
        sign(pair,signedJson("NORMAL",now+300,"101"));
        assertTrue(policy.current().user("CORE_ADMIN",1,999)); // normal RBAC still applies
    }
}
