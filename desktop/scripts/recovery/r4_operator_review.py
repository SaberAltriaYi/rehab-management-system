"""Read-only operator entry for the current R4 -> C5 recovery transition.

No backup, restore, approval issuance, credential access, service mutation,
or compose apply. A review is never an admitted operation. In particular,
the protected provider and local executor are not installed by this tool.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import plistlib
import shutil
import stat
import subprocess
import sys

PROJECT = "rehab-r8-r4-clean-20261127"
RUNTIME = Path.home() / "my-project/rehab-runtime/r8-r4-clean-20261127"
PROTECTED = Path.home() / "Library/Application Support/RehabSecureBackup" / PROJECT
MANIFEST_SHA = "a9af22bd2d3c64dbb5024595e18484e200d1639d0674cd030bc196967879b6ba"
SERVICES = ("owner", "core", "hep", "motion", "staff", "core-db", "hep-db", "redis")
SLOTS = {
    "core": {"/app/logs", "/app/data/rehab"}, "hep": {"/app/media"},
    "motion": {"/data"}, "staff": set(), "core-db": {"/var/lib/mysql"},
    "hep-db": {"/var/lib/mysql"}, "redis": {"/data"},
}


def require(condition, code):
    if not condition:
        raise ValueError(code)


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def run(args):
    env = {k: os.environ[k] for k in ("HOME", "PATH", "TMPDIR", "LANG", "LC_ALL") if k in os.environ}
    return subprocess.run(args, env=env, capture_output=True, text=True, timeout=30, check=True).stdout


def docker(*args):
    exe = Path("/Applications/Docker.app/Contents/Resources/bin/docker").resolve(strict=True)
    sock = (Path.home() / ".docker/run/docker.sock").resolve(strict=True)
    require(exe.name == "docker" and exe.is_file() and stat.S_ISSOCK(sock.stat().st_mode),
            "LOCAL_DOCKER_NOT_VERIFIED")
    return run([str(exe), "--host", "unix://" + str(sock), *args])


def source_inventory():
    # Never request Config.Env, mount source paths for binds, or file contents.
    fmt = ('{"id":{{json .Id}},"image":{{json .Image}},'
           '"project":{{json (index .Config.Labels "com.docker.compose.project")}},'
           '"service":{{json (index .Config.Labels "com.docker.compose.service")}},'
           '"running":{{json .State.Running}},"startedAt":{{json .State.StartedAt}},'
           '"restart":{{json .HostConfig.RestartPolicy.Name}},'
           '"namespace":{{json .HostConfig.NetworkMode}},'
           '"mounts":[{{range $i,$m := .Mounts}}{{if $i}},{{end}}'
           '{"type":{{json $m.Type}},"destination":{{json $m.Destination}},'
           '"rw":{{json $m.RW}},"name":{{if eq $m.Type "volume"}}{{json $m.Name}}{{else}}null{{end}}}{{end}}]}')
    names = [PROJECT + "-" + s + "-1" for s in SLOTS]
    rows = [json.loads(line) for line in docker("inspect", "--type", "container", "--format", fmt, *names).splitlines()]
    require(len(rows) == 7 and {r["service"] for r in rows} == set(SLOTS), "SOURCE_SERVICE_SET")
    by = {r["service"]: r for r in rows}
    used = set()
    for s, row in by.items():
        require(row["project"] == PROJECT, "SOURCE_PROJECT_DRIFT")
        v = [m for m in row["mounts"] if m["type"] == "volume"]
        require(len(v) == len(SLOTS[s]) and {m["destination"] for m in v} == SLOTS[s], "SOURCE_VOLUME_DRIFT")
        for m in v:
            require(m["name"] and m["rw"] and m["name"] not in used, "SOURCE_VOLUME_ALIAS")
            used.add(m["name"])
        if s in ("core", "hep", "motion"):
            require(row["namespace"] == "container:" + by["staff"]["id"], "SOURCE_STAFF_NAMESPACE_DRIFT")
    # Actual LaunchAgent state; no credentials or full launchctl output.
    jobs = []
    for short in ("owner", "stack"):
        label = "com.saber.rehab." + short + "-r8-r4-clean"
        p = RUNTIME / (short + "-launchagent.plist")
        installed = Path.home() / "Library/LaunchAgents" / (label + ".plist")
        raw = p.read_bytes()
        require(raw == installed.read_bytes(), "SOURCE_LAUNCHAGENT_CONFIG_DRIFT")
        parsed = plistlib.loads(raw)
        require(parsed["Label"] == label, "SOURCE_LAUNCHAGENT_LABEL_DRIFT")
        observed = run(["/bin/launchctl", "print", f"gui/{os.getuid()}/{label}"])
        jobs.append({"role": short, "label": label, "loaded": True,
                     "keepAlive": parsed.get("KeepAlive", False),
                     "runAtLoad": parsed.get("RunAtLoad", False),
                     "plistSha256": hashlib.sha256(raw).hexdigest(),
                     "observed": [l.strip() for l in observed.splitlines()
                                  if l.strip().startswith(("state =", "pid =", "runs ="))][:3]})
    return {"containers": by, "hostJobs": jobs, "volumeNames": sorted(used)}


def compose_review(manifest, target, source):
    project = target.get("project", "")
    require(project == "rehab-r41-restore-review-20261201", "UNRECOGNIZED_REVIEW_TARGET")
    require(target.get("networkInternal") is True and target.get("publishedPorts") == []
            and target.get("externalDeliveryEnabled") is False and target.get("hostBindings") == [],
            "TARGET_NOT_ISOLATED")
    volume_rows = target["volumes"]
    require(len(volume_rows) == 7 and {(v["service"], v["destination"]) for v in volume_rows} ==
            {(s, d) for s, ds in SLOTS.items() for d in ds}, "TARGET_SLOT_MISMATCH")
    names = [v["name"] for v in volume_rows]
    require(len(set(names)) == 7 and not set(names).intersection(source["volumeNames"])
            and all(v["external"] is False and v["name"].startswith(project + "-") for v in volume_rows),
            "TARGET_VOLUME_NOT_INDEPENDENT")
    require(not docker("ps", "-aq", "--filter", "label=com.docker.compose.project=" + project).strip(),
            "TARGET_CONTAINERS_ALREADY_EXIST")
    existing = set(docker("volume", "ls", "-q").splitlines())
    require(not existing.intersection(names), "TARGET_VOLUMES_ALREADY_EXIST")
    # Review only: explicit service topology with no ports, host binds, env
    # values, or policy mounts. This is intentionally NOT a runnable compose.
    images = manifest["installKit"]["selectedImagePlatforms"]
    actual = {}
    for s in SLOTS:
        image = manifest["components"][s]["imageId"] if s in ("core", "staff", "hep", "motion") else None
        if image is None:
            # Fixed runtime images verified below against the image map.
            continue
        actual[s] = {"imageId": image, "platform": images[s]}
    return {"project": project, "volumeSlots": volume_rows, "networkInternal": True,
            "sharedNamespace": {"core": "staff", "hep": "staff", "motion": "staff"},
            "noExistingTargetResources": True, "components": actual,
            "startOrder": ["core-db", "hep-db", "redis", "staff", "core", "hep", "motion"],
            "stopOrder": ["owner", "core", "hep", "motion", "staff", "core-db", "hep-db", "redis"],
            "stackOriginalStateMustBePreserved": True,
            "missingProtectedInputs": [
                "Owner state and vault/authority recovery references",
                "independent V1 policy, signature and trusted public key material",
                "approved isolated runtime configuration and database access references",
                "isolated TLS and HEP identity references",
                "Staff gateway configuration and application-specific restore validation",
            ],
            "runnable": False}


def compare_compose_override(override_path, expected):
    # Parse actual installed configuration without resolving env files or
    # interpolating environment variables. Never return raw compose config.
    # This compares the update overlay, NOT an approved independent install.
    def resolved(extra):
        return json.loads(docker("compose", "--project-name", PROJECT,
            "--project-directory", str(RUNTIME), "-f", str(RUNTIME / "compose.json"),
            *extra, "config", "--format", "json", "--no-env-resolution", "--no-interpolate"))
    base = resolved([])
    merged = resolved(["-f", str(override_path)])
    require(set(base["services"]) == set(merged["services"]) == set(SLOTS),
            "COMPOSE_SERVICE_SET_DRIFT")
    rows = {}
    for s in SLOTS:
        before, after = base["services"][s], merged["services"][s]
        changed = sorted(k for k in set(before) | set(after) if before.get(k) != after.get(k))
        require(set(changed) <= {"image", "platform", "pull_policy"},
                "COMPOSE_UNEXPECTED_CONFIGURATION_CHANGE")
        require(after.get("image") == expected[s]["imageId"] and
                after.get("platform") == expected[s]["platform"] and after.get("pull_policy") == "never",
                "COMPOSE_EFFECTIVE_IMAGE_DRIFT")
        if s in ("core", "hep", "motion"):
            require(after.get("network_mode") == "service:staff", "COMPOSE_NAMESPACE_DRIFT")
        rows[s] = {"changedFields": changed, "image": after["image"],
                   "platform": after["platform"], "pullPolicy": after["pull_policy"]}
    require({k:v for k,v in base.items() if k!="services"} ==
            {k:v for k,v in merged.items() if k!="services"}, "COMPOSE_PROJECT_CONFIGURATION_DRIFT")
    return {"services": rows, "unchangedNonServiceConfiguration": True,
            "environmentFilesResolved": False, "composeApplyPerformed": False,
            "independentRestoreConfigurationVerified": False}


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("mode", choices=["backup-review", "restore-review", "install-review"])
    p.add_argument("--kit", type=Path, required=True)
    p.add_argument("--restore-plan", type=Path, required=True)
    args = p.parse_args()
    raw = (args.kit / "release-manifest.json").read_bytes()
    require(hashlib.sha256(raw).hexdigest() == MANIFEST_SHA, "C5_MANIFEST_MISMATCH")
    manifest = json.loads(raw)
    require(manifest["candidateId"] == "R4.1-20261201-C5" and manifest["aiEnabled"] is False,
            "C5_IDENTITY_MISMATCH")
    source = source_inventory()
    target = compose_review(manifest, json.loads(args.restore_plan.read_text()), source)
    inventory = (args.kit / "PAYLOAD-SHA256SUMS").read_bytes()
    require(hashlib.sha256(inventory).hexdigest() == manifest["artifactInventory"]["sha256"],
            "C5_INVENTORY_DRIFT")
    files = {}
    for line in inventory.decode().splitlines():
        sha, name = line.split("  ", 1)
        require(name not in files, "C5_INVENTORY_DUPLICATE")
        files[name] = sha
    def pinned_json(name):
        path = args.kit / name
        require(path.is_file() and not path.is_symlink(), "C5_PAYLOAD_INVALID")
        data = path.read_bytes()
        require(hashlib.sha256(data).hexdigest() == files[name], "C5_PAYLOAD_DRIFT")
        return json.loads(data)
    image_map = pinned_json("image-map.json")
    override = pinned_json("compose-image-override.json")
    require(set(image_map) == set(SLOTS) and set(override["services"]) == set(SLOTS)
            and sorted(set(image_map.values())) == manifest["installKit"]["archiveImageConfigIds"],
            "C5_IMAGE_MAP_MISMATCH")
    for s, image in image_map.items():
        platform = manifest["installKit"]["selectedImagePlatforms"][s]
        require(override["services"][s] == {"image": image, "pull_policy": "never", "platform": platform},
                "C5_OVERRIDE_DRIFT")
        require(docker("image", "inspect", "--format", "{{.Id}} {{.Os}}/{{.Architecture}}", image).strip()
                == image + " " + platform, "C5_LOCAL_IMAGE_DRIFT")
        if s in target["components"]:
            require(target["components"][s]["imageId"] == image, "C5_COMPONENT_DRIFT")
        target["components"][s] = {"imageId": image, "platform": platform}
    overlay = compare_compose_override(args.kit / "compose-image-override.json", target["components"])
    # R4 source metadata only. No reading the protected directory contents.
    st = PROTECTED.lstat()
    require(stat.S_ISDIR(st.st_mode) and not (st.st_mode & 0o077) and st.st_uid == os.getuid(),
            "PROTECTED_DIRECTORY_NOT_PRIVATE")
    free = shutil.disk_usage(PROTECTED).free
    old_images = {r["image"] for r in source["containers"].values()}
    displayed_bytes = sum(int(docker("image", "inspect", "--format", "{{.Size}}", i).strip()) for i in old_images)
    # Planning estimate, not admission. The complete capture provider must
    # measure actual peak, full protected material and Docker VM allocation.
    budget = 2 * displayed_bytes + 3 * 512 * 1024**2 + 4 * 1024**3
    require(source_inventory() == source, "SOURCE_CHANGED_DURING_REVIEW")
    out = {"schema": "rehab.r4.operator-review/1", "mode": args.mode,
           "candidateId": manifest["candidateId"], "manifestSha256": MANIFEST_SHA,
           "source": source, "sourceDigest": digest(source),
           "target": target, "targetDigest": digest(target),
           "effectiveImageOverlayReview": overlay,
           "capacity": {"protectedDirectory": str(PROTECTED), "hostFreeBytes": free,
                        "oldImageDisplayedBytes": displayed_bytes, "priorPlanningBudgetBytes": budget,
                        "remainingBeforeUnknownOverheadBytes": free - budget,
                        "actualPeakVerified": False},
           "approval": {"preparedPlan": None, "approvalProofVerified": False, "executable": False},
           "operationAccepted": False, "backupCreated": False, "restorePerformed": False,
           "installationPerformed": False, "readyForOwnerAuthentication": False,
           "blockingCapabilities": ["PURPOSE_BOUND_AUTHORIZATION_UNAVAILABLE_IN_INSTALLED_R4",
                                    "TRUSTED_LOCAL_EXECUTOR_NOT_ADMITTED",
                                    "PROTECTED_HOST_RECOVERY_PROVIDER_UNAVAILABLE",
                                    "REAL_COLD_BARRIER_AND_CAPACITY_NOT_QUALIFIED",
                                    "ISOLATED_APPLICATION_CONFIGURATION_NOT_QUALIFIED"]}
    print(json.dumps(out, ensure_ascii=False, indent=2))
    return 2


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (ValueError, OSError, KeyError, subprocess.SubprocessError) as e:
        # Do not print subprocess stderr or configuration contents.
        print(json.dumps({"executable": False, "operationAccepted": False,
                          "error": str(e) if isinstance(e, ValueError) else type(e).__name__}))
        raise SystemExit(2)
