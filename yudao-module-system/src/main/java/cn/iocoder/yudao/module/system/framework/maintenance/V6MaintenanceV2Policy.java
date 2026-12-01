package cn.iocoder.yudao.module.system.framework.maintenance;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;

import java.io.IOException;
import java.nio.channels.FileChannel;
import java.nio.channels.FileLock;
import java.nio.charset.StandardCharsets;
import java.nio.file.AtomicMoveNotSupportedException;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.nio.file.StandardOpenOption;
import java.nio.file.attribute.PosixFilePermission;
import java.security.MessageDigest;
import java.security.PublicKey;
import java.security.Signature;
import java.time.Instant;
import java.util.Base64;
import java.util.EnumSet;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;

/**
 * Cross-runtime V2 reader for Core. The shared command log and head are
 * Owner-signed. This service persists its own accepted revision in a
 * service-specific writable volume. Command expiry blocks first acceptance,
 * not a state already accepted and durably recorded.
 */
final class V6MaintenanceV2Policy {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final String SCHEMA = "rehab.maintenance/2";
    private static final String HEAD_SCHEMA = "rehab.maintenance-head/2";
    private static final String ZERO = "0".repeat(64);
    private static final Pattern HEX = Pattern.compile("[a-f0-9]{64}");
    private static final Pattern IDENT = Pattern.compile("[A-Za-z0-9_-]{8,80}");
    private static final long MAX_COMMAND_SECONDS = 120;
    private static final long CLOCK_SKEW_SECONDS = 5;
    private static final String[] COMMAND_FIELDS = {
            "schema", "deployment", "operationId", "revision", "previousDigest",
            "action", "issuedAt", "expiresAt", "evidenceDigest"
    };
    private static final String[] INTENT_FIELDS = {
            "schema", "deployment", "operationId", "revision", "previousDigest",
            "action", "evidenceDigest"
    };
    private static final String[] HEAD_FIELDS = {
            "schema", "deployment", "revision", "digest", "mode", "operationId", "issuedAt"
    };
    private static final Map<String, String> TARGET_MODES = Map.of(
            "INITIALIZE_RECOVERY", "RECOVERY",
            "ENTER_DRAINING", "DRAINING",
            "CONFIRM_FROZEN", "FROZEN",
            "START_RECOVERY", "RECOVERY",
            "PREPARE_NORMAL", "READY",
            "COMMIT_NORMAL", "READY");
    private static final Set<String> EVIDENCE_ACTIONS = Set.of(
            "CONFIRM_FROZEN", "START_RECOVERY", "PREPARE_NORMAL", "COMMIT_NORMAL");

    private final Path directory;
    private final Path commandsDirectory;
    private final Path stateFile;
    private final Path peersDirectory;
    private final Path lockFile;
    private final String deployment;
    private final PublicKey trustedKey;

    V6MaintenanceV2Policy(Path directory, PublicKey trustedKey,
                          Path stateFile, String deployment) {
        this(directory,trustedKey,stateFile,deployment,false);
    }

    V6MaintenanceV2Policy(Path directory, PublicKey trustedKey,
                          Path stateFile, String deployment, boolean cluster) {
        if (directory == null || !directory.isAbsolute() ||
                stateFile == null || !stateFile.isAbsolute() ||
                trustedKey == null || !"EdDSA".equalsIgnoreCase(trustedKey.getAlgorithm()) &&
                !"Ed25519".equalsIgnoreCase(trustedKey.getAlgorithm()) ||
                deployment == null || !IDENT.matcher(deployment).matches()) {
            throw new IllegalArgumentException("V2 maintenance configuration invalid");
        }
        this.directory = directory;
        this.commandsDirectory = directory.resolve("commands.v2");
        this.stateFile = stateFile;
        this.peersDirectory = cluster ? directory.resolveSibling(directory.getFileName()+"-peers") : null;
        this.lockFile = stateFile.resolveSibling(stateFile.getFileName() + ".lock");
        this.deployment = deployment;
        this.trustedKey = trustedKey;
    }

