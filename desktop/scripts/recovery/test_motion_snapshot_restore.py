"""C1 Motion application restore with real signed synthetic report originals.

This is not a current R4 backup or a Core clinical fixture. It reuses the
existing Motion test's synthetic binding, without real users, host listeners,
live volumes, external AI, or changes to the application admission policy.
"""
from io import BytesIO
import hashlib
import json
import os
from pathlib import Path
import secrets
import shutil
import sqlite3
import tarfile

from docx import Document
from fastapi.testclient import TestClient
from pypdf import PdfReader

from r4_snapshot_bundle import crypt, digest, openssl
from test_unified_report import test_core_bound_report_formats as generate_reports
from rehab_reporter.assessment_workspace.app import create_app


def document_text(data, fmt):
    if fmt == "pdf":
        return "\n".join(p.extract_text() for p in PdfReader(BytesIO(data)).pages)
    doc = Document(BytesIO(data))
    return "\n".join(p.text for p in doc.paragraphs) + "\n" + "\n".join(
        cell.text for table in doc.tables for row in table.rows for cell in row.cells)


def test_encrypted_motion_application_restore(tmp_path, monkeypatch):
    source = tmp_path / "source"
    source.mkdir(mode=0o700)
    originals = source / "originals"
    originals.mkdir(mode=0o700)
    monkeypatch.setenv("REHAB_REPORT_QA_OUTPUT", str(originals))
    generate_reports(source, monkeypatch)
    receipt = json.loads((originals / "result.json").read_text())
    assert receipt["synthetic"] is True
    assert receipt["snapshotUnchanged"] is True
    sid = receipt["signature"]
    binding = receipt["binding"]
    # Copy the existing file set, but use SQLite's consistent backup API for
    # the database, not a raw copy of a potentially incomplete WAL file.
    staging = tmp_path / "staging"
    staging.mkdir(mode=0o700)
    src = source / "isolated"
    assert (src / "assessment-workspace.sqlite3").is_file()
    shutil.copytree(src, staging / "motion", ignore=shutil.ignore_patterns(
        "assessment-workspace.sqlite3", "assessment-workspace.sqlite3-wal",
        "assessment-workspace.sqlite3-shm"))
    with sqlite3.connect(f"file:{src/'assessment-workspace.sqlite3'}?mode=ro", uri=True) as conn:
        with sqlite3.connect(staging / "motion" / "assessment-workspace.sqlite3") as dest:
            conn.backup(dest)
            assert dest.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
    shutil.copytree(originals, staging / "originals")
    original_hashes = {p.name: digest(p) for p in originals.iterdir() if p.suffix in (".pdf", ".docx")}
    assert len(original_hashes) == 4
    archive = tmp_path / "motion.tar.gz"
    with tarfile.open(archive, "w:gz") as out:
        for name in ("motion", "originals"):
            out.add(staging / name, arcname=name)
    key = tmp_path / "key"
    key.write_text(secrets.token_hex(48))
    key.chmod(0o600)
    signer, public = tmp_path / "signer.pem", tmp_path / "public.pem"
    openssl("genpkey", "-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:2048", "-out", signer)
    signer.chmod(0o600)
    openssl("pkey", "-in", signer, "-pubout", "-out", public)
    encrypted, sums, sig = tmp_path / "motion.tar.gz.enc", tmp_path / "SHA256SUMS", tmp_path / "SHA256SUMS.sig"
    crypt(archive, encrypted, key)
    sums.write_text(digest(encrypted) + "  motion.tar.gz.enc\n")
    openssl("dgst", "-sha256", "-sign", signer, "-out", sig, sums)
    # Verify the independent test signer and ciphertext bytes before decrypt.
    openssl("dgst", "-sha256", "-verify", public, "-signature", sig, sums)
    assert sums.read_text() == digest(encrypted) + "  motion.tar.gz.enc\n"
    decrypted = tmp_path / "restored.tar.gz"
    crypt(encrypted, decrypted, key, decrypt=True)
    assert digest(decrypted) == digest(archive)
    restored = tmp_path / "restored"
    restored.mkdir(mode=0o700)
    with tarfile.open(decrypted, "r:gz") as incoming:
        assert all(m.isfile() or m.isdir() for m in incoming.getmembers())
        incoming.extractall(restored, filter="data")
    assert {p.name: digest(p) for p in (restored / "originals").iterdir() if p.suffix in (".pdf", ".docx")} == original_hashes
    with sqlite3.connect(f"file:{restored/'motion/assessment-workspace.sqlite3'}?mode=ro", uri=True) as db:
        assert db.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
    # New application instance and independent restored data root. The
    # existing Core-bound test identity is exchanged through the normal route.
    app = create_app(restored / "motion", ["testserver"])
    app.state.jobs.start = lambda: None
    machine_token = "synthetic-only-" + "x" * 32
    headers = {"Authorization": "Bearer " + machine_token}
    payload = {**binding, "user": "1502", "rights": ["view"],
               "population": "adult_rehab", "video_consent": False}
    observations = []
    with TestClient(app) as client:
        def launch(data):
            r = client.post("/internal/core/launch", json=data, headers=headers)
            assert r.status_code == 200, r.status_code
            entry = r.json()
            exchange = client.post("/api/core/exchange", json={"ticket": entry["ticket"]})
            assert exchange.status_code == 200
            return entry["assessment_id"], {"Authorization": "Bearer " + exchange.json()["token"]}
        aid, auth = launch(payload)
        _, peer = launch({**payload, "tenant": "92"})
        history = client.get(f"/api/assessments/{aid}/reports", headers=auth)
        assert history.status_code == 200 and history.json()[0]["id"] == sid
        assert client.get(f"/api/assessments/{aid}/reports", headers=peer).status_code == 404
        link = client.get("/internal/core/report-history", params={
            k: binding[k] for k in ("tenant", "assessment", "patient", "episode", "core_revision")}, headers=headers)
        assert link.status_code == 200 and link.json()["reports"][0]["id"] == sid
        for name, h in sorted(original_hashes.items()):
            audience, fmt = name.rsplit(".", 1)
            original = (restored / "originals" / name).read_bytes()
            assert hashlib.sha256(original).hexdigest() == h
            before = document_text(original, fmt)
            path = f"/api/reports/{sid}/{name}"
            assert client.get(path).status_code == 401
            assert client.get(path, headers=peer).status_code == 404
            response = client.get(path, headers=auth)
            assert response.status_code == 200
            after = document_text(response.content, fmt)
            assert before == after
            for marker in ("1201", "合成未测项目", "未测", "左", "右"):
                assert marker in before
            observations.append({"original": name, "sha256": h,
                                 "restoredOriginalBytesMatch": True,
                                 "regeneratedTextMatch": True, "httpStatus": 200})
    out = Path(os.environ["REHAB_R41_RESTORE_OUTPUT"])
    assert out.is_dir()
    for name in original_hashes:
        shutil.copy2(restored / "originals" / name, out / name)
    (out / "result.json").write_text(json.dumps({
        "scope": "C1 Motion image; synthetic-only, independent SQLite and file recovery; TestClient, not live network or Core report",
        "sqliteIntegrity": "ok", "archiveRoundTrip": True,
        "archiveCiphertextSha256": digest(encrypted), "originals": observations,
        "signatureHistoryPreserved": True, "binding": binding,
        "crossTenantDenied": True, "unauthenticatedDenied": True,
        "actualR4Recovery": False,
    }, ensure_ascii=False, indent=2))
