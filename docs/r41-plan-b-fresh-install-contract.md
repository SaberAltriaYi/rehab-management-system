# R4.1 — Plan B fresh installation

Plan B supersedes the retained-data upgrade and old R4 identity recovery
route for Mac1. Do not reopen that engineering task. It does not waive
fresh installation, authorization, clinical acceptance or protection of
new business data. No existing release checker is modified.

## Current material stage

The pinned C7 kit (manifest SHA-256
`fa6d7659d54470710f50c448f35df1b67da970afa2812e5707337269e7f14ec0`)
is the parent image/Owner/application selection. Its prior 143-file and
45-test evidence remains valid in its original scope. The input staging
tool `desktop/scripts/r41_fresh_install_inputs.py` independently verifies
that kit, validates the 50 Core source checksums and copies the HEP
V001–V003 initialization bytes and version pins to a separate directory.
It supports exact readback on a retry, rejects a conflicting destination
and never publishes an incomplete Core artifact as a completed install.
Exit 3 denotes successfully staged inputs with installation still blocked.
The stage is not a runtime payload; the C7 runtime identifier is unchanged.

The proposed new review project is
`rehab-r41-fresh-review-20261202`, and the proposed daily project is
`rehab-r41-fresh-20261202`. Their runtime roots, protected roots, named
volumes and new identities are disjoint. The review plan has no host
published ports; daily bindings remain the original loopback-only ports.
These plans are not runnable Compose files, trust decisions or authorization.

## Missing input and accountable maintenance role

### Post-C11 continuation source (not a new qualified candidate)

Core import reconciliation now has a real read-only diagnostic path in
`r41_core_readback.py`, wired through the existing continuation driver.
For a previous recorded import intent and an uncertain or failed
authority observation, it rechecks the existing locked resource
ownership, records the actual target's observed container state, and,
when that target is running with the operation-bound private client
configuration, attempts the original fixed read-only schema qualification.
It never creates a database, changes data, reads patient record contents,
invokes an importer, promotes the stage to DONE, or declares a retry
authorized. An absent container does not prove an empty volume; even
matching structure is not proof of the original import invocation's
outcome. In-progress observations still wait. Once an application
intent exists, the empty-database predicate is no longer used.
The production driver requires authoritative reconciliation instead of
automatically replaying Core import. The client config is confined to
the new runtime, regular single-link private file, pinned bytes and
only user/password options. Native MySQL uses the fixed read-only
transaction, exclusive defaults file, no login paths, no local infile,
and no reconnect; the target and client binding are checked before
and after the read. The actual pinned MySQL 8.4.10 client accepts the
additional options; no Core server or import has been executed.

Application configuration now follows the native V2 policy readers'
sibling-directory and checkpoint contract: read-only
`v2-policy-authority` and `v2-policy-peers` are exposed beside the
policy directory. The peer tree contains exactly owner/core/hep/motion.
Each backend's own peer directory is separately mounted writable at
`/run/r41-v2-state`, with `checkpoint.json` as the state filename.
This provides the same file to the local reader and the other peers'
read-only view, rather than independent unobservable state files.
Only the legitimate coordinator may publish commands, heads or
genesis. Initial directories must be empty (an empty commands.v2
directory is allowed); no preexisting authority head is adopted.

The private configuration check also performs actual local native
Node crypto verification of the supplied V1 Ed25519 exact-byte
signature, restrictive FROZEN mode and valid policy window, V2 public
key type, and TLS CA/leaf validity, signature, localhost identities and
leaf key matching. It issues no signatures, credentials or certificates,
and does not install trust. A self-consistent key/signature is not
independent provenance or an installation/maintenance grant. The
formal configuration provider must still supply and authorize the
actual deployment-bound material. The host Node path, conservative
certificate/client formats, and expiring V1 policy require validation
against that provider and final package; renewal/rebinding on expiry
is not implemented. Only the missing-material rejection was exercised
with native crypto on Mac1. No genuine production signed inputs are
available for a positive integration test. All creation/start/genesis
checks remain in force.

The installer now also implements native **stopped** application
container creation through `prepare_application_resources()` and the
original `resource()` helper. It is dispatched in the same continuation
driver only on the formal authority's operation-bound
`READY_FOR_NATIVE_CREATE` observation after real Core import and
readback. It is not a new CLI action or a license/signing mechanism.
The generic helper still refuses arbitrary extended create commands,
Core DB creation/import, and unknown resources. No real Core executor
has become available.

