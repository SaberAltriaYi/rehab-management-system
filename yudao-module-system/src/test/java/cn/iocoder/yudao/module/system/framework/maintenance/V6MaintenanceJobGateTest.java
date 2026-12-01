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
import java.util.concurrent.atomic.AtomicInteger;
import static org.junit.jupiter.api.Assertions.*;

class V6MaintenanceJobGateTest {
    @TempDir Path dir;
    private void write(KeyPair keys,String mode,int revision) throws Exception {
        String json="{\"schema\":\"rehab.v6.maintenance/1\",\"window\":\"V6QA_20261123\","+
            "\"revision\":"+revision+",\"mode\":\""+mode+"\",\"expires_epoch\":"+
            (Instant.now().getEpochSecond()+300)+",\"tenant_id\":\"162\",\"subjects\":{"+
            "\"CORE_ADMIN\":[],\"CORE_MEMBER\":[],\"HEP_PATIENT\":[],\"HEP_THERAPIST\":[],"+
            "\"HEP_ADMIN\":[],\"MOTION\":[]},\"events\":[]}";
        byte[] body=json.getBytes(StandardCharsets.UTF_8);
        Signature signer=Signature.getInstance("Ed25519");
        signer.initSign(keys.getPrivate());signer.update(body);
        Files.write(dir.resolve("policy.json"),body);
        Files.writeString(dir.resolve("policy.sig"),
            Base64.getEncoder().encodeToString(signer.sign()));
    }
    @Test void freezeStopsNewJobsAndDrainWaitsForAlreadyAdmittedJob() throws Exception {
        KeyPair keys=KeyPairGenerator.getInstance("Ed25519").generateKeyPair();
        Files.writeString(dir.resolve("issuer.pem"),"-----BEGIN PUBLIC KEY-----\n"+
            Base64.getMimeEncoder(64,new byte[]{'\n'}).encodeToString(keys.getPublic().getEncoded())+
            "\n-----END PUBLIC KEY-----\n");
        V6MaintenancePolicy policy=new V6MaintenancePolicy(dir,dir.resolve("issuer.pem"));
        AtomicInteger active=new AtomicInteger();
        V6MaintenanceJobGate gate=new V6MaintenanceJobGate(policy,active);
        write(keys,"NORMAL",1);
        assertTrue(gate.beginNormal());
        assertEquals(1,gate.active());
        write(keys,"FROZEN",2);
        assertFalse(gate.beginNormal());
        assertEquals(1,gate.active(),"freeze does not report quiescent while a prior job is active");
        gate.end();
        assertEquals(0,gate.active());
        assertFalse(gate.beginNormal(),"no scheduled job may start after freeze");
    }
}
