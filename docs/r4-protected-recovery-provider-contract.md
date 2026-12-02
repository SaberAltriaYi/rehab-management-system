# R4/V1 independent protected recovery component — development contract

The independent local component is scoped to the existing
`rehab-r8-r4-clean-20261127` source, its seven Compose containers and
seven named volume slots, and the existing Owner and stack LaunchAgents.
Its only target is the dedicated `rehab-r41-restore-review-20261201`
project and its separately owned seven volumes. Backup output stays
under the existing private RehabSecureBackup directory for the source.
Neither a source path, target path, shell command, listener, certificate
trust change, business role, nor arbitrary Docker argument is a user
parameter. The QA cold controller remains synthetic-only.

## Existing mechanisms and the missing provider

The desktop `core_backup_headless.rs` entry is for the default launcher
deployment; its backup manifest covers Core SQL and attachments using
age-scrypt, not the seven-service R4 deployment. Its password-recovery
sibling is purpose-limited to admin credential recovery. Neither issues
an R4 whole-stack backup authorization.

The R4 initial enrollment code uses the macOS Keychain Owner-vault item,
an independently held disaster-recovery passphrase and the
`rehab-r8-owner-recovery/1` scrypt/AES-256-GCM envelope. It created a
vault envelope and a consistent Owner SQLite/vault envelope and proved
the *initial* restored signer and MFA. That enrollment entry is not a
current capture or restore-only API. Its enrollment/initialization
actions must not be repeated. The historical envelope's existence does
not establish current Owner-state coverage.

The original install also provisioned separate TLS CA/leaf, Core JWT
and V1 maintenance authority material and runtime configuration. The
existing Owner envelope does not establish coverage of these references.
The original installed Owner has no purpose-bound backup authorization
route; its frozen write restrictions remain unchanged. Its generic
audit checkpoint and administrator recovery authorization are not
permission to run this component.

## Required composition boundary (not installed)

The Owner/installer protected-material custodian must expose a supported
local provider and a protected-reference restoration path. That
provider, not an HTTP client or this journal, owns native authentication,
exact-plan authorization, atomic consumption, protected secret handling,
and independently verifiable durable acceptance. Its public interface
must provide:

| Interface | Input | Output / guarantee |
|---|---|---|
| Prepare and authorize | Fixed source/target identity, exact action, capacity and provider digests, short-lived operation ID, displayed impact | Locally authenticated purpose-bound authorization. No session secret in a journal or evidence. |
| Consume once | Exact prepared plan | Atomic provider-side durable acceptance or same accepted receipt on retry; different plan or reused acceptance denied. |
| `readAccepted(id)`, `verifyAccepted(receipt, plan)` | Already prepared operation ID, exact expected plan | Authenticated `rehab.r4.protected-acceptance/1` metadata: operation ID, plan digest, provider digest, opaque acceptance ID, accepted timestamp. Works after Owner stops. No new authentication or authorization created by reconciliation. |
| Protected current reference capture | Accepted BACKUP_ONLY operation, fixed source pin, held cold barrier | Opaque sealed reference streams and authenticated metadata binding current Owner state/vault, authority, cert/key references, Core JWT, and required runtime credentials/configuration to source identity. Never expose plaintext private keys or secrets in process output, argv, evidence, or an unprotected intermediate file. The existing custodian must implement sealing internally. |
| Independent protected restoration | Separately accepted RESTORE_INDEPENDENT operation, authenticated archive, fixed detached target pin | Apply only sealed references through the custodian to the detached target; report certificate/authority/Owner identity readback and original-reference consistency without changing the daily Keychain, policy, trust, or volumes. Reject unsupported references; no generated substitute keys. |
| `readStepReceipt(id,phase)`, `verifyStepReceipt(receipt,plan)` | Exact accepted operation and phase | Authenticated receipt with operation ID, plan digest, acceptance ID, predecessor, new phase, evidence digest. Executor must persist intent before side effects. The provider must qualify clean shutdown, source identity, archive integrity, source resumption, target isolation, and application readback at their respective steps. |
| Abort / cancellation readback | Exact operation and acceptance (when accepted) | Authenticated abort after the original source is restored or the independent target safely contained. For an unaccepted plan, authoritative irreversible cancellation before permitting another operation. Expiry alone is insufficient. |

