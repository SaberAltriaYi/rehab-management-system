"""Compile the fixed R4 independent restore topology, without installing it.

Read only Compose metadata without resolving environment files. Rebind the
seven named volume slots and installer-owned bind references, remove all
published ports and initial-database scripts, and resolve the proposed
configuration through actual local Docker Compose. Never emit the config,
its environment values, command output, or a runnable deployment.
"""
from __future__ import annotations

import argparse
import copy
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess

from r4_operator_review import PROJECT, RUNTIME, PROTECTED, docker, source_inventory, require, digest

TARGET = "rehab-r41-restore-review-20261201"
TARGET_ROOT = Path.home() / "my-project/rehab-runtime" / TARGET
SERVICE_SET = {"core", "core-db", "hep", "hep-db", "motion", "redis", "staff"}
SHARED = {"core", "hep", "motion"}
VOLUME_SLOTS = {
    ("core", "/app/data/rehab"): "core-files",
    ("core", "/app/logs"): "core-logs",
    ("hep", "/app/media"): "hep-media",
    ("motion", "/data"): "motion-data",
    ("core-db", "/var/lib/mysql"): "core-db",
    ("hep-db", "/var/lib/mysql"): "hep-db",
    ("redis", "/data"): "redis",
}
TARGET_NAMES = {
    ("core", "/app/data/rehab"): TARGET + "-core-0",
    ("core", "/app/logs"): TARGET + "-core-1",
    ("hep", "/app/media"): TARGET + "-hep-0",
    ("motion", "/data"): TARGET + "-motion-0",
    ("core-db", "/var/lib/mysql"): TARGET + "-core-db-0",
    ("hep-db", "/var/lib/mysql"): TARGET + "-hep-db-0",
    ("redis", "/data"): TARGET + "-redis-0",
}
BIND_SLOTS = {
    ("core", "/run/r8-policy"): "policy",
    ("core", "/run/r8-key"): "core-key",
    ("hep", "/run/r8-policy"): "policy",
    ("hep", "/run/r8-tls"): "trust",
    ("motion", "/run/r8-policy"): "policy",
    ("redis", "/run/redis.conf"): "redis.conf",
    ("staff", "/etc/nginx/tls"): "tls",
    ("staff", "/run/r8-nginx.conf"): "nginx.conf",
    ("core-db", "/docker-entrypoint-initdb.d"): "core-init",
    ("hep-db", "/docker-entrypoint-initdb.d"): "hep-init",
}
ENV_SERVICES = {"core", "core-db", "hep", "hep-db", "motion"}
COMMON = {"image", "mem_limit", "restart", "volumes"}
FIELDS = {
    "core": COMMON | {"depends_on", "env_file", "network_mode"},
    "hep": COMMON | {"depends_on", "env_file", "network_mode"},
    "motion": COMMON | {"depends_on", "env_file", "network_mode"},
    "core-db": COMMON | {"command", "env_file", "healthcheck", "networks"},
    "hep-db": COMMON | {"command", "env_file", "healthcheck", "networks"},
    "redis": COMMON | {"command", "networks"},
    "staff": COMMON | {"command", "entrypoint", "networks", "ports"},
}
IMAGE = re.compile(r"^sha256:[a-f0-9]{64}$")
EXACT_PORTS = {("127.0.0.1", "18443", 443), ("127.0.0.1", "5191", 8444),
               ("127.0.0.1", "8806", 8445)}
REFERENCE_SLOTS = {
    "tls-ca-key": PROTECTED / "ca-private.pem",
    "tls-leaf-key": RUNTIME / "tls/server.key",
    "tls-ca-cert": RUNTIME / "tls/ca.crt",
    "tls-leaf-cert": RUNTIME / "tls/server.crt",
    "core-jwt-key": RUNTIME / "core-key/jwt.pem",
    "v1-key": PROTECTED / "maintenance-private.pem",
    "v1-public": RUNTIME / "policy/public.pem",
    "v1-policy": RUNTIME / "policy/policy.json",
    "v1-signature": RUNTIME / "policy/policy.sig",
    "hep-trust": RUNTIME / "trust/trust.p12",
    **{name + "-env": RUNTIME / (name + ".env")
       for name in ("core", "hep", "core-db", "hep-db", "motion", "owner")},
    "redis-config": RUNTIME / "redis.conf",
    "nginx-config": RUNTIME / "nginx.conf",
    "compose-config": RUNTIME / "compose.json",
}
FIXED_OPERATION_JOURNAL = PROTECTED / "r4-recovery-operations"