The private configuration input layout is a new implementation
contract, not an assertion that an existing provider supplies it:
`<new-runtime>/application-config/` contains the actual TLS
CA/leaf/key, the full approved Staff nginx configuration, V1
policy/signature/public key, Core JWT key, HEP truststore, V2 public key,
initial V2 policy/authority directories and empty separate peer
checkpoint directories, and private core/hep/motion env files. The actual
formal provider must validate provenance, legitimate signatures,
identity and the full runtime configuration, then supply an
operation/request-bound `rehab.r41.application-config/1` observation
with deployment and exact immutable file pins. This code never
generates those credentials, signatures, configuration receipts or
admission observations. The fixed V2 mount paths and conservative
environment allowlists require validation with the actual provider and
the same final installed candidate; they are not live-qualified.

The installer checks the material inventory, private file scopes,
fixed gate/AI/routing/bridge environment conditions, storage receipts
and exact target before creating. It publishes the complete intended
application resource set before any create, compiles only native
`docker create` arguments, verifies actual IDs, mounts, native
entrypoints and environment, and reconciles a lost create response
without restarting or re-creating an existing container. Staff uses
the internal server alias confirmed by the C11 image's pinned nginx
configuration. Core/HEP/Motion use Staff's exact namespace and
the pre-created volume slots. No host port or entrypoint override.
On a failed or uncertain creation, the operation retains its intents
and verified receipts for reconciliation. The generic cleanup remains
blocked until the formal authority reconciles any extended resources;
no automatic destructive rollback is introduced. A completed creation
returns PREPARED_STOPPED, not DONE or authorization to start. Prior to
native startup the fixed creation configuration and actual container
environment are checked again; the existing independent startup
authorization remains required.

Targeted stopped-resource testing additionally invokes the actual
Staff create-command compiler, with the source-pinned C11 nginx
configuration and an empty TLS directory in a disposable TEST-only
namespace. It verifies the real created container's environment and
the original journal recovery, without calling the formal creation
admission, starting any process, fabricating signatures, or using
an actual installation target. The other stopped fixtures retain their
prior metadata-only scope. This does not establish that the complete
real private configuration or all four production create operations
are qualified.

The original installer now admits read-only topology observations of
declared extended resources in its existing locked operation journal.
`check_host`, `check_resources` and the native container verifier
check fixed service names, operation/manifest labels, actual resource
IDs and creation receipts, exact images and native entrypoints, volume
consumers, direct internal-network membership or the exact Staff
namespace, private bind sources and declared mount destinations/modes.
Unknown names and resources carrying the operation label are refused.
After a lost create response, only the exact matching observed container
identity is recorded; no database import or stage completion is inferred.
The generic `resource()` helper refuses caller-supplied extended
create commands; only the internal fixed application creation path
described above can create the declared app containers. Cleanup refuses
a continuation/extended-resource journal pending formal reconciliation.

`continue_install()` now binds the existing native Core readback and
application lifecycle methods in the existing stage driver. Native Core
readback runs only after an independently observed completed import.
Once application intent exists, the formal authority must reconcile the
pre-application readback with current identity instead of rerunning the
empty-database predicate. Native application start is dispatched only
after the formal authority reports READY_FOR_NATIVE_START and the
existing lifecycle's own authorization and topology checks succeed.
No production provider for import, resource provisioning, signed
startup material or identity has been introduced; the unbound authority
still blocks the actual production CLI. These are conditional source
connections, not a live installed application.

The focused live test `test_r41_resource_ownership_live.py --c11-kit
<immutable C11 kit>` uses the original installer open/lock/resource/
check_resources/continue_install methods with a separate TEST-only
namespace and real native Docker metadata. It creates only stopped
Staff, MySQL and Core fixtures, disposable volumes and an internal
network, with no SQL, bootstrap file, app start, signature, credential
or authority grant. The test-only input selector is not shipped or
accepted by the installation CLI. All test resources are removed by
their exact identities. It qualifies the ownership and lost-receipt
paths, not actual import or application startup.

The application stage also has a native lifecycle implementation
`desktop/scripts/r41_application_runtime.py` and the installer method
`start_prepared_applications(authority, request)`. It consumes an
already provisioned, approved review deployment; the separate native
creation step above creates stopped containers, not credentials,
listeners, or signed material.
It checks real image identity and native entrypoints, exact container
receipts, review-only network, shared Staff namespace, no published
ports or added privileges, volume slots and private bind paths. It
preserves both V1 entrypoint requirements and V2 admission, with AI
disabled. After the formal authority revalidates the real database
outcomes, license and complete startup configuration, it persists a
per-service intent and calls only native `docker start <exact-id>`.
Staff, Core, HEP and Motion proceed in order after native health and
loopback readback; an already running service is not started again.
Unknown start outcomes require explicit reconciliation by the same
authority. Application startup evidence is pre-genesis only:
Staff TLS validation and each backend's local V2 FROZEN, untrusted,
revision-zero state. It does not establish authorization or login.

