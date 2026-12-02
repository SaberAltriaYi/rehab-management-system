"""Plan B: stage immutable installation inputs, not credentials or services.

The existing full-bootstrap builder is deliberately NOT invoked. The Core
maintainer must provide an independently verified, complete sanitized
artifact. No SQL is executed by this module. A staged input bundle is not
a verified installation, a V2 genesis authorization, or permission to
delete an old deployment.
"""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import re
import shutil
import tempfile

from r41_stage_kit import check, member, sha256, verify_kit, SERVICES, HEX

SCHEMA = "rehab.r41.fresh-inputs/1"
OLD = "rehab-r8-r4-clean-20261127"
NEW = {
    "review": "rehab-r41-fresh-review-20261202",
    "daily": "rehab-r41-fresh-20261202",
}
CORE = "install-sources/core/"
HEP = "install-sources/hep/db/migrations/"
HEP_NAMES = (
    "V001__hep_core.sql",
    "V002__hep_notifications.sql",
    "V003__hep_rule_a_tenant_registry.sql",
)
SLOTS = {
    "core": (("core-files", "/app/data/rehab"), ("core-logs", "/app/logs")),
    "core-db": (("core-db", "/var/lib/mysql"),),
    "hep": (("hep-media", "/app/media"),),
    "hep-db": (("hep-db", "/var/lib/mysql"),),
    "motion": (("motion-data", "/data"),),
    "redis": (("redis", "/data"),),
    "staff": (),
}
MAX_BOOTSTRAP = 64 * 1024 * 1024


def ledger(kit):
    p = member(kit, CORE + "deploy/internal/migrations.manifest")
    rows = []
    for line in p.read_text().splitlines():
        if not line or line.startswith("#"):
            continue
        version, checksum, name, _ = line.split("|", 3)
        allowed_baseline = {"013": "deploy/internal/disable-ai.sql",
                            "014": "deploy/internal/internal-hardening.sql",
                            "015": "deploy/internal/clean-demo-rehab-data.sql"}
        check((re.fullmatch(r"sql/mysql/[A-Za-z0-9._-]+\.sql", name)
               or allowed_baseline.get(version) == name)
              and ".." not in name and HEX.fullmatch(checksum),
              "FRESH_MIGRATION_MANIFEST_INVALID")
        check(sha256(member(kit, CORE + name)) == checksum,
              "FRESH_MIGRATION_SOURCE_MISMATCH")
        rows.append((version, checksum, name))
    check([v for v, _, _ in rows] == [f"{i:03d}" for i in range(1, 51)],
          "FRESH_MIGRATION_LEDGER_INCOMPLETE")
    return rows, sha256(p)


def bootstrap_metadata(path, expected_sha, rows):
    """Check only supplied artifact metadata and its existing history tuples.

    No rewrite, generation, SQL execution, or assertion that the SQL is
    safe merely because its comment/ledger matches. The independent digest
    must come from the authorized maintainer's approved build receipt.
    """
    check(path.is_absolute() and path.resolve() == path and path.is_file()
          and not path.is_symlink() and 0 < path.stat().st_size <= MAX_BOOTSTRAP,
          "FRESH_BOOTSTRAP_FILE_INVALID")
    check(HEX.fullmatch(expected_sha) and sha256(path) == expected_sha,
          "FRESH_BOOTSTRAP_PIN_MISMATCH")
    raw = path.read_bytes()
    header = raw[:400].decode("utf-8", errors="replace")
    check("不包含患者、演示账号或云端密钥" in header
          and "增量迁移 020-050" in header and "合成升级测试专用" not in header,
          "FRESH_BOOTSTRAP_HEADER_INCOMPLETE")
    statements = re.findall(rb"INSERT INTO `?internal_schema_history`?[^;]+;", raw)
    # mysqldump's history includes version, sha256 and source path in order.
    observed = []
    for stmt in statements:
        observed += [(a.decode(), b.decode(), c.decode()) for a, b, c in
                     re.findall(rb"\('([0-9]{3})','([a-f0-9]{64})','((?:sql/mysql|deploy/internal)/[A-Za-z0-9._-]+\.sql)'", stmt)]
    check(observed == rows, "FRESH_BOOTSTRAP_LEDGER_MISMATCH")
    return {"sha256": expected_sha, "bytes": len(raw), "ledgerRange": "001-050",
            "sourceChecksumMatch": True, "actualImportVerified": False}