    // Runtime NORMAL requires a fresh TLS-verified reply from the actual
    // Owner HTTP process, which checks the three local-only peer endpoints.
    // Never hold the file lock while making the network call.
    V6MaintenancePolicy.Snapshot current() {
        V6MaintenancePolicy.Snapshot before=localCurrent();
        if(peersDirectory==null||!"NORMAL".equals(before.mode))return before;
        javax.net.ssl.HttpsURLConnection connection=null;
        try{
            String ca=System.getenv("REHAB_MAINTENANCE_V2_OWNER_CA_FILE");
            if(ca==null||!Path.of(ca).isAbsolute())throw new IOException("Owner trust anchor unavailable");
            java.security.KeyStore roots=java.security.KeyStore.getInstance(java.security.KeyStore.getDefaultType());
            roots.load(null,null);
            try(java.io.InputStream input=Files.newInputStream(Path.of(ca))){
                roots.setCertificateEntry("owner-ca",java.security.cert.CertificateFactory.getInstance("X.509").generateCertificate(input));
            }
            javax.net.ssl.TrustManagerFactory trust=javax.net.ssl.TrustManagerFactory.getInstance(javax.net.ssl.TrustManagerFactory.getDefaultAlgorithm());
            trust.init(roots);
            javax.net.ssl.SSLContext tls=javax.net.ssl.SSLContext.getInstance("TLS");
            String configured=System.getenv("REHAB_MAINTENANCE_V2_OWNER_STATUS_URL");
            java.net.URI uri=java.net.URI.create(configured==null?
                "https://127.0.0.1:9444/internal/v6/maintenance/status":configured);
            if(!"https".equals(uri.getScheme())||uri.getHost()==null||uri.getPort()<1||
                uri.getRawUserInfo()!=null||uri.getRawQuery()!=null||uri.getRawFragment()!=null||
                !"/internal/v6/maintenance/status".equals(uri.getRawPath()))
                throw new IOException("Owner status URL invalid");
            javax.net.ssl.KeyManager[] clientKeys=null;
            if(configured!=null){
                String client=System.getenv("REHAB_MAINTENANCE_V2_OWNER_CLIENT_KEYSTORE");
                String passwordFile=System.getenv("REHAB_MAINTENANCE_V2_OWNER_CLIENT_PASSWORD_FILE");
                if(client==null||passwordFile==null||!Path.of(client).isAbsolute()||!Path.of(passwordFile).isAbsolute())
                    throw new IOException("Owner mTLS client identity unavailable");
                char[] password=Files.readString(Path.of(passwordFile)).strip().toCharArray();
                try{
                    java.security.KeyStore identity=java.security.KeyStore.getInstance("PKCS12");
                    try(java.io.InputStream input=Files.newInputStream(Path.of(client))){identity.load(input,password);}
                    javax.net.ssl.KeyManagerFactory managers=javax.net.ssl.KeyManagerFactory.getInstance(javax.net.ssl.KeyManagerFactory.getDefaultAlgorithm());
                    managers.init(identity,password);
                    clientKeys=managers.getKeyManagers();
                }finally{java.util.Arrays.fill(password,'\0');}
            }
            tls.init(clientKeys,trust.getTrustManagers(),null);
            connection=(javax.net.ssl.HttpsURLConnection)uri.toURL().openConnection(java.net.Proxy.NO_PROXY);
            connection.setSSLSocketFactory(tls.getSocketFactory());
            connection.setConnectTimeout(1500);connection.setReadTimeout(3500);
            connection.setInstanceFollowRedirects(false);connection.setUseCaches(false);
            connection.setRequestProperty("Cache-Control","no-store");
            if(connection.getResponseCode()!=200)throw new IOException("Owner readback failed");
            JsonNode row;
            try(java.io.InputStream input=connection.getInputStream()){
                byte[] raw=input.readNBytes(8193);
                if(raw.length>8192)throw new IOException("Owner readback too large");
                row=JSON.readTree(raw);
            }
            if(!SCHEMA.equals(text(row,"schema"))||!deployment.equals(text(row,"deployment"))||
                !"NORMAL".equals(text(row,"mode"))||!row.path("trusted").isBoolean()||!row.path("trusted").asBoolean()||
                number(row,"revision")!=before.revision||!before.digest.equals(text(row,"digest"))||
                !before.operationId.equals(text(row,"operation_id")))throw new IOException("Owner readback diverged");
            V6MaintenancePolicy.Snapshot after=localCurrent();
            if(!"NORMAL".equals(after.mode)||!after.trusted||after.revision!=before.revision||
                !before.digest.equals(after.digest)||!before.operationId.equals(after.operationId))
                throw new IOException("Local state changed during readback");
            return after;
        }catch(Exception denied){
            latchNormalFault(before);
            return V6MaintenancePolicy.Snapshot.v2Frozen(false,0,null,null,null,deployment);
        }finally{if(connection!=null)connection.disconnect();}
    }