No provider may be selected by arbitrary operator-supplied module path.
An installed, reviewable local component must compose the actual
provider, authenticate its binding and enforce this exact scope. No
new generic shell or privileged execution capability is required or
permitted by this contract.

## What is implemented here

`r4_operation_intake.mjs` maintains a separate private SQLite intake
journal, not the Owner or application database. It validates the
canonical plan, serializes active operations, reconciles *already
consumed* authenticated provider receipts, preserves accepted scope
across restart, retains ordered step references, and reconciles
authoritatively verified abort/cancellation. The backup and restore
phase sequences are separate. It deliberately has no UI, command
dispatch, secret access, or production authentication implementation.
The approval-evidence object (`executable:false`) cannot be consumed
as an acceptance.

The existing streaming archive functions require a real cold source
adapter and a verified independent target adapter. They remain the
archive mechanism, not an authorization mechanism. The independent
provider and actual lifecycle adapters are not yet wired into this
intake. Tests exercise only the intake protocol using an in-memory
test authority and a temporary journal; they do not qualify the
provider, full application restoration, or any release gate.

## Owner SQLite state section

`desktop/license-control/owner-state-recovery.mjs` now implements
a narrow custodial operation for the existing Owner store: a closed
and sidecar-free private SQLite file is checked in immutable read-only
mode, including audit-chain integrity, aggregate state and public signer
identity. The opaque database bytes are streamed through the existing
authenticated archive mechanism. Restoration requires the expected
section identity, a separately admitted detached target, and a new
private directory; publication cannot overwrite an existing database.
The restored database bytes and audit/signer state are checked before
publication.

This section contains encrypted database fields, not a vault reference.
It must remain detached until the real custodian restores the original
vault and the executor qualifies isolation and authorization. In
particular, copying Owner state is not permission to accept its old
sessions, grants, or operate its signer from another deployment.
The integration test uses the real original Owner store and licensing
service, a nonclinical identity, and the original synthetic vault
already present in memory. It proves the state section, unchanged source,
same restored signer and a fresh synthetic MFA login, **not** independent
vault restoration or a live authorization/execution chain. No production
entry calls this operation yet; the missing protected reference and
authority interfaces above remain mandatory.

## Qualification gate

### Custodian admission ledger (development, not installed)

`desktop/license-control/r4-protected-acceptance.mjs` implements the
separate durable acceptance/readback primitive. It requires an exact
persisted PREPARED intent, local fresh Owner password and TOTP through the
original service implementation, the exact action and plan digest, and
the pinned original active Ed25519 issuer. The acceptance is signed with
its own domain separator (not a lease or audit checkpoint); the private
operation-intake.sqlite journal retains per-operation acceptances, not any credentials. Readback is
read-only by default and verifies the stored signature against the pinned
public key. A duplicate exact operation reads the existing receipt.
Acceptance and PREPARED cancellation share the intake database and
transaction lock. A fresh authenticated cancellation has a separate signed
receipt; a cancelled operation cannot be accepted before reconciliation.
An accepted operation cannot be cancelled by that PREPARED-only primitive.
The isolated execution test uses one fixed journal for cancellation, backup
and separately authorized restore.

This primitive is not a complete provider. Its plan and issuer pins must
come from the actual fixed, qualified installed composition, never from
operator input or the old audit approval. The fixture implementation is
not deployment-wide coordination over arbitrary journal paths. Actual
terminal lifecycle receipts and service control remain unqualified.
Do not expose its authorization method as an HTTP route or
operator CLI, install it in R4, or admit an actual operation until all
these boundaries have been implemented and verified.

### Installer reference execution and detached topology

