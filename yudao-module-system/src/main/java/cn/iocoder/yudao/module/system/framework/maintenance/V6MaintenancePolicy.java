package cn.iocoder.yudao.module.system.framework.maintenance;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.KeyFactory;
import java.security.PublicKey;
import java.security.Signature;
import java.security.spec.X509EncodedKeySpec;
import java.time.Instant;
import java.util.Base64;
import java.util.Set;

/**
 * V6 deployment-scoped, fail-closed policy. Signature covers exact UTF-8
 * policy.json bytes. No endpoint, tenant header, JWT, or operator UI may
 * override a signed maintenance state. Any missing/inconsistent/expired
 * policy is FROZEN, never NORMAL.
 *
 * Live maintenance directories must be bind-mounted as directories so an
 * atomic replacement of policy.json and policy.sig becomes visible to all
 * services; file bind mounts preserve stale inodes across rename().
 */
public final class V6MaintenancePolicy {
    private static final ObjectMapper JSON = new ObjectMapper();
    public static final String NORMAL = "NORMAL";
    public static final String FROZEN = "FROZEN";
    public static final String TEST = "TEST";
    private static final Set<String> KINDS = Set.of(
            "CORE_ADMIN", "CORE_MEMBER", "HEP_PATIENT", "HEP_THERAPIST", "HEP_ADMIN", "MOTION");
    private static final Set<String> EVENTS = Set.of(
            "HEP_SESSION_COMPLETED", "HEP_RISK_REPORTED",
            "HEP_RISK_REVIEWED", "HEP_FEEDBACK_REVIEWED");

    private final Path directory;
    private final PublicKey trustedKey;
    private final V6MaintenanceV2Policy v2;

    public V6MaintenancePolicy(Path directory, Path publicKeyFile) throws Exception {
        this(directory, publicKeyFile, null, null);
    }

    public V6MaintenancePolicy(Path directory, Path publicKeyFile,
                               Path v2StateFile, String v2Deployment) throws Exception {
        this(directory,publicKeyFile,v2StateFile,v2Deployment,false);
    }

    V6MaintenancePolicy(Path directory, Path publicKeyFile,
                               Path v2StateFile, String v2Deployment, boolean cluster) throws Exception {
        this.directory = directory;
        byte[] publicPem = Files.readAllBytes(publicKeyFile);
        String pem = new String(publicPem, StandardCharsets.US_ASCII)
                .replace("-----BEGIN PUBLIC KEY-----", "")
                .replace("-----END PUBLIC KEY-----", "").replaceAll("\\s", "");
        this.trustedKey = KeyFactory.getInstance("Ed25519")
                .generatePublic(new X509EncodedKeySpec(Base64.getDecoder().decode(pem)));
        if (!"EdDSA".equalsIgnoreCase(trustedKey.getAlgorithm()) &&
                !"Ed25519".equalsIgnoreCase(trustedKey.getAlgorithm())) {
            throw new IllegalArgumentException("maintenance public key must use Ed25519");
        }
        if ((v2StateFile == null) != (v2Deployment == null)) {
            throw new IllegalArgumentException("V2 maintenance state file and deployment must be configured together");
        }
        this.v2 = v2StateFile == null ? null :
                new V6MaintenanceV2Policy(directory, trustedKey, v2StateFile, v2Deployment,cluster);
    }

    // Internal evidence only: never use this method to authorize writes.
    Snapshot localCurrent(){return v2==null?current():v2.localCurrent();}