    synchronized V6MaintenancePolicy.Snapshot localCurrent() {
        try {
            return inspect();
        } catch (Exception ignored) {
            latchNormalFault();
            return V6MaintenancePolicy.Snapshot.v2Frozen(false,0,null,null,null,deployment);
        }
    }

    private V6MaintenancePolicy.Snapshot inspect() throws Exception {
        Path parent = stateFile.getParent();
        if (parent == null || !Files.isDirectory(parent, LinkOption.NOFOLLOW_LINKS) ||
                Files.isSymbolicLink(parent) || Files.isSymbolicLink(stateFile) ||
                Files.isSymbolicLink(lockFile) ||
                !Files.isDirectory(directory, LinkOption.NOFOLLOW_LINKS) ||
                Files.isSymbolicLink(directory) ||
                !Files.isDirectory(commandsDirectory, LinkOption.NOFOLLOW_LINKS) ||
                Files.isSymbolicLink(commandsDirectory)) {
            throw new IOException("V2 state volume unavailable or unsafe");
        }
        try (FileChannel channel = FileChannel.open(lockFile,
                StandardOpenOption.CREATE, StandardOpenOption.WRITE);
             FileLock ignored = channel.lock()) {
            long now = Instant.now().getEpochSecond();
            JsonNode head = readSigned(directory.resolve("head.v2.json"), HEAD_FIELDS);
            validateHead(head, now);
            requireAuthority(head, now);
            State accepted = readLocalState(stateFile);
            long headRevision = number(head, "revision");
            if (accepted == null && headRevision != 1 && !"DRAINING".equals(text(head,"mode")))
                throw new IllegalArgumentException("V2 checkpoint recovery required");
            if (accepted != null && "NORMAL".equals(text(head,"mode")) && accepted.revision() != headRevision)
                throw new IllegalArgumentException("V2 normal checkpoint mismatch");
            if (accepted != null) {
                JsonNode prior = readSigned(commandsDirectory.resolve(String.format("%010d.json", accepted.revision())), COMMAND_FIELDS);
                if (!SCHEMA.equals(text(prior,"schema")) || !deployment.equals(text(prior,"deployment")) ||
                        number(prior,"revision") != accepted.revision() || !intentDigest(prior).equals(accepted.digest()) ||
                        !text(prior,"previousDigest").equals(accepted.previousDigest()) ||
                        !text(prior,"action").equals(accepted.action()) || !text(prior,"operationId").equals(accepted.operationId()))
                    throw new IllegalArgumentException("V2 checkpoint command mismatch");
            }
            if (accepted != null && accepted.revision() > headRevision) {
                return V6MaintenancePolicy.Snapshot.v2Frozen(true,
                        accepted.revision(), accepted.digest(), accepted.operationId(),
                        accepted.action(),deployment);
            }
            if (accepted != null && accepted.revision() == headRevision &&
                    !accepted.digest().equals(text(head, "digest"))) {
                throw new IllegalArgumentException("V2 local state/head mismatch");
            }

            long next = accepted == null ? 1 : accepted.revision() + 1;
            while (next <= headRevision) {
                Path commandFile = commandsDirectory.resolve(String.format("%010d.json", next));
                JsonNode command = readSigned(commandFile, COMMAND_FIELDS);
                validateCommand(command, next, now);
                validateTransition(accepted, command);
                String digest = intentDigest(command);
                accepted = new State(number(command, "revision"), digest,
                        text(command, "previousDigest"), text(command, "operationId"),
                        text(command, "action"), now);
                writeLocalState(accepted);
                next++;
            }
            if (accepted == null || accepted.revision() != headRevision ||
                    !accepted.digest().equals(text(head, "digest")) ||
                    !accepted.operationId().equals(text(head, "operationId"))) {
                throw new IllegalArgumentException("V2 head is not locally accepted");
            }
            String expectedMode = TARGET_MODES.get(accepted.action());
            String headMode = text(head, "mode");
            if (!headMode.equals(expectedMode) &&
                    !("COMMIT_NORMAL".equals(accepted.action()) && "NORMAL".equals(headMode))) {
                throw new IllegalArgumentException("V2 head mode/action mismatch");
            }
            requireAuthority(head, now);
            if (peersDirectory != null && "NORMAL".equals(headMode)) requirePeers(head,accepted);
            requireAuthority(head, now);
            if ("NORMAL".equals(headMode) && !Files.notExists(commandsDirectory.resolve(String.format("%010d.json",headRevision+1)),LinkOption.NOFOLLOW_LINKS))
                throw new IOException("V2 pending command publication");
            return V6MaintenancePolicy.Snapshot.v2(headMode, true,
                    accepted.revision(), accepted.digest(), accepted.operationId(),
                    accepted.action(), false,deployment);
        }
    }

