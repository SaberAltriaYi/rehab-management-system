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