def private_directory(path):
    s = path.lstat()
    require(path.resolve(strict=True) == path and stat.S_ISDIR(s.st_mode) and
            s.st_uid == os.getuid() and (s.st_mode & 0o077) == 0,
            "DETACHED_PRIVATE_ROOT_REQUIRED")


def reference_metadata():
    """Fixed slot metadata only. Never open protected material or Keychain."""
    private_directory(RUNTIME)
    private_directory(PROTECTED)
    rows = {}
    for name, path in REFERENCE_SLOTS.items():
        st = path.lstat()
        require(path.resolve(strict=True) == path and stat.S_ISREG(st.st_mode) and
                st.st_uid == os.getuid() and st.st_nlink == 1 and st.st_size > 0 and
                (st.st_mode & 0o022) == 0, "DETACHED_PROTECTED_REFERENCE_METADATA")
        rows[name] = [st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns, st.st_ctime_ns, st.st_mode]
    # This canonical location is proposed for the production composition,
    # not installed or created by a review. Never choose another directory.
    if FIXED_OPERATION_JOURNAL.exists() or FIXED_OPERATION_JOURNAL.is_symlink():
        private_directory(FIXED_OPERATION_JOURNAL)
    return {"slotCount": len(rows), "slotMetadataDigest": digest(rows),
        "aggregateReferenceBytes": sum(r[2] for r in rows.values()),
        "fixedJournalPath": str(FIXED_OPERATION_JOURNAL),
        "journalExists": FIXED_OPERATION_JOURNAL.exists(),
        "contentsRead": False, "keychainRead": False}


def capacity_review(source, refs):
    # Docker's reported per-volume sizes are approximate; a real cold
    # capture and coexistence rehearsal must still prove actual peak.
    sizes = {}
    in_volumes = False
    for line in docker("system", "df", "-v").splitlines():
        if line.startswith("Local Volumes space usage:"):
            in_volumes = True
        elif in_volumes and line.endswith("space usage:"):
            break
        elif in_volumes:
            fields = line.split()
            if len(fields) == 3 and fields[0] in source["volumeNames"]:
                sizes[fields[0]] = fields[2]
    require(set(sizes) == set(source["volumeNames"]), "DETACHED_VOLUME_SIZE_METADATA")
    units = {"B": 1, "kB": 1000, "KB": 1000, "MB": 1000**2, "GB": 1000**3, "TB": 1000**4}
    total = 0
    for value in sizes.values():
        m = re.fullmatch(r"([0-9]+(?:\.[0-9]+)?)(B|kB|KB|MB|GB|TB)", value)
        require(m is not None, "DETACHED_VOLUME_SIZE_FORMAT")
        total += int(float(m[1]) * units[m[2]])
    images = {r["image"] for r in source["containers"].values()}
    image_bytes = sum(int(docker("image", "inspect", "--format", "{{.Size}}", i).strip()) for i in images)
    free = shutil.disk_usage(PROTECTED).free
    volume_budget = max(512 * 1024**2, int(total * 1.25))
    budget = 2 * image_bytes + 3 * volume_budget + 3 * refs["aggregateReferenceBytes"] + 4 * 1024**3
    # Read-only filesystem capacity through an already-running fixed service,
    # not a clinical record, DB query, credential, or new container.
    vm_df = docker("exec", source["containers"]["redis"]["id"], "df", "-Pk", "/data").splitlines()
    parts = vm_df[-1].split()
    require(len(parts) >= 6 and parts[-3].isdigit(), "DETACHED_VM_FREE_METADATA")
    return {"hostFreeBytes": free, "sourceVolumeReportedSizes": sizes,
        "approximateSourceVolumeBytes": total, "oldImageDisplayedBytes": image_bytes,
        "planningBudgetBytes": budget, "planningRemainingBytes": free - budget,
        "dockerVmAvailableBytes": int(parts[-3]) * 1024, "actualPeakVerified": False,
        "productionAdmitted": False}