    private void requireAuthority(JsonNode head, long now) throws Exception {
        Path authority = directory.resolveSibling(directory.getFileName().toString()+"-authority");
        if (!Files.isDirectory(authority, LinkOption.NOFOLLOW_LINKS) || Files.isSymbolicLink(authority))
            throw new IOException("V2 authority unavailable");
        JsonNode current = readSigned(authority.resolve("head.v2.json"), HEAD_FIELDS);
        validateHead(current, now);
        if (!head.equals(current)) throw new IllegalArgumentException("V2 authority/head mismatch");
    }

    private JsonNode readSigned(Path file, String[] fields) throws Exception {
        if (Files.isSymbolicLink(file)) throw new IOException("V2 signed file symlink");
        byte[] bytes = Files.readAllBytes(file);
        if (bytes.length < 80 || bytes.length > 8192) throw new IOException("V2 signed file size");
        JsonNode value = JSON.readTree(bytes);
        if (value == null || !value.isObject() || value.size() != fields.length + 1 ||
                !value.hasNonNull("signature")) throw new IllegalArgumentException("V2 signed fields");
        Set<String> allowed = new java.util.HashSet<>(java.util.Arrays.asList(fields));
        allowed.add("signature");
        java.util.Iterator<String> names = value.fieldNames();
        while (names.hasNext()) if (!allowed.contains(names.next())) {
            throw new IllegalArgumentException("V2 unknown field");
        }
        String encoded = text(value, "signature");
        if (!encoded.matches("[A-Za-z0-9_-]{86}")) throw new IllegalArgumentException("V2 signature encoding");
        byte[] signature = Base64.getUrlDecoder().decode(encoded);
        if (signature.length != 64) throw new IllegalArgumentException("V2 signature length");
        Signature verifier = Signature.getInstance("Ed25519");
        verifier.initVerify(trustedKey);
        verifier.update(canonical(value, fields));
        if (!verifier.verify(signature)) throw new IllegalArgumentException("V2 signature invalid");
        return value;
    }