The existing C11 package is unchanged. The production authority and
the provisioner for Core and application resources, the corresponding
expanded resource-ownership/recovery checks in the original installer,
and the V1/V2 signed startup material are still absent. Native image
metadata on Mac1 confirms all three backend entrypoints require signed
V1 material. No entrypoint override or signing fallback is introduced.
The startup function is an internal source method, not a new public
start command; no production call or successful application startup
has occurred. Local V2 state after genesis requires separate native
reconciliation, not re-running this pre-genesis stage.

The Core readback stage now has a concrete read-only implementation in
`desktop/scripts/r41_core_readback.py` and the installer method
`read_core_database()`. It uses the project's native MySQL client
configuration convention and a fixed transaction of SELECT statements,
not arbitrary SQL or a migration. It confines access to the exact new
review project, pinned image, operation-owned container/volume/network
receipts and a private, digest-pinned read-only client configuration.
The official import adapter must first provide those actual resources,
the trusted client configuration, and its independently observed import
outcome. No old DB, new credential or authorization is accessed here.
It checks the actual identity, all 50 version/checksum/path tuples, the
19 baseline flags, the existing builder's 1/0/1 sanitized aggregate,
11 required primary/unique indexes including column ordering and absence
of prefix truncation, and seven required business columns. This is a
pre-application structural readback only, not complete schema proof,
an actual administrator login denial or clinical write acceptance.
The production continuation still has no bound import adapter, so
the new readback method has not run on an actual Core database.
After applications start, an eventual authority must reconcile the
original pre-application receipt with current resource identity, not
expect a used database to remain empty or rerun initialization.

The continuation source integrates a new `continue-install` action with
the existing private review journal. C11's built kit remains immutable.
The successor builder is reserved for new payload bytes; no successor
kit is necessary merely to record unbound adapter work.

The sequence is Core import, authenticated Core readback, application
startup, native local Owner enrollment, then V2 genesis. Each stage
receives the operation and candidate binding, fixed delivery and
preparation receipt digests, the prior stage receipt, and a deterministic
request identity. The Core import request additionally carries the
verified private delivery path and independent pins for `rehab_core`.
Intent is persisted before dispatch; an exception leaves an unknown
outcome. Every continuation must consult the authority before retrying;
lost responses do not trigger a new import. A subsequent stage is
admitted only after an independently observed completion of the preceding
stage. Owner/V2 are not automatically dispatched; only an actual
authority observation of a ready local enrollment entry can request
local authentication. A missing or changed completed receipt fails
closed. Preparation and generic HEP-only cleanup refuse outstanding
continuation intents.

**Production adapter status:** `UnboundAuthority` does not execute
anything. This is a tested orchestration implementation, not completed
integration to authorized executors. No command, plugin path, receipt
boolean, or external JSON can substitute for authority. Inert test
doubles only exercise sequencing and durable recovery, not database,
service or identity behavior.

| Step | Existing interface and missing requirement |
| --- | --- |
| Core import | C11 receive-core contract verifies bytes, not import authority. Desktop installers' bootstrap step includes the prior refused migration; no approved fresh import adapter exists. Need an allowed artifact and scoped executor with genuine outcome/readback. |
| Core readback | Fixed read-only query implementation is present; needs an independently observed import and authenticated access to the exact new Core DB/volume. No live Core review database exists. Actual login denial and full schema qualification remain pending. |
| Applications | Fixed-target native startup and readback implementation is present, but unbound. Need the formal provisioner/authority, V1/V2 signed compatibility material, expanded resource/recovery verification and real database outcomes. The old Rust launcher calls `upgrade_database` and is not a substitute. |
| Owner | `desktop/license-control/cli.mjs bootstrap` is native local interactive enrollment; `serve` and `/owner/console` are the subsequent login entry. Need a verified new deployment, private identity/configuration and local enrollment readback. No credential capture or automatic bootstrap. |
| V2 | `desktop/license-control/maintenance-v2-control.mjs initialize --config` explicitly refuses with V2_GENESIS_REQUIRES_VERIFIED_INSTALLATION_PLAN. The console does not provide a replacement genesis authority. Need the authorized installer-bound plan and native strong-auth path. Guard unchanged. |

