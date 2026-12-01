"""Verify/import an exact detached R4.1 candidate image payload.

No compose up, containers, volume migration, credentials, trust setup or
maintenance signing. This is the real image-import phase of installation,
not an authorization or a substitute for the still-required bootstrap and
recovery gates.
"""
from __future__ import annotations
import argparse
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import stat
import subprocess
import tarfile

SERVICES = ("core", "staff", "hep", "motion", "core-db", "hep-db", "redis")
IMAGE = re.compile(r"^sha256:[a-f0-9]{64}$")
HEX = re.compile(r"^[a-f0-9]{64}$")
SCHEMA = "rehab.r41-unified-candidate/1"


def check(value, error):
    if not value:
        raise ValueError(error)


def sha256(path):
    h = hashlib.sha256()
    with path.open("rb") as stream:
        for data in iter(lambda: stream.read(1024 * 1024), b""):
            h.update(data)
    return h.hexdigest()


def member(kit, name):
    p = PurePosixPath(name)
    check(p.parts and not p.is_absolute() and ".." not in p.parts and
          str(p) == name and "\\" not in name, "UNSAFE_PAYLOAD_NAME")
    f = kit.joinpath(*p.parts)
    check(f.resolve() == f and f.is_file() and stat.S_ISREG(f.lstat().st_mode),
          "UNSAFE_OR_MISSING_PAYLOAD")
    return f


def verify_archive(archive, expected):
    """Inspect exact image config IDs and layer references, without extracting."""
    names, configs = set(), {}
    manifest = None
    with tarfile.open(archive, "r|gz") as bundle:
        for m in bundle:
            name = m.name
            p = PurePosixPath(name)
            check(not p.is_absolute() and ".." not in p.parts and name not in names,
                  "UNSAFE_OR_DUPLICATE_IMAGE_ARCHIVE_MEMBER")
            names.add(name)
            check(m.isfile() or m.isdir(), "IMAGE_ARCHIVE_SPECIAL_MEMBER")
            if m.isfile() and name == "manifest.json":
                check(m.size <= 1024 * 1024, "IMAGE_ARCHIVE_MANIFEST_TOO_LARGE")
                manifest = json.load(bundle.extractfile(m))
            elif m.isfile() and m.size <= 1024 * 1024:
                # Docker save can use either legacy config filenames or OCI
                # blob paths; identify image configs by their actual bytes.
                content = bundle.extractfile(m).read()
                h = "sha256:" + hashlib.sha256(content).hexdigest()
                if h in expected:
                    configs[name] = json.loads(content)
    check(isinstance(manifest, list) and len(manifest) == len(expected),
          "IMAGE_ARCHIVE_CONFIG_COUNT")
    rows = {}
    for row in manifest:
        check(row.get("Config") in configs and isinstance(row.get("Layers"), list)
              and row["Layers"] and all(x in names for x in row["Layers"]),
              "IMAGE_ARCHIVE_CONFIG_OR_LAYER_MISSING")
        name = row["Config"]
        # The previously checked content ID is also pinned by Docker's config
        # basename. Support the original Docker save and OCI naming schemes.
        digest = PurePosixPath(name).name.removesuffix(".json")
        image_id = "sha256:" + digest
        check(image_id in expected and image_id not in rows, "IMAGE_ARCHIVE_ID_MISMATCH")
        config = configs[name]
        rows[image_id] = config.get("os", "") + "/" + config.get("architecture", "")
        check(rows[image_id] == expected[image_id], "IMAGE_ARCHIVE_PLATFORM_MISMATCH")
    check(rows == expected, "IMAGE_ARCHIVE_UNEXPECTED_SELECTION")
    return rows