    private void validateHead(JsonNode head, long now) {
        if (!HEAD_SCHEMA.equals(text(head, "schema")) ||
                !deployment.equals(text(head, "deployment")) ||
                number(head, "revision") < 1 ||
                !HEX.matcher(text(head, "digest")).matches() ||
                !Set.of("DRAINING", "FROZEN", "RECOVERY", "READY", "NORMAL")
                        .contains(text(head, "mode")) ||
                !IDENT.matcher(text(head, "operationId")).matches() ||
                number(head, "issuedAt") < 0 ||
                number(head, "issuedAt") > now + CLOCK_SKEW_SECONDS) {
            throw new IllegalArgumentException("V2 head invalid");
        }
    }

    private void validateCommand(JsonNode command, long expectedRevision, long now) {
        long issued = number(command, "issuedAt");
        long expires = number(command, "expiresAt");
        String action = text(command, "action");
        if (!SCHEMA.equals(text(command, "schema")) ||
                !deployment.equals(text(command, "deployment")) ||
                !IDENT.matcher(text(command, "operationId")).matches() ||
                number(command, "revision") != expectedRevision ||
                !HEX.matcher(text(command, "previousDigest")).matches() ||
                !HEX.matcher(text(command, "evidenceDigest")).matches() ||
                !TARGET_MODES.containsKey(action) ||
                issued < 0 || expires < 0 || expires <= issued || expires - issued > MAX_COMMAND_SECONDS ||
                issued > now + CLOCK_SKEW_SECONDS ||
                now < issued - CLOCK_SKEW_SECONDS || now >= expires) {
            throw new IllegalArgumentException("V2 command invalid or expired");
        }
        if ("INITIALIZE_RECOVERY".equals(action) &&
                (expectedRevision != 1 || !ZERO.equals(text(command, "previousDigest")) ||
                        !ZERO.equals(text(command, "evidenceDigest")))) {
            throw new IllegalArgumentException("V2 initialization invalid");
        }
        if (EVIDENCE_ACTIONS.contains(action) == ZERO.equals(text(command, "evidenceDigest"))) {
            throw new IllegalArgumentException("V2 evidence digest invalid");
        }
        if (!EVIDENCE_ACTIONS.contains(action) && !"INITIALIZE_RECOVERY".equals(action) &&
                !ZERO.equals(text(command, "evidenceDigest"))) {
            throw new IllegalArgumentException("V2 unexpected evidence");
        }
    }

    private void validateTransition(State previous, JsonNode command) {
        String action = text(command, "action");
        if (previous == null) {
            if (!"INITIALIZE_RECOVERY".equals(action)) {
                throw new IllegalArgumentException("V2 initialization required");
            }
            return;
        }
        if (number(command, "revision") != previous.revision() + 1 ||
                !previous.digest().equals(text(command, "previousDigest"))) {
            throw new IllegalArgumentException("V2 stale command");
        }
        String expected = null;
        if ("ENTER_DRAINING".equals(action)) expected = "COMMIT_NORMAL";
        else if ("CONFIRM_FROZEN".equals(action)) expected = "ENTER_DRAINING";
        else if ("START_RECOVERY".equals(action)) expected = "CONFIRM_FROZEN";
        else if ("COMMIT_NORMAL".equals(action)) expected = "PREPARE_NORMAL";
        boolean prepareAllowed = "PREPARE_NORMAL".equals(action) &&
                Set.of("INITIALIZE_RECOVERY", "START_RECOVERY").contains(previous.action());
        if (!prepareAllowed && (expected == null || !expected.equals(previous.action()))) {
            throw new IllegalArgumentException("V2 invalid transition");
        }
        if (Set.of("CONFIRM_FROZEN", "PREPARE_NORMAL", "COMMIT_NORMAL").contains(action) &&
                !previous.operationId().equals(text(command, "operationId"))) {
            throw new IllegalArgumentException("V2 operation mismatch");
        }
    }