def target_slots(plan):
    require(plan.get("project") == TARGET and plan.get("networkInternal") is True
            and plan.get("publishedPorts") == [] and plan.get("hostBindings") == []
            and plan.get("externalDeliveryEnabled") is False, "DETACHED_PLAN_SCOPE")
    rows = plan["volumes"]
    by_slot = {(r["service"], r["destination"]): r for r in rows}
    require(len(rows) == len(by_slot) == 7 and set(by_slot) == set(VOLUME_SLOTS),
            "DETACHED_PLAN_VOLUME_SLOTS")
    names = {k: r["name"] for k, r in by_slot.items()}
    require(names == TARGET_NAMES and all(r["external"] is False for r in rows),
            "DETACHED_PLAN_VOLUME_NAMES")
    return names


def compile_restore_model(model, target_plan, source_images):
    """Pure transform. Returned data remains inside the local custodian.

    This model is not an approved runnable configuration: the restored
    material, physical volumes and detached Owner connection are still required.
    """
    require(set(model) == {"name", "networks", "services", "volumes"} and
            model["name"] == PROJECT and set(model["services"]) == SERVICE_SET and
            set(source_images) == SERVICE_SET, "DETACHED_SOURCE_MODEL_SCOPE")
    require(model["networks"] == {"default": {"name": PROJECT + "_default"}},
            "DETACHED_SOURCE_NETWORK")
    require(set(model["volumes"]) == set(VOLUME_SLOTS.values()) and all(
        value == {"name": PROJECT + "_" + key} for key, value in model["volumes"].items()),
        "DETACHED_SOURCE_VOLUMES")
    names = target_slots(target_plan)
    out = {"name": TARGET, "services": {}, "networks": {
        "default": {"name": TARGET + "-internal", "internal": True}},
        "volumes": {VOLUME_SLOTS[k]: {"name": name} for k, name in names.items()}}
    seen_volumes, seen_binds = set(), set()
    for service, spec in model["services"].items():
        require(set(spec) == FIELDS[service], "DETACHED_UNEXPECTED_SERVICE_FIELD")
        require(IMAGE.fullmatch(spec["image"]) and spec["image"] == source_images[service],
                "DETACHED_SOURCE_IMAGE_DRIFT")
        require(spec["restart"] == "unless-stopped", "DETACHED_SOURCE_RESTART_DRIFT")
        result = {k: copy.deepcopy(v) for k, v in spec.items()
                  if k not in {"ports", "volumes", "env_file", "restart"}}
        result["restart"] = "no"
        result["pull_policy"] = "never"
        if service in SHARED:
            require(spec["network_mode"] == "service:staff", "DETACHED_SOURCE_NAMESPACE")
            require(set(spec["depends_on"]).issubset(SERVICE_SET), "DETACHED_SOURCE_DEPENDENCY")
        else:
            require(spec["networks"] == {"default": None} or spec["networks"] == {"default": {}},
                    "DETACHED_SOURCE_SERVICE_NETWORK")
        if service == "staff":
            require({(p.get("host_ip"), str(p.get("published")), p.get("target"))
                     for p in spec["ports"]} == EXACT_PORTS and len(spec["ports"]) == 3 and
                    all(p.get("protocol", "tcp") == "tcp" for p in spec["ports"]),
                    "DETACHED_SOURCE_PORT_DRIFT")
        if service in ENV_SERVICES:
            original = spec["env_file"]
            require(len(original) == 1 and isinstance(original[0], dict) and
                    set(original[0]).issubset({"path", "required"}) and
                    original[0].get("required", True) is True and
                    original[0]["path"] == str(RUNTIME / (service + ".env")),
                    "DETACHED_SOURCE_ENV_REFERENCE")
            result["env_file"] = [{"path": str(TARGET_ROOT / (service + ".env")), "required": True}]
        result["volumes"] = []
        for mount in spec["volumes"]:
            k = (service, mount["target"])
            if mount["type"] == "volume":
                require(k in VOLUME_SLOTS and k not in seen_volumes and
                        mount["source"] == VOLUME_SLOTS[k] and not mount.get("read_only", False) and
                        set(mount).issubset({"type", "source", "target", "volume", "read_only"}) and
                        not mount.get("volume"), "DETACHED_SOURCE_VOLUME_MOUNT")
                seen_volumes.add(k)
                result["volumes"].append({"type": "volume", "source": VOLUME_SLOTS[k],
                    "target": mount["target"], "volume": {"nocopy": True}})
            elif mount["type"] == "bind":
                require(k in BIND_SLOTS and k not in seen_binds and mount.get("read_only") is True and
                        mount["source"] == str(RUNTIME / BIND_SLOTS[k]) and
                        set(mount).issubset({"type", "source", "target", "read_only", "bind"}),
                        "DETACHED_SOURCE_BIND_MOUNT")
                seen_binds.add(k)
                # The physical database restore must precede startup. Do not
                # let original init scripts seed an empty or incorrect target.
                if BIND_SLOTS[k] in {"core-init", "hep-init"}:
                    continue
                result["volumes"].append({"type": "bind", "source": str(TARGET_ROOT / BIND_SLOTS[k]),
                    "target": mount["target"], "read_only": True, "bind": {"create_host_path": False}})
            else:
                raise ValueError("DETACHED_UNSUPPORTED_MOUNT")
        out["services"][service] = result
    require(seen_volumes == set(VOLUME_SLOTS) and seen_binds == set(BIND_SLOTS),
            "DETACHED_MOUNT_SET")
    text = json.dumps(out)
    require(str(RUNTIME) not in text and PROJECT not in text and
            "host.docker.internal" not in text and "gateway.docker.internal" not in text,
            "DETACHED_SOURCE_REFERENCE_RETAINED")
    return out