def target_plan(mode, home, manifest, pin, images):
    project = NEW[mode]
    root = home / "my-project/rehab-runtime" / project
    protected = home / "Library/Application Support/RehabSecureBackup" / project
    check(root.is_absolute() and OLD not in str(root) and OLD not in str(protected),
          "FRESH_TARGET_OLD_DEPLOYMENT")
    return {
        "mode": mode, "project": project, "runtime": str(root),
        "protectedRoot": str(protected),
        "candidateId": manifest["candidateId"], "manifestSha256": pin,
        "databaseNames": {"core": "rehab_core", "hep": "rehab_hep"},
        "images": {s: images[s] for s in SERVICES},
        "platforms": manifest["installKit"]["selectedImagePlatforms"],
        "volumeSlots": [{"service": s, "name": project + "_" + slot,
                         "destination": dest, "external": False}
                        for s, slots in SLOTS.items() for slot, dest in slots],
        "network": {"name": project + "_default", "internal": mode == "review"},
        "namespace": {s: "service:staff" for s in ("core", "hep", "motion")},
        "publishedPorts": [] if mode == "review" else [
            "127.0.0.1:18443:443", "127.0.0.1:5191:8444", "127.0.0.1:8806:8445"],
        "owner": {"entrypoint": "owner-runtime/owner/cli.mjs",
                  "bootstrap": "interactive-local-only", "port": 9444,
                  "hostPublished": mode == "daily",
                  "bind": "127.0.0.1", "freshIdentityRequired": True,
                  "reuseOldKeychain": False},
        "startOrder": ["core-db", "hep-db", "redis", "staff", "core", "hep", "motion", "owner"],
        "maintenance": {"initialMode": "FROZEN", "verifiedGenesisRequired": True,
                        "genesisAuthorized": False, "normalAuthorized": False},
        "aiEnabled": False, "installationAuthorized": False,
        "installationVerified": False, "releaseReady": False,
    }


def write_json(path, value):
    with path.open("x", encoding="utf-8") as f:
        json.dump(value, f, ensure_ascii=False, indent=2, sort_keys=True)
        f.write("\n")
        f.flush()
        os.fsync(f.fileno())