    private State readLocalState(Path file) throws IOException {
        if (!Files.exists(file, LinkOption.NOFOLLOW_LINKS)) return null;
        if (Files.isSymbolicLink(file)) throw new IOException("V2 state symlink");
        byte[] bytes = Files.readAllBytes(file);
        if (bytes.length > 4096) throw new IOException("V2 state size");
        JsonNode value = JSON.readTree(bytes);
        if (value == null || !value.isObject() || value.size() != 6 ||
                number(value, "revision") < 1 ||
                !HEX.matcher(text(value, "digest")).matches() ||
                !HEX.matcher(text(value, "previousDigest")).matches() ||
                !IDENT.matcher(text(value, "operationId")).matches() ||
                !TARGET_MODES.containsKey(text(value, "action")) ||
                number(value, "acceptedAt") < 0) {
            throw new IllegalArgumentException("V2 local state invalid");
        }
        return new State(number(value, "revision"), text(value, "digest"),
                text(value, "previousDigest"), text(value, "operationId"),
                text(value, "action"), number(value, "acceptedAt"));
    }

    private void writeLocalState(State state) throws IOException {
        Map<String, Object> value = new LinkedHashMap<>();
        value.put("revision", state.revision());
        value.put("digest", state.digest());
        value.put("previousDigest", state.previousDigest());
        value.put("operationId", state.operationId());
        value.put("action", state.action());
        value.put("acceptedAt", state.acceptedAt());
        writeMetadata(stateFile,JSON.writeValueAsBytes(value));
    }

    private void requirePeers(JsonNode head, State accepted) throws Exception {
        if (!Files.isDirectory(peersDirectory, LinkOption.NOFOLLOW_LINKS))
            throw new IOException("V2 peer directory unavailable");
        for (String service : Set.of("owner","core","hep","motion")) {
            Path dir=peersDirectory.resolve(service);
            if (!Files.isDirectory(dir, LinkOption.NOFOLLOW_LINKS))
                throw new IOException("V2 peer directory unsafe");
            State peer=readLocalState(dir.resolve("checkpoint.json"));
            if(peer==null || peer.revision()!=accepted.revision() ||
                !peer.digest().equals(accepted.digest()) || !peer.previousDigest().equals(accepted.previousDigest()) ||
                !peer.operationId().equals(accepted.operationId()) || !peer.action().equals(accepted.action()))
                throw new IOException("V2 peer checkpoint untrusted");
            Path fault=dir.resolve("fault.json");
            if(Files.exists(fault,LinkOption.NOFOLLOW_LINKS)) {
                if(Files.isSymbolicLink(fault)||Files.size(fault)>4096) throw new IOException("V2 peer fault untrusted");
                JsonNode value=JSON.readTree(Files.readAllBytes(fault));
                if(value==null||!value.isObject()||value.size()!=2||
                    !HEX.matcher(text(value,"digest")).matches()||number(value,"revision")<1||
                    number(value,"revision")>=number(head,"revision")) throw new IOException("V2 peer fault latched");
            }
        }
    }

    private void latchNormalFault() { latchNormalFault(null); }
    private synchronized void latchNormalFault(V6MaintenancePolicy.Snapshot observed) {
        if(peersDirectory==null)return;
        try {
            JsonNode head=readSigned(directory.resolve("head.v2.json"),HEAD_FIELDS);
            validateHead(head,Instant.now().getEpochSecond());
            if(!"NORMAL".equals(text(head,"mode")))return;
            if(observed!=null&&(observed.revision!=number(head,"revision")||
                !observed.digest.equals(text(head,"digest"))))return;
            Path fault=stateFile.resolveSibling("fault.json");
            if(Files.exists(fault,LinkOption.NOFOLLOW_LINKS)){
                if(Files.isSymbolicLink(fault)||Files.size(fault)>4096)return;
                JsonNode old=JSON.readTree(Files.readAllBytes(fault));
                if(number(old,"revision")>=number(head,"revision"))return;
            }
            writeMetadata(fault,JSON.writeValueAsBytes(Map.of("revision",number(head,"revision"),"digest",text(head,"digest"))));
        }catch(Exception ignored){ /* unavailable state is denied, never a grant */ }
    }