The above are missing supported integration interfaces and evidence, not
a request for broader Docker permissions or generic administrative
access. Neither additional privileges nor an arbitrary command adapter
would resolve the existing safety refusal. First complete independent
registration/approval/login review; only then qualify daily takeover and
request actual institution-leader authentication.

### C11 durable Core intake (current partial candidate)

C11 adds an installation-independent `stage-core` action. It validates
the exact candidate and separate bootstrap/receipt pins, checks the five
required files using the existing receipt contract, and retains a private,
byte-verified copy under
`~/my-project/rehab-runtime/rehab-r41-core-delivery/<receipt-sha256>`.
No review containers or volumes are created by this action. The copy is
published atomically and checked again on reuse. The existing
`receive-core` action binds the staged copy to a real review operation.
This is not a publisher signature, an import permit, or a verified
installation plan. No SQL is executed by either action.

After legitimate delivery, use the package entry:

```sh
python3 -B "$KIT/installer/r41_fresh_install.py" stage-core \
  --kit "$KIT" --manifest-sha256 "$INDEPENDENT_MANIFEST_SHA" --mode review \
  --core-delivery "$DELIVERY" --core-bootstrap-sha256 "$BOOTSTRAP_SHA" \
  --core-receipt-sha256 "$RECEIPT_SHA"
```

Exit 3 denotes materials staged but not authorized to import. Once an
approved import path and real deployment are available, bind the staged
directory with the existing `receive-core` action. The current candidate
still has no approved Core import executor or verified V2 genesis plan.
The native V2 guard remains unchanged. C10 HEP database evidence is
retained for the unchanged HEP implementation and image, not claimed as a
new C11 full installation.

The accountable build source is this repository's `Desktop installers`
workflow, ID 324256637, at Core e81e9ccaa9748c4b2c7874ba31acf8595df21c6e.
Its bootstrap step is within prepare-runtime and follows L3 and reviewed
306-case MVP release gates. No independently callable bootstrap-only job
was found; no matching existing artifact was found. It would execute the
previously refused 047 migration path. Do not dispatch this workflow or
substitute a builder to evade the refusal. No independent maintainer was
identified. CORE-FRESH-001-050 is a project build/safety-review gap;
the original safety decision must be addressed through an applicable
formal review, not repeated execution. The support contact is an inquiry
route, not a confirmed approval mechanism.

### C10 HEP database qualification (current candidate)

C10 replaces C8 for the independent installation phase, not for daily
use. The packaged entry creates the review-only HEP database using the
original MySQL 8.4.10 entrypoint and exact V001–V003 SQL. Native entrypoint
logs show each script executed once. Authenticated TCP readback verifies
rehab_hep, 26 empty tables, 26 primary keys, 16 unique constraints, and two
enforced CHECK constraints. Restart through the same operation retained
the same container, volume, server UUID and complete receipt. The review
operation was then cleaned; no application or clinical record was created.
The earlier C9 check comparison failed on MySQL's literal rendering;
C10 accepts the exact known rendering without changing case or SQL.

The C10 `receive-core` entry accepts a separate maintainer delivery
directory containing `desktop-bootstrap.sql`, `maintainer-receipt.json`,
`build.log`, `import.log`, and `schema-verification.json`. The receipt
schema is `rehab.r41.core-maintainer-delivery/1`; the fields and
attachment digest names are defined by
`desktop/scripts/r41_core_bootstrap_intake.py`. Supply the bootstrap and
receipt SHA-256 pins independently from the authorized maintainer.
The intake checks source revision, manifest, attachment identities and
metadata, then binds the receipt to the actual review operation and
candidate. It does not confer import or genesis authority. Four
metadata-only rejection tests from byte-identical C9 are retained;
positive receipt, provenance authentication, actual Core import and
database readback remain unverified. There is no approved Core import
executor in C10. The service startup and Owner admission flags remain
false; no V2 guard is changed.

After an authorized delivery arrives, create a fresh review operation
with the verified C10 or reconciled successor, then use the packaged
`receive-core --core-delivery <absolute-directory>
--core-bootstrap-sha256 <independent-pin>
--core-receipt-sha256 <independent-pin>` action with the same kit,
manifest pin and review mode. Do not repeat the completed HEP-only
qualification just to generate evidence. Actual import must wait for the
authorized implementation and provenance qualification. The original
denied migration execution must not be retried.

### C8 executed preparation entry

