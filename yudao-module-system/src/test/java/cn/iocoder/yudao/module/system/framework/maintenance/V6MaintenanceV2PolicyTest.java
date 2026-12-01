package cn.iocoder.yudao.module.system.framework.maintenance;

import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.nio.file.Files;
import java.nio.file.Path;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.MessageDigest;
import java.security.Signature;
import java.time.Instant;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.*;

class V6MaintenanceV2PolicyTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final String DEPLOYMENT = "R41_LOCAL_TEST";
    private static final String ZERO = "0".repeat(64);
    private static final String[] COMMAND_FIELDS = {"schema","deployment","operationId","revision",
            "previousDigest","action","issuedAt","expiresAt","evidenceDigest"};
    private static final String[] INTENT_FIELDS = {"schema","deployment","operationId","revision",
            "previousDigest","action","evidenceDigest"};
    private static final String[] HEAD_FIELDS = {"schema","deployment","revision","digest",
            "mode","operationId","issuedAt"};

    @TempDir Path temp;
    private KeyPair keys;
    private Path shared;
    private Path commands;
    private Path publicKey;
    private Path state;
    private long now;

    private void setup() throws Exception {
        keys=KeyPairGenerator.getInstance("Ed25519").generateKeyPair();
        shared=temp.resolve("shared");commands=shared.resolve("commands.v2");
        Files.createDirectories(commands);
        Files.createDirectories(temp.resolve("shared-authority"));
        Path stateDir=temp.resolve("service-state");Files.createDirectories(stateDir);
        state=stateDir.resolve("checkpoint.json");
        publicKey=temp.resolve("maintenance-public.pem");
        String pem="-----BEGIN PUBLIC KEY-----\n"+
                Base64.getMimeEncoder(64,new byte[]{'\n'}).encodeToString(keys.getPublic().getEncoded())+
                "\n-----END PUBLIC KEY-----\n";
        Files.writeString(publicKey,pem);
        now=Instant.now().getEpochSecond();
    }

    private static byte[] canonical(String[] fields,Map<String,Object> value) throws Exception {
        Map<String,Object> ordered=new LinkedHashMap<>();
        for(String field:fields)ordered.put(field,value.get(field));
        return JSON.writeValueAsBytes(ordered);
    }

    private Map<String,Object> publish(String operationId,long revision,String previousDigest,
                                      String action,String evidenceDigest,String mode,long expiresDelta)
            throws Exception {
        Map<String,Object> command=new LinkedHashMap<>();
        command.put("schema","rehab.maintenance/2");command.put("deployment",DEPLOYMENT);
        command.put("operationId",operationId);command.put("revision",revision);
        command.put("previousDigest",previousDigest);command.put("action",action);
        command.put("issuedAt",now);command.put("expiresAt",now+expiresDelta);
        command.put("evidenceDigest",evidenceDigest);
        Signature signer=Signature.getInstance("Ed25519");signer.initSign(keys.getPrivate());
        signer.update(canonical(COMMAND_FIELDS,command));
        String commandSignature=Base64.getUrlEncoder().withoutPadding().encodeToString(signer.sign());
        Map<String,Object> envelope=new LinkedHashMap<>(command);envelope.put("signature",commandSignature);
        Files.write(commands.resolve(String.format("%010d.json",revision)),JSON.writeValueAsBytes(envelope));
        String digest=hex(MessageDigest.getInstance("SHA-256").digest(canonical(INTENT_FIELDS,command)));

        Map<String,Object> head=new LinkedHashMap<>();
        head.put("schema","rehab.maintenance-head/2");head.put("deployment",DEPLOYMENT);
        head.put("revision",revision);head.put("digest",digest);head.put("mode",mode);
        head.put("operationId",operationId);head.put("issuedAt",now);
        signer=Signature.getInstance("Ed25519");signer.initSign(keys.getPrivate());
        signer.update(canonical(HEAD_FIELDS,head));
        Map<String,Object> signedHead=new LinkedHashMap<>(head);
        signedHead.put("signature",Base64.getUrlEncoder().withoutPadding().encodeToString(signer.sign()));
        Files.write(shared.resolve("head.v2.json"),JSON.writeValueAsBytes(signedHead));
        Files.write(temp.resolve("shared-authority/head.v2.json"),JSON.writeValueAsBytes(signedHead));
        Map<String,Object> result=new LinkedHashMap<>(command);result.put("digest",digest);
        return result;
    }

    private Map<String,Object> transition(Map<String,Object> previous,String action,String mode,
                                         String operationId,String evidence) throws Exception {
        return publish(operationId,((Number)previous.get("revision")).longValue()+1,
                (String)previous.get("digest"),action,evidence,mode,90);
    }

    private V6MaintenancePolicy policy(Path stateFile) throws Exception {
        Files.createDirectories(stateFile.getParent());
        return new V6MaintenancePolicy(shared,publicKey,stateFile,DEPLOYMENT);
    }

    private Map<String,Object> initialize(long expiresDelta) throws Exception {
        return publish("QA_INIT_0001",1,ZERO,"INITIALIZE_RECOVERY",ZERO,"RECOVERY",expiresDelta);
    }

    private Map<String,Object> toNormal(V6MaintenancePolicy policy) throws Exception {
        Map<String,Object> c=initialize(90);
        assertEquals("RECOVERY",policy.current().mode);
        c=transition(c,"PREPARE_NORMAL","READY","QA_INIT_0001","a".repeat(64));
        assertEquals("READY",policy.current().mode);
        c=transition(c,"COMMIT_NORMAL","READY","QA_INIT_0001","b".repeat(64));
        assertEquals("READY",policy.current().mode);
        publish("QA_INIT_0001",3,(String)c.get("previousDigest"),"COMMIT_NORMAL",
                (String)c.get("evidenceDigest"),"NORMAL",90);
        assertEquals("NORMAL",policy.current().mode);
        return c;
    }

    @Test
    void missingV2FilesFailClosedAndV2NeverFallsBackToV1() throws Exception {
        setup();
        V6MaintenancePolicy policy=policy(state);
        assertEquals("FROZEN",policy.current().mode);
        assertFalse(policy.current().trusted);
        assertTrue(policy.current().user("CORE_ADMIN",1,1)==false);
        Map<String,Object> c=initialize(90);
        assertEquals("RECOVERY",policy.current().mode);
        assertTrue(policy.current().trusted);
        assertEquals("rehab.maintenance/2",policy.current().schema);
        assertEquals(DEPLOYMENT,policy.current().deployment);
        assertEquals(c.get("digest"),policy.current().digest);
    }

    @Test
    void springConfigurationSelectsV2EvenWhenTheV1SwitchIsOff() throws Exception {
        setup();
        initialize(90);
        V6MaintenanceWebConfiguration configuration=new V6MaintenanceWebConfiguration(
                "", "", true, shared.toString(), publicKey.toString(), state.toString(), DEPLOYMENT);
        assertEquals("RECOVERY",configuration.v6MaintenancePolicy().current().mode);
        assertEquals(DEPLOYMENT,configuration.v6MaintenancePolicy().current().deployment);
    }

    @Test
    void commandExpiryBlocksFirstAcceptanceButNotAnAcceptedState() throws Exception {
        setup();
        V6MaintenancePolicy accepted=policy(state);
        initialize(3);
        assertEquals("RECOVERY",accepted.current().mode);
        Thread.sleep(3500);
        assertEquals("RECOVERY",accepted.current().mode);
        Path lateState=temp.resolve("late-service/checkpoint.json");
        assertEquals("FROZEN",policy(lateState).current().mode);
    }

    @Test
    void drainFreezeRecoveryPrepareAndExplicitNormalReleaseAreOrdered() throws Exception {
        setup();
        V6MaintenancePolicy policy=policy(state);
        Map<String,Object> c=toNormal(policy);
        c=transition(c,"ENTER_DRAINING","DRAINING","QA_DRAIN_0001",ZERO);
        assertEquals("DRAINING",policy.current().mode);
        assertFalse(policy.current().user("CORE_ADMIN",1,1));
        c=transition(c,"CONFIRM_FROZEN","FROZEN","QA_DRAIN_0001","c".repeat(64));
        assertEquals("FROZEN",policy.current().mode);
        c=transition(c,"START_RECOVERY","RECOVERY","QA_RECOVER_01","d".repeat(64));
        assertEquals("RECOVERY",policy.current().mode);
        c=transition(c,"PREPARE_NORMAL","READY","QA_RECOVER_01","e".repeat(64));
        assertEquals("READY",policy.current().mode);
        c=transition(c,"COMMIT_NORMAL","READY","QA_RECOVER_01","f".repeat(64));
        assertEquals("READY",policy.current().mode);
        publish("QA_RECOVER_01",((Number)c.get("revision")).longValue(),
                (String)c.get("previousDigest"),"COMMIT_NORMAL",(String)c.get("evidenceDigest"),
                "NORMAL",90);
        assertEquals("NORMAL",policy.current().mode);
        assertTrue(policy.current().user("CORE_ADMIN",1,1));
    }

    @Test
    void offlineServiceReplaysTheSignedCommandLogInOrder() throws Exception {
        setup();
        V6MaintenancePolicy primary=policy(state);
        Map<String,Object> c=initialize(90);
        assertEquals("RECOVERY",primary.current().mode);
        Path laggingState=temp.resolve("lagging/checkpoint.json");
        V6MaintenancePolicy lagging=policy(laggingState);
        assertEquals("RECOVERY",lagging.current().mode);
        c=transition(c,"PREPARE_NORMAL","READY","QA_INIT_0001","a".repeat(64));
        assertEquals("READY",primary.current().mode);
        c=transition(c,"COMMIT_NORMAL","READY","QA_INIT_0001","b".repeat(64));
        assertEquals("READY",primary.current().mode);
        assertEquals("READY",lagging.current().mode);
        publish("QA_INIT_0001",3,(String)c.get("previousDigest"),"COMMIT_NORMAL",
                (String)c.get("evidenceDigest"),"NORMAL",90);
        assertEquals("NORMAL",primary.current().mode);
        assertEquals("NORMAL",lagging.current().mode);
        assertEquals(3,JSON.readTree(Files.readAllBytes(laggingState)).path("revision").asLong());
    }

    @Test
    void invalidSignatureAndSharedHeadRollbackFailClosed() throws Exception {
        setup();
        V6MaintenancePolicy policy=policy(state);
        Map<String,Object> c=toNormal(policy);
        byte[] oldHead=Files.readAllBytes(shared.resolve("head.v2.json"));
        byte[] oldState=Files.readAllBytes(state);
        c=transition(c,"ENTER_DRAINING","DRAINING","QA_DRAIN_0002",ZERO);
        assertEquals("DRAINING",policy.current().mode);
        Path command=commands.resolve(String.format("%010d.json",((Number)c.get("revision")).longValue()));
        byte[] validCommand=Files.readAllBytes(command);
        Map<String,Object> bad=JSON.readValue(validCommand,Map.class);
        bad.put("signature","A".repeat(86));
        Files.write(command,JSON.writeValueAsBytes(bad));
        Files.write(state,oldState);
        assertEquals("FROZEN",policy.current().mode);
        Files.write(command,validCommand);
        assertEquals("DRAINING",policy.current().mode);
        Files.write(shared.resolve("head.v2.json"),oldHead);
        Files.write(state,oldState);
        assertEquals("FROZEN",policy.current().mode);
        assertFalse(policy.current().trusted);
    }

    @Test void independentAuthorityAndCheckpointLossFailClosed() throws Exception {
        setup();V6MaintenancePolicy gate=policy(state);toNormal(gate);
        Path anchor=temp.resolve("shared-authority/head.v2.json");
        byte[] saved=Files.readAllBytes(anchor);Files.delete(anchor);
        assertEquals("FROZEN",gate.current().mode);
        Files.write(anchor,saved);assertEquals("NORMAL",gate.current().mode);
        Files.delete(state);assertEquals("FROZEN",gate.current().mode);
    }

    @Test
    void canonicalIntentDigestMatchesNodeAndPythonImplementations() throws Exception {
        Map<String,Object> command=new LinkedHashMap<>();
        command.put("schema","rehab.maintenance/2");command.put("deployment","R41_LOCAL_TEST");
        command.put("operationId","QA_INIT_0001");command.put("revision",1L);
        command.put("previousDigest",ZERO);command.put("action","INITIALIZE_RECOVERY");
        command.put("evidenceDigest",ZERO);
        assertEquals("32653a1be9689c631e0c2d5d42686b8433432a5ba5e2fd413c450079a92a2424",
                hex(MessageDigest.getInstance("SHA-256").digest(canonical(INTENT_FIELDS,command))));
    }

    private static String hex(byte[] bytes) {
        StringBuilder out=new StringBuilder();
        for(byte b:bytes)out.append(String.format("%02x",b&255));
        return out.toString();
    }
}