    private void writeMetadata(Path target,byte[] bytes) throws IOException {
        Path temp = Files.createTempFile(target.getParent(), ".maintenance-v2-", ".tmp");
        try {
            try {
                Files.setPosixFilePermissions(temp,
                        EnumSet.of(PosixFilePermission.OWNER_READ, PosixFilePermission.OWNER_WRITE,
                                PosixFilePermission.GROUP_READ, PosixFilePermission.OTHERS_READ));
            } catch (UnsupportedOperationException ignored) { /* platform ACLs apply */ }
            try (FileChannel channel = FileChannel.open(temp, StandardOpenOption.WRITE,
                    StandardOpenOption.TRUNCATE_EXISTING)) {
                java.nio.ByteBuffer buffer = java.nio.ByteBuffer.wrap(bytes);
                while (buffer.hasRemaining()) channel.write(buffer);
                channel.force(true);
            }
            try {
                Files.move(temp, target, StandardCopyOption.ATOMIC_MOVE,
                        StandardCopyOption.REPLACE_EXISTING);
            } catch (AtomicMoveNotSupportedException error) {
                throw new IOException("V2 state volume lacks atomic rename", error);
            }
            try (FileChannel directoryChannel = FileChannel.open(target.getParent(),
                    StandardOpenOption.READ)) {
                directoryChannel.force(true);
            }
        } finally {
            Files.deleteIfExists(temp);
        }
    }

    private static byte[] canonical(JsonNode value, String[] fields) throws IOException {
        Map<String, Object> ordered = new LinkedHashMap<>();
        for (String field : fields) {
            JsonNode node = value.path(field);
            if (node.isTextual()) ordered.put(field, node.asText());
            else if (node.isIntegralNumber() && node.canConvertToLong()) ordered.put(field, node.asLong());
            else throw new IllegalArgumentException("V2 field type invalid");
        }
        return JSON.writeValueAsBytes(ordered);
    }

    private static String intentDigest(JsonNode command) throws Exception {
        return HexFormatHolder.hex(MessageDigest.getInstance("SHA-256")
                .digest(canonical(command, INTENT_FIELDS)));
    }

    private static String text(JsonNode value, String field) {
        JsonNode node = value.path(field);
        if (!node.isTextual()) throw new IllegalArgumentException("V2 text field invalid");
        return node.asText();
    }

    private static long number(JsonNode value, String field) {
        JsonNode node = value.path(field);
        if (!node.isIntegralNumber() || !node.canConvertToLong()) {
            throw new IllegalArgumentException("V2 integer field invalid");
        }
        return node.asLong();
    }

    private static final class State {
        private final long revision;
        private final String digest;
        private final String previousDigest;
        private final String operationId;
        private final String action;
        private final long acceptedAt;
        private State(long revision, String digest, String previousDigest,
                      String operationId, String action, long acceptedAt) {
            this.revision=revision;this.digest=digest;this.previousDigest=previousDigest;
            this.operationId=operationId;this.action=action;this.acceptedAt=acceptedAt;
        }
        long revision(){return revision;}
        String digest(){return digest;}
        String previousDigest(){return previousDigest;}
        String operationId(){return operationId;}
        String action(){return action;}
        long acceptedAt(){return acceptedAt;}
    }

    private static final class HexFormatHolder {
        static String hex(byte[] bytes) {
            StringBuilder out = new StringBuilder(bytes.length * 2);
            for (byte b : bytes) out.append(String.format("%02x", b & 0xff));
            return out.toString();
        }
    }
}