The fixture-only r4-installer-reference-custodian.mjs implements an actual
encrypted archive of nineteen installer-owned reference slots and one
public-identity section. It consumes the signed intake acceptance, verifies
the archive binding, requires separately accepted restore into a reserved
private target, and checks TLS key/certificate pairs, JWT public identity,
signed V1 policy, HEP trust and authenticated section bytes. The integration
test exercises separate workers exiting after publication but before receipt,
then resumes the same operation without replacing the archive or target.
The source and detached TLS fixture processes prove the original public
identities by actual connections. All identities and materials are synthetic;
the test has no production admission, full-volume recovery, clinical
readback or runnable restored configuration. Temporary fixtures are removed.

The read-only r4_detached_compose_review.py compiles the actual installed
R4 Compose metadata into a fixed seven-volume target topology and checks
it with Docker Compose without resolving env files. It removes published
ports and database initialization binds, rebinds all permitted private
references, and rejects source mounts. It also checks nineteen fixed source
reference slots by metadata only, the proposed canonical production journal
location and a conservative disk-space planning budget. No runtime file
contents or Keychain material are captured by this review. The actual peak,
production journal provisioning and full cold lifecycle remain unverified.
The detached Owner transport must be qualified against the detached Core
and must never reuse the daily host loopback destination. A successful
configuration review is not an installation or permission to start services.

### Original enrollment reference and fixture material application

The development-only `r4-original-enrollment-vault.mjs` adapter opens the
exact original enrollment vault-only envelope format inside a supplied
custodian, returns a vault object and rejects a wrong passphrase, altered
authentication tag, noncanonical encodings and other envelope types. It
does not access the filesystem, Keychain, current Owner database or any
installed reference on its own. The original synthetic enrollment-format
envelope was opened and proved against the original synthetic Owner
signer and MFA. A metadata-only check of the installed historical
reference is not proof that the actual operator can open it.

The fixture custodian now binds the material application code to its
provider digest and permits atomic application of an admitted restored
reference set. Application reauthenticates the sealed sections and
compares the exact material set on repeat readback. The fixed fixture
application rejects unknown environment fields and mismatched machine
credentials, remaps the Owner paths, and leaves namespace pinning to the
independently verified target. It does not import a source network
namespace, enable AI, install trust, create a signer or renew V1.
The actual C6 service/HTTP implementation in the isolated Node runtime
proved the restored synthetic original signer and sent a real registration
prebinding request through the qualified HTTPS gateway to the actual
Core image. This launcher is fixture-only and not the production CLI.
The actual seven-service images were started with fresh nonclinical
static baseline databases, not the daily R4 databases. Approval,
clinical business readback and the installed desktop entry were not
qualified by this test.

The separate `r4_fixture_physical_archive.mjs` rehearsal is restricted
to the temporary fixture root, fixed test-owned Docker names and labels.
It is not an alternative production admission route. Its physical-volume
exercise uses only generated test data and is distinct from the prior
signed reference-only backup and restore operations. Any successful
physical receipt must separately identify the cold archive, source
resumption and independently restored target; it cannot be promoted to
an actual R4 recovery point. The installed pair of LaunchAgents and
production authorization/step-receipt composition still require
qualification before exposing any production operation.

The third physical rehearsal completed with exit 0: seven synthetic
physical volumes, seventeen applied runtime material files, separately
sealed Owner state/vault, a 449272502-byte encrypted archive, receipt
loss (exit 73) followed by authenticated readback, source restart,
independent target start, four persisted file markers and the same
registration request/tenant idempotency readback (HTTP 201).
The first two rehearsals failed with an empty archive section; attaching
a bounded PassThrough immediately to the child stdout resolved the
small-stream race. The physical operation is a fixture-only operation,
not a production separately authorized backup/restore ledger. Both
fixture stacks were cleaned up. Sampled minimum free space was
38792220672 host bytes and 25139613696 VM bytes, not a certified peak
measurement for the real R4 data. These results do not authorize actual
R4 capture, a daily service stop, clinical writes or replacement.

Before exposing the local operator action, implement and verify the
missing custodian APIs above. Verify the actual Owner/stack host
lifecycle, seven-service clean cold barrier, no alternate writers,
space peak, source restoration and all sealed-reference restoration
inside the allowed independent target. A complete capture alone is
not an independently restored recovery point. No operator MFA should
be solicited until the real entry and target are ready.