def stage_inputs(kit, pin, destination, bootstrap=None, bootstrap_pin=None):
    """Publish exact non-secret inputs atomically; reuse identical prior stage.

    The historical kit is never changed. This stage intentionally has no
    installation command, runtime secrets, or executable Compose model.
    """
    manifest, _ = verify_kit(kit, pin)
    images = json.loads(member(kit, "image-map.json").read_text())
    rows, manifest_sha = ledger(kit)
    hep = {n: sha256(member(kit, HEP + n)) for n in HEP_NAMES}
    check(set(p.name for p in (kit / HEP).iterdir()) == set(HEP_NAMES),
          "FRESH_HEP_MIGRATION_SET")
    check((bootstrap is None) == (bootstrap_pin is None), "FRESH_BOOTSTRAP_PIN_REQUIRED")
    boot = bootstrap_metadata(bootstrap, bootstrap_pin, rows) if bootstrap else None
    record = {"schema": SCHEMA, "route": "B_FRESH_INSTALL",
              "parentCandidate": manifest["candidateId"], "parentManifestSha256": pin,
              "parentKit": str(kit), "coreManifestSha256": manifest_sha,
              "coreSourceCount": len(rows), "coreBootstrap": boot,
              "hepMigrationSha256": hep,
              "targets": {m: target_plan(m, Path.home(), manifest, pin, images) for m in NEW},
              "blocked": (["AUTHORIZED_FULL_CORE_BOOTSTRAP_REQUIRED"] if boot is None else []) +
                         ["ACTUAL_EMPTY_DATABASE_IMPORT_REQUIRED", "PRODUCTION_INSTALLER_REQUIRED",
                          "VERIFIED_V2_GENESIS_INSTALLATION_PLAN_REQUIRED",
                          "NEW_DATA_RECOVERY_AND_BUSINESS_ACCEPTANCE_REQUIRED"],
              "oldDataMigrationRequired": False, "oldIdentityRestoreRequired": False,
              "oldDataRollbackRequired": False, "installReady": False,
              "productionDeletionAuthorizedByStage": False}
    check(destination.is_absolute() and destination.parent.resolve() == destination.parent
          and destination.parent.is_dir() and OLD not in str(destination)
          and destination != kit and not destination.is_relative_to(kit),
          "FRESH_STAGE_DESTINATION_SCOPE")
    source_files = {"release-manifest.json": kit / "release-manifest.json",
                    "image-map.json": kit / "image-map.json",
                    "core-migrations.manifest": kit / CORE / "deploy/internal/migrations.manifest",
                    **{"hep-init/" + n: kit / HEP / n for n in HEP_NAMES}}
    if boot:
        source_files["core-init/001-bootstrap.sql"] = bootstrap
    record["stagedFiles"] = {n: sha256(p) for n, p in source_files.items()}
    def verify_stage(root):
        check(root.resolve() == root and root.is_dir() and not root.is_symlink(),
              "FRESH_STAGE_UNSAFE")
        check(all(not p.is_symlink() for p in root.rglob("*")), "FRESH_STAGE_SYMLINK")
        check({p.relative_to(root).as_posix() for p in root.rglob("*") if p.is_file()}
              == set(source_files) | {"fresh-inputs.json"}, "FRESH_STAGE_FILE_SET")
        check(json.loads((root / "fresh-inputs.json").read_text()) == record,
              "FRESH_STAGE_PLAN_CONFLICT")
        check(all(sha256(member(root, n)) == h for n, h in record["stagedFiles"].items()),
              "FRESH_STAGE_BYTES_CHANGED")
    if destination.exists() or destination.is_symlink():
        verify_stage(destination)
        return record, True
    with tempfile.TemporaryDirectory(prefix=".r41-fresh-inputs-", dir=destination.parent) as tmp:
        private = Path(tmp).resolve() / "payload"
        private.mkdir(mode=0o700)
        for name, src in source_files.items():
            dst = private / name
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(src, dst)
            dst.chmod(0o600)
            with dst.open("rb") as f:
                os.fsync(f.fileno())
        write_json(private / "fresh-inputs.json", record)
        verify_stage(private)
        check(not destination.exists() and not destination.is_symlink(), "FRESH_STAGE_OCCUPIED")
        private.rename(destination)
    verify_stage(destination)
    return record, False


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--kit", required=True, type=Path)
    p.add_argument("--manifest-sha256", required=True)
    p.add_argument("--destination", required=True, type=Path)
    p.add_argument("--approved-bootstrap", type=Path)
    p.add_argument("--approved-bootstrap-sha256")
    args = p.parse_args()
    os.umask(0o077)
    result, reused = stage_inputs(args.kit, args.manifest_sha256, args.destination,
                                  args.approved_bootstrap, args.approved_bootstrap_sha256)
    print(json.dumps({"staged": True, "reused": reused, "destination": str(args.destination),
                      "record": result}, ensure_ascii=False, indent=2))
    return 0 if result["installReady"] else 3


if __name__ == "__main__":
    raise SystemExit(main())