def verify_model(model, target_plan, source_images):
    names = target_slots(target_plan)
    require(model["name"] == TARGET and set(model["services"]) == SERVICE_SET and
            model["networks"]["default"].get("internal") is True and
            model["networks"]["default"]["name"] == TARGET + "-internal" and
            set(model["networks"]) == {"default"}, "DETACHED_EFFECTIVE_NETWORK")
    require(set(model["volumes"]) == set(VOLUME_SLOTS.values()) and all(
        model["volumes"][VOLUME_SLOTS[k]].get("name") == n and
        not model["volumes"][VOLUME_SLOTS[k]].get("external", False)
        for k, n in names.items()), "DETACHED_EFFECTIVE_VOLUME_SET")
    rows = {}
    seen_volumes, seen_binds = set(), set()
    for service, spec in model["services"].items():
        require(not spec.get("ports") and spec["restart"] == "no" and
                spec["pull_policy"] == "never" and spec["image"] == source_images[service],
                "DETACHED_EFFECTIVE_SERVICE")
        require(spec.get("network_mode") == "service:staff" if service in SHARED else
                set(spec.get("networks", {})) == {"default"}, "DETACHED_EFFECTIVE_NAMESPACE")
        volumes, binds = [], []
        for m in spec["volumes"]:
            k = (service, m["target"])
            if m["type"] == "volume":
                require(k in names and k not in seen_volumes and m["source"] == VOLUME_SLOTS[k] and
                        m.get("volume", {}).get("nocopy") is True,
                        "DETACHED_EFFECTIVE_VOLUME")
                seen_volumes.add(k)
                volumes.append({"destination": m["target"], "name": names[k]})
            else:
                require(m["type"] == "bind" and k in BIND_SLOTS and k not in seen_binds and
                        BIND_SLOTS[k] not in {"core-init", "hep-init"} and
                        m["source"] == str(TARGET_ROOT / BIND_SLOTS[k]) and
                        m.get("read_only") is True and m.get("bind", {}).get("create_host_path") is False,
                        "DETACHED_EFFECTIVE_BIND")
                seen_binds.add(k)
                binds.append({"destination": m["target"], "privateTargetReference": BIND_SLOTS[k]})
        if service in ENV_SERVICES:
            require(len(spec["env_file"]) == 1 and
                    spec["env_file"][0]["path"] == str(TARGET_ROOT / (service + ".env")),
                    "DETACHED_EFFECTIVE_ENV_REFERENCE")
        rows[service] = {"image": spec["image"], "volumeSlots": volumes, "privateBindSlots": binds,
                         "portsPublished": False, "restart": "no"}
    require(seen_volumes == set(VOLUME_SLOTS) and
            seen_binds == {k for k, v in BIND_SLOTS.items() if v not in {"core-init", "hep-init"}},
            "DETACHED_EFFECTIVE_SLOT_COUNT")
    return rows