C8 supersedes C7 as the local preparation-phase kit only. All application
images and Owner runtime bytes are unchanged. Build using
`desktop/scripts/r41_build_fresh_candidate.py` with the independently
pinned C7 and staged input directory. Its installed entry is
`installer/r41_fresh_install.py` within C8. Use:

```sh
python3 -B "$KIT/installer/r41_fresh_install.py" prepare \
  --kit "$KIT" --manifest-sha256 "$INDEPENDENT_MANIFEST_SHA" --mode review
```

The entry verifies the actual kit, the exact three executed Python source
files and the staged input pin. It creates only the fixed review directory,
seven new named volumes, one internal network and a password-protected
Redis container. Intent is durable before creation; a process exit after
creation can be reconciled against the exact operation and candidate
labels. The local journal has a process-owned exclusive lock. Foreign
resources, different candidates, image drift, unexpected mounts and
published ports fail closed. Host free space is checked before creation;
VM free space is observed from the isolated Redis after startup. This is
not a full installation peak qualification. The entry does not initialize
either database, bootstrap Owner, generate service identities, install
desktop entries, or authorize genesis.

Exit 3 means `BLOCKED_DATABASE_INPUT`, not successful installation.
Actual C8 qualification exercised exit 73 after a volume create, restart
and reconciliation to the same operation, authenticated Redis PONG,
unauthenticated NOAUTH, stop/restart with unchanged resource receipts and
scope-limited cleanup. `status` inspects the existing operation.
`cleanup` removes only the matching review resources and its generated
configuration; the journal and staged HEP input bytes remain. Explicit
`--new-review-operation` is restricted to a verified closed review,
archiving its journal before starting a distinct operation. The
`--review-interrupt-after-create` flag is solely for review qualification.
Daily prepare fails before any target mutation. No new maintenance signing
capability is exposed. Missing full bootstrap is still the blocking input.

The Core database/build maintainer must supply the supported full,
sanitized `desktop-bootstrap.sql` artifact for 001–050, from the
C7 Core build revision (or an explicitly reconciled successor). The
artifact needs its independently verified SHA-256, builder/source and
manifest digests, original successful build/import results and actual
schema/constraint and ledger verification. The official sanitized builder
requires exactly one non-active bootstrap administrator, zero patients,
all 50 history rows and 19 baseline rows. A comment, a hash alone,
handwritten SQL, a 046 dump plus appended migrations, or a fabricated
history record cannot substitute. Previously denied migration and
clinical-fixture execution must not be retried via this route.

The stage can accept a separately supplied approved bootstrap file and
digest for metadata comparison. It does not authorize importing the file
or attest its safety. In particular, no stage result can satisfy the
original maintenance CLI's `V2_GENESIS_REQUIRES_VERIFIED_INSTALLATION_PLAN`
guard. Once the maintainer delivers the legitimate artifact, the
installation maintainer must implement and qualify the new installation
entry with immutable target identity, live empty-database and volume
readback, actual application configuration, new local Owner enrollment
and native strong authentication, and independently verified genesis
admission. On failure or interruption the installer must retain the exact
target and completed steps, never repeat initialization or broaden trust.
Do not enable the coordinator's initialization capability from a JSON
boolean, a stage receipt, or the absence of an authority file.

## Route-specific acceptance

| Original gate | Fresh-install requirement |
| --- | --- |
| source_integration | Exact final installer, images, Owner, engine and source mapping |
| database_migration | Real clean import, ledger 001–050 and V001–V003, schema/constraints and application write/read |
| tenant_permission | Two new synthetic organizations, actual one-approval/activation/employee roles and isolation |
| biomechanics_contract | Actual installed topology, authenticated engine trial association and supported OpenCap workflow |
| clinical_report_b | Actual six-assessment and signed/locked/downloaded report acceptance |
| patient_identity | Authorized new patient creation, tenant association and identity isolation |
| e2e_synthetic | Actual desktop/browser registration, assessment, prescription, HEP feedback/dedup, reassessment and report |
| security_license | New Owner enrollment/MFA, genuine license, V2 admission and recovery, private network boundary, AI off |
| desktop_restore_upgrade | Actual fresh installer, restart, version, new-version backup and independent readback of a newly created synthetic patient and report |

Only old data migration, old identity recovery and old-data rollback
subitems are not applicable. None of the nine whole gates becomes passed
as a result of the route change. Do not delete the old deployment before
the same new package has completed actual independent installation and
the required business admission. Preserve the original evidence and all
other deployments.