    /** Policy is reloaded for each decision; no stale allowlist cache. */
    public Snapshot current() {
        // V2 is authoritative when enabled. Invalid or missing V2 files never
        // fall back to a still-valid V1 NORMAL policy.
        if (v2 != null) return v2.current();
        try {
            byte[] bytes = Files.readAllBytes(directory.resolve("policy.json"));
            byte[] sigText = Files.readAllBytes(directory.resolve("policy.sig"));
            if (bytes.length < 100 || bytes.length > 16_384 || sigText.length > 256) {
                return Snapshot.frozen();
            }
            Signature verifier = Signature.getInstance("Ed25519");
            verifier.initVerify(trustedKey);
            verifier.update(bytes);
            if (!verifier.verify(Base64.getDecoder().decode(
                    new String(sigText, StandardCharsets.US_ASCII).trim()))) {
                return Snapshot.frozen();
            }
            JsonNode policy = JSON.readTree(bytes);
            if (!"rehab.v6.maintenance/1".equals(text(policy, "schema")) ||
                    !text(policy, "window").matches("[A-Za-z0-9_-]{8,80}") ||
                    !policy.path("revision").canConvertToLong() ||
                    policy.path("revision").asLong() < 1 ||
                    !Set.of(NORMAL, FROZEN, TEST).contains(text(policy, "mode")) ||
                    !policy.path("expires_epoch").canConvertToLong()) {
                return Snapshot.frozen();
            }
            long expiry = policy.get("expires_epoch").asLong();
            long now = Instant.now().getEpochSecond();
            // A stale policy *never* resumes writes, including NORMAL.
            if (expiry <= now || expiry > now + 7200) return Snapshot.frozen();
            if (TEST.equals(text(policy, "mode"))) {
                if (!"162".equals(text(policy, "tenant_id")) ||
                        !policy.path("subjects").isObject()) return Snapshot.frozen();
                for (String group : KINDS) {
                    JsonNode entries = policy.path("subjects").path(group);
                    if (!entries.isArray() || entries.size() > 8) return Snapshot.frozen();
                    for (JsonNode id : entries) {
                        if (!id.isTextual() || !id.asText().matches("[0-9]{1,20}")) {
                            return Snapshot.frozen();
                        }
                    }
                }
                JsonNode events = policy.path("events");
                if (!events.isArray() || events.size() > 6) return Snapshot.frozen();
                for (JsonNode event : events) {
                    if (!"162".equals(text(event, "tenant_id")) ||
                            !text(event, "patient_id").matches("[0-9]{1,20}") ||
                            !text(event, "episode_id").matches("[0-9]{1,20}") ||
                            !EVENTS.contains(text(event, "type"))) return Snapshot.frozen();
                }
            }
            return new Snapshot(null, null, text(policy, "mode"), policy, true,
                    policy.path("revision").asLong(0), null, text(policy, "window"), null, false);
        } catch (Exception ignored) {
            // Files missing, invalid UTF-8/JSON, untrusted signature, transient
            // replacement, expired policy or wrong key => fail closed.
            return Snapshot.frozen();
        }
    }

    private static String text(JsonNode root, String name) {
        JsonNode value = root.path(name);
        return value.isTextual() ? value.asText() : "";
    }

    public static final class Snapshot {
        public final String schema;
        public final String deployment;
        public final String mode;
        public final boolean trusted;
        public final long revision;
        public final String digest;
        public final String operationId;
        public final String action;
        public final boolean awaitingCoordinator;
        private final JsonNode data;
        private Snapshot(String schema, String deployment, String mode, JsonNode data, boolean trusted, long revision,
                         String digest, String operationId, String action,
                         boolean awaitingCoordinator) {
            this.schema = schema;
            this.deployment = deployment;
            this.mode = mode;
            this.data = data;
            this.trusted = trusted;
            this.revision = revision;
            this.digest = digest;
            this.operationId = operationId;
            this.action = action;
            this.awaitingCoordinator = awaitingCoordinator;
        }
        static Snapshot frozen() {return new Snapshot(null,null,FROZEN,null,false,0,null,null,null,false);}
        static Snapshot v2Frozen(boolean awaitingCoordinator) {
            return v2Frozen(awaitingCoordinator, 0, null, null, null, null);
        }
        static Snapshot v2Frozen(boolean awaitingCoordinator, long revision,
                                 String digest, String operationId, String action) {
            return v2Frozen(awaitingCoordinator,revision,digest,operationId,action,null);
        }
        static Snapshot v2Frozen(boolean awaitingCoordinator, long revision,
                                 String digest, String operationId, String action,String deployment) {
            return new Snapshot("rehab.maintenance/2",deployment,FROZEN,null,false,revision,digest,
                    operationId,action,awaitingCoordinator);
        }
        static Snapshot v2(String mode, boolean trusted, long revision, String digest,
                           String operationId, String action, boolean awaitingCoordinator,String deployment) {
            return new Snapshot("rehab.maintenance/2",deployment,mode, null, trusted, revision, digest,
                    operationId, action, awaitingCoordinator);
        }

        public boolean user(String kind, long tenant, long subject) {
            if (NORMAL.equals(mode)) return true; // Existing RBAC remains mandatory.
            if (!TEST.equals(mode) || data == null || !KINDS.contains(kind) ||
                    tenant != 162 || subject <= 0) return false;
            for (JsonNode entry : data.path("subjects").path(kind)) {
                if (Long.toString(subject).equals(entry.asText())) return true;
            }
            return false;
        }
        public boolean event(long tenant, long patient, long episode, String type) {
            if (NORMAL.equals(mode)) return true; // Machine token / patient validation still required.
            if (!TEST.equals(mode) || data == null || tenant != 162 ||
                    patient <= 0 || episode <= 0 || !EVENTS.contains(type)) return false;
            for (JsonNode e : data.path("events")) {
                if (Long.toString(tenant).equals(text(e, "tenant_id")) &&
                        Long.toString(patient).equals(text(e, "patient_id")) &&
                        Long.toString(episode).equals(text(e, "episode_id")) &&
                        type.equals(text(e, "type"))) return true;
            }
            return false;
        }
    }
}