def resolve_model(model):
    exe = Path("/Applications/Docker.app/Contents/Resources/bin/docker").resolve(strict=True)
    sock = (Path.home() / ".docker/run/docker.sock").resolve(strict=True)
    require(exe.name == "docker" and exe.is_file() and stat.S_ISSOCK(sock.stat().st_mode),
            "DETACHED_LOCAL_DOCKER_REQUIRED")
    env = {k: os.environ[k] for k in ("HOME", "PATH", "TMPDIR", "LANG", "LC_ALL") if k in os.environ}
    p = subprocess.run([str(exe), "--host", "unix://" + str(sock), "compose",
        "--project-name", TARGET, "--project-directory", str(TARGET_ROOT), "-f", "-", "config",
        "--format", "json", "--no-env-resolution", "--no-interpolate"],
        input=json.dumps(model), text=True, capture_output=True, env=env, timeout=30)
    require(p.returncode == 0, "DETACHED_COMPOSE_CONFIG_REJECTED")
    return json.loads(p.stdout)


def review(plan):
    source = source_inventory()
    refs = reference_metadata()
    images = {s: row["image"] for s, row in source["containers"].items()}
    actual_slots = {(s, m["destination"]): m["name"]
                    for s, row in source["containers"].items() for m in row["mounts"]
                    if m["type"] == "volume"}
    require(actual_slots == {k: PROJECT + "_" + v for k, v in VOLUME_SLOTS.items()},
            "DETACHED_RUNNING_VOLUME_IDENTITY")
    names = target_slots(plan)
    require(not TARGET_ROOT.exists() and not TARGET_ROOT.is_symlink() and
            not docker("ps", "-aq", "--filter", "label=com.docker.compose.project=" + TARGET).strip() and
            not set(docker("volume", "ls", "-q").splitlines()).intersection(names.values()) and
            TARGET + "-internal" not in docker("network", "ls", "--format", "{{.Name}}").splitlines(),
            "DETACHED_TARGET_ALREADY_OCCUPIED")
    model = json.loads(docker("compose", "--project-name", PROJECT, "--project-directory", str(RUNTIME),
        "-f", str(RUNTIME / "compose.json"), "config", "--format", "json", "--no-env-resolution",
        "--no-interpolate"))
    compiled = compile_restore_model(model, plan, images)
    observed = resolve_model(compiled)
    rows = verify_model(observed, plan, images)
    capacity = capacity_review(source, refs)
    require(source_inventory() == source and reference_metadata() == refs and
            not TARGET_ROOT.exists(), "DETACHED_REVIEW_SOURCE_CHANGED")
    return {"schema": "rehab.r4.detached-compose-review/1", "sourceProject": PROJECT,
        "targetProject": TARGET, "targetRoot": str(TARGET_ROOT), "sourceDigest": digest(source),
        "topologyDigest": digest(rows), "services": rows, "networkInternal": True,
        "fixedProtectedReferenceMetadata": refs, "capacity": capacity,
        "capacityDigest": digest(capacity),
        "publishedPorts": [], "originalInitBindsRemoved": True, "noSourceMounts": True,
        "targetPrivateBindsOnly": True, "environmentFilesResolved": False,
        "composeConfigVerified": True, "targetResourcesCreated": False,
        "ownerHostConnectionQualified": False, "runtimeCredentialsApplied": False,
        "v1PolicyChanged": False, "runnable": False, "releaseReady": False,
        "remaining": ["PROTECTED_REFERENCE_TARGET_APPLICATION_REQUIRED",
            "PHYSICAL_VOLUME_RESTORE_AND_QUALIFIED_COLD_BARRIER_REQUIRED",
            "DETACHED_OWNER_TRANSPORT_NOT_QUALIFIED_NO_DAILY_LOOPBACK_REUSE",
            "EXTERNAL_DELIVERY_AND_APPLICATION_READBACK_NOT_QUALIFIED"]}


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--restore-plan", required=True, type=Path)
    args = p.parse_args()
    try:
        print(json.dumps(review(json.loads(args.restore_plan.read_text())), indent=2))
        return 0
    except (ValueError, KeyError, TypeError, OSError, subprocess.SubprocessError) as exc:
        print(json.dumps({"runnable": False, "releaseReady": False,
            "error": str(exc) if isinstance(exc, ValueError) else type(exc).__name__}))
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
