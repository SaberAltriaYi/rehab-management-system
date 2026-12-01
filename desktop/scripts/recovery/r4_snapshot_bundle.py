"""Offline packaging of already-authorized R4 snapshot files.

No Docker, database, live paths, credential acquisition, service control,
tar extraction, or overwrite of an existing destination. Reuses the
project's signed AES-256-CBC/PBKDF2 backup convention. Verification of an
independently trusted signature and every ciphertext MUST precede decrypt.
This is a staging tool, not an application recovery or installation tool.
"""
import hashlib
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess

DEPLOYMENT = "R8_R4_CLEAN_20261127"
SECTIONS = (
    "core-db.sql.gz", "hep-db.sql.gz", "core-files.tar.gz",
    "hep-media.tar.gz", "motion-data.tar.gz", "redis-state.tar.gz",
    "owner-recovery.tar.gz", "runtime-config.tar.gz", "image-inventory.json",
    "authority-reference.json",
)
META = "metadata.json"
SUMS = "SHA256SUMS"
SIG = "SHA256SUMS.sig"
SCHEMA = "rehab.r41.r4-snapshot/1"


def digest(path):
    h = hashlib.sha256()
    with path.open("rb") as f:
        for block in iter(lambda: f.read(1024 * 1024), b""):
            h.update(block)
    return h.hexdigest()


def regular(path, private=False):
    path = Path(path)
    if not path.is_absolute() or path.resolve() != path or not path.is_file():
        raise ValueError("absolute regular non-symlink file required")
    s = path.stat()
    if not stat.S_ISREG(s.st_mode) or not s.st_size:
        raise ValueError("empty or special file")
    if private and (s.st_mode & 0o077 or s.st_uid != os.getuid()):
        raise ValueError("private key ownership/mode")
    return path


def exact_directory(path, names):
    path = Path(path)
    if not path.is_absolute() or path.resolve() != path or not path.is_dir():
        raise ValueError("canonical directory required")
    if {p.name for p in path.iterdir()} != set(names):
        raise ValueError("incomplete or unexpected snapshot section")
    for name in names:
        regular(path / name)
    return path


def openssl(*args):
    # No password or key bytes are printed or passed as command arguments.
    subprocess.run(["openssl", *map(str, args)], check=True,
                   stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                   stderr=subprocess.DEVNULL, timeout=1800)


def crypt(source, destination, key, decrypt=False):
    args = ["enc", "-aes-256-cbc", "-pbkdf2", "-iter", "600000", "-md", "sha256",
            "-pass", "file:" + str(key), "-in", source, "-out", destination]
    openssl(*(args + (["-d"] if decrypt else ["-salt"])))
    destination.chmod(0o600)


def fresh_destination(path):
    path = Path(path)
    if not path.is_absolute() or path.parent.resolve() != path.parent:
        raise ValueError("canonical destination required")
    path.mkdir(mode=0o700)  # fail rather than replace anything
    return path


def pack(source, destination, key, signer, snapshot_id, synthetic=True):
    # Production snapshot capture, key selection and recovery approval are
    # not yet implemented or authorized. Do not use on real patient data.
    if synthetic is not True or not snapshot_id.startswith("SYNTHETIC-"):
        raise ValueError("synthetic staging only until approved")
    source = exact_directory(source, SECTIONS)
    key, signer = regular(key, True), regular(signer, True)
    destination = fresh_destination(destination)
    try:
        hashes = {name: digest(source / name) for name in SECTIONS}
        metadata = {"schema": SCHEMA, "deployment": DEPLOYMENT,
                    "snapshotId": snapshot_id, "synthetic": True,
                    "sections": list(SECTIONS), "independentAuthorityRestorable": False,
                    "plaintextSha256": hashes}
        # Original content fingerprints are also encrypted.
        metadata_path = destination / ".metadata-staging"
        metadata_path.write_text(json.dumps(metadata, sort_keys=True))
        metadata_path.chmod(0o600)
        crypt(metadata_path, destination / (META + ".enc"), key)
        metadata_path.unlink()
        for name in SECTIONS:
            crypt(source / name, destination / (name + ".enc"), key)
            if digest(source / name) != hashes[name]:
                raise ValueError("source changed during packaging")
        files = sorted([name + ".enc" for name in (*SECTIONS, META)])
        (destination / SUMS).write_text("".join(
            f"{digest(destination / name)}  {name}\n" for name in files))
        (destination / SUMS).chmod(0o600)
        openssl("dgst", "-sha256", "-sign", signer, "-out", destination / SIG, destination / SUMS)
        (destination / SIG).chmod(0o600)
    except BaseException:
        shutil.rmtree(destination)
        raise


def restore_staging(bundle, destination, key, trusted_public_key, snapshot_id):
    if not snapshot_id.startswith("SYNTHETIC-"):
        raise ValueError("synthetic staging only until approved")
    files = sorted([name + ".enc" for name in (*SECTIONS, META)])
    bundle = exact_directory(bundle, [*files, SUMS, SIG])
    key, public = regular(key, True), regular(trusted_public_key)
    if (bundle / SUMS).stat().st_size > 16384 or (bundle / SIG).stat().st_size > 16384:
        raise ValueError("oversize receipt")
    # Independently supplied trust anchor; never use a public key from the bundle.
    openssl("dgst", "-sha256", "-verify", public, "-signature", bundle / SIG, bundle / SUMS)
    expected = "".join(f"{digest(bundle / name)}  {name}\n" for name in files)
    if (bundle / SUMS).read_text() != expected:
        raise ValueError("ciphertext inventory mismatch")
    destination = fresh_destination(destination)
    try:
        for name in (*SECTIONS, META):
            crypt(bundle / (name + ".enc"), destination / name, key, decrypt=True)
        # Reject a concurrently changed bundle as well.
        if "".join(f"{digest(bundle / name)}  {name}\n" for name in files) != expected:
            raise ValueError("bundle changed during restore")
        metadata = json.loads((destination / META).read_text())
        if (metadata.get("schema") != SCHEMA or metadata.get("deployment") != DEPLOYMENT
            or metadata.get("snapshotId") != snapshot_id or metadata.get("synthetic") is not True
            or metadata.get("sections") != list(SECTIONS)
            or metadata.get("independentAuthorityRestorable") is not False):
            raise ValueError("snapshot identity or coverage mismatch")
        if metadata.get("plaintextSha256") != {name: digest(destination / name) for name in SECTIONS}:
            raise ValueError("plaintext integrity mismatch")
        return metadata
    except BaseException:
        shutil.rmtree(destination)
        raise