def verify_kit(kit, expected_manifest_sha):
    kit = Path(kit)
    check(kit.is_absolute() and kit.resolve() == kit and kit.is_dir(), "KIT_PATH_INVALID")
    check(HEX.fullmatch(expected_manifest_sha) and
          sha256(member(kit, "release-manifest.json")) == expected_manifest_sha,
          "MANIFEST_IDENTITY_MISMATCH")
    m = json.loads(member(kit, "release-manifest.json").read_text())
    check(m.get("schema") == SCHEMA and
          re.fullmatch(r"R4\.1-[0-9]{8}-C[0-9]+", m.get("candidateId", "")),
          "MANIFEST_SCHEMA")
    check(m.get("aiEnabled") is False and m.get("formalReleaseApproved") is False,
          "INTERNAL_SCOPE_REQUIRED")
    inventory = member(kit, "PAYLOAD-SHA256SUMS")
    check(sha256(inventory) == m["artifactInventory"]["sha256"], "PAYLOAD_INVENTORY_IDENTITY")
    rows = {}
    for line in inventory.read_text().splitlines():
        h, name = line.split("  ", 1)
        check(HEX.fullmatch(h) and name not in rows, "INVALID_PAYLOAD_INVENTORY")
        rows[name] = h
    check(len(rows) == m["artifactInventory"]["files"], "PAYLOAD_INVENTORY_COUNT")
    actual = set()
    for f in kit.rglob("*"):
        check(not f.is_symlink(), "PAYLOAD_SYMLINK")
        if f.is_file():
            actual.add(f.relative_to(kit).as_posix())
    check(actual == set(rows) | {"PAYLOAD-SHA256SUMS", "release-manifest.json",
                                "release-manifest.sha256"}, "PAYLOAD_EXTRA_OR_MISSING")
    for name, h in rows.items():
        check(sha256(member(kit, name)) == h, "PAYLOAD_HASH_MISMATCH:" + name)
    check(member(kit, "release-manifest.sha256").read_text().split()[0]
          == expected_manifest_sha, "MANIFEST_RECEIPT_MISMATCH")
    images = json.loads(member(kit, "image-map.json").read_text())
    override = json.loads(member(kit, "compose-image-override.json").read_text())
    expected = m["installKit"]["selectedImagePlatforms"]
    check(set(images) == set(SERVICES) and set(expected) == set(SERVICES) and
          all(IMAGE.fullmatch(v) for v in images.values()), "SERVICE_IMAGE_MAP_INVALID")
    check(override == {"services": {s: {"image": images[s], "pull_policy": "never",
                                       "platform": expected[s]} for s in SERVICES}},
          "COMPOSE_IMAGE_MAP_DRIFT")
    for s in ("core", "staff", "hep", "motion"):
        check(images[s] == m["components"][s]["imageId"], "COMPONENT_IMAGE_MAP_DRIFT")
    unique = {images[s]: expected[s] for s in SERVICES}
    check(len(unique) == 6 and images["core-db"] == images["hep-db"] and
          sorted(unique) == sorted(m["installKit"]["archiveImageConfigIds"]),
          "ARCHIVE_SELECTION_DRIFT")
    check(m["installKit"]["archiveSha256"] == rows["images.tar.gz"] and
          m["installKit"]["archiveBytes"] == member(kit, "images.tar.gz").stat().st_size,
          "IMAGE_ARCHIVE_RECEIPT_DRIFT")
    observed = verify_archive(member(kit, "images.tar.gz"), unique)
    return m, observed


def local_docker(executable, socket):
    executable, socket = Path(executable).resolve(strict=True), Path(socket).resolve(strict=True)
    check(executable.name == "docker" and executable.is_file() and
          stat.S_ISSOCK(socket.stat().st_mode), "LOCAL_DOCKER_REQUIRED")
    env = {k: os.environ[k] for k in ("HOME", "PATH", "TMPDIR", "LANG", "LC_ALL") if k in os.environ}
    return [str(executable), "--host", "unix://" + str(socket)], env


def load_images(kit, observed, executable, socket):
    cmd, env = local_docker(executable, socket)
    # No tags, runtime configuration, volumes, ports, or container startup
    # from this operation. Output from Docker is not returned as authority.
    subprocess.run(cmd + ["load", "-i", str(kit / "images.tar.gz")], env=env,
                   check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                   timeout=1800)
    for image, platform in observed.items():
        out = subprocess.check_output(cmd + ["image", "inspect", "--format",
            "{{.Id}} {{.Os}}/{{.Architecture}}", image], env=env, text=True, timeout=30).strip()
        check(out == image + " " + platform, "IMPORTED_IMAGE_READBACK_MISMATCH")
    return True


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("mode", choices=["verify", "load-images"])
    p.add_argument("--kit", type=Path, required=True)
    p.add_argument("--manifest-sha256", required=True)
    p.add_argument("--docker-executable")
    p.add_argument("--docker-socket")
    args = p.parse_args()
    m, images = verify_kit(args.kit, args.manifest_sha256)
    loaded = False
    if args.mode == "load-images":
        check(args.docker_executable and args.docker_socket, "LOCAL_DOCKER_PATHS_REQUIRED")
        loaded = load_images(args.kit, images, args.docker_executable, args.docker_socket)
    print(json.dumps({"candidateId": m["candidateId"], "manifestSha256": args.manifest_sha256,
                      "payloadVerified": True, "imageArchiveVerified": True,
                      "imagePlatforms": images, "imagesLoadedAndReadBack": loaded,
                      "installationVerified": False, "releaseReady": False,
                      "scope": "detached payload verification/import only"}, indent=2))


if __name__ == "__main__":
    main()
