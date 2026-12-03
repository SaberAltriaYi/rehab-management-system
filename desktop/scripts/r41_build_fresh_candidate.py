"""Build C12 continuation draft from exact C11 bytes, without SQL execution."""
from __future__ import annotations
import argparse
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
from datetime import datetime
from r41_stage_kit import check, sha256, verify_kit
from r41_fresh_install import C11_PIN, STAGE_PIN


def write(path, doc):
    path.write_text(json.dumps(doc, ensure_ascii=False, indent=2) + "\n")


def build(parent, inputs, output):
    m, _ = verify_kit(parent, C11_PIN)
    check(m["candidateId"] == "R4.1-20261203-C11" and
          sha256(inputs / "fresh-inputs.json") == STAGE_PIN, "C8_PARENT_INPUT_MISMATCH")
    stage = json.loads((inputs / "fresh-inputs.json").read_text())
    check(all(sha256(inputs / name) == digest for name, digest in stage["stagedFiles"].items()),
          "C8_STAGE_DRIFT")
    check(output.is_absolute() and output.parent.resolve() == output.parent and
          not output.exists() and not output.is_symlink() and not output.is_relative_to(parent),
          "C8_OUTPUT_SCOPE")
    scripts = Path(__file__).resolve().parent
    repo = scripts.parents[1]
    rev = subprocess.check_output(["git", "-C", str(repo), "rev-parse", "HEAD"], text=True).strip()
    check(not subprocess.check_output(["git", "-C", str(repo), "status", "--porcelain"], text=True),
          "C8_SOURCE_DIRTY")
    with tempfile.TemporaryDirectory(prefix=".c8-build-", dir=output.parent) as tmp:
        kit = Path(tmp).resolve() / "kit"
        subprocess.run(["cp", "-cR", str(parent), str(kit)], check=True)
        check(sha256(kit/"install-inputs/fresh-inputs.json")==STAGE_PIN,"C9_STAGE_DRIFT")
        sources = {}
        for n in ("r41_fresh_install.py", "r41_fresh_install_inputs.py", "r41_stage_kit.py",
                  "r41_fresh_hep_db.py", "r41_core_bootstrap_intake.py", "r41_fresh_continuation.py", "r41_core_readback.py", "r41_application_runtime.py"):
            src, dst = scripts / n, kit / "installer" / n
            shutil.copyfile(src, dst)
            sources[str(src.relative_to(repo))] = {"runtimePath": "installer/" + n,
                                                   "sha256": sha256(dst)}
        m.update(candidateId="R4.1-20261203-C12", status="CONTINUATION_ADAPTERS_UNBOUND_NOT_READY",
                 createdAt=datetime.now().astimezone().isoformat())
        m["parentCandidate"] = {"id": "R4.1-20261203-C11", "manifestSha256": C11_PIN}
        integration = {"candidateId": m["candidateId"], "sourceRevision": rev,
                       "parentCandidate": m["parentCandidate"],
                       "parentSourceIntegrationSha256": sha256(parent / "source-integration.json"),
                       "installerSources": sources, "inputStageSha256": STAGE_PIN,
                       "qualification": "C11 inputs retained; continuation adapters unbound",
                       "releaseReady": False}
        write(kit / "source-integration.json", integration)
        m["sourceIntegration"].update(deliveryRevision=rev,
            parentDeliveryRevision="5b8b10557913da607c6809e2fbdb6eacea7de22d",
            sourceDeltaFiles=len(sources), sourceIntegrationSha256=sha256(kit / "source-integration.json"),
            scope="C11 application runtime unchanged; post-intake continuation draft", gateVerified=False)
        m["installKit"].update(freshInstallerPhase="HEP_DB_ONLY",
            freshInstallerEntrypoint="installer/r41_fresh_install.py",
            freshInputStageSha256=STAGE_PIN, liveInstallAuthorized=False,
            scope="independent HEP database only; complete Core bootstrap and genesis missing")
        m["recovery"]["scope"] = "Plan B old recovery not applicable; new data recovery not qualified"
        m["installationVerified"] = False
        (kit / "INSTALLATION-STATUS.md").write_text(
            "# C12 — continuation adapters unbound, NOT READY\n\n"
            "C11 applications and image archive unchanged. Actual review HEP DB initialization "
            "can stop at WAITING_CORE_BOOTSTRAP. The Core 001–050 authorized artifact, "
            "full installer, Owner enrollment, V2 admission, new-data recovery and all "
            "business gates remain unqualified. No daily installation or old deployment deletion.\n")
        excluded = {"PAYLOAD-SHA256SUMS", "release-manifest.json", "release-manifest.sha256"}
        rows = {p.relative_to(kit).as_posix(): sha256(p) for p in sorted(kit.rglob("*"))
                if p.is_file() and p.relative_to(kit).as_posix() not in excluded}
        (kit / "PAYLOAD-SHA256SUMS").write_text("".join(h + "  " + n + "\n" for n,h in rows.items()))
        m["artifactInventory"].update(scope="C12 continuation draft kit excluding outer manifest/inventory",
                                      files=len(rows), sha256=sha256(kit / "PAYLOAD-SHA256SUMS"))
        write(kit / "release-manifest.json", m)
        pin = sha256(kit / "release-manifest.json")
        (kit / "release-manifest.sha256").write_text(pin + "  release-manifest.json\n")
        verify_kit(kit, pin)
        check(not output.exists() and not output.is_symlink(), "C8_OUTPUT_OCCUPIED")
        kit.rename(output)
    return {"candidateId": m["candidateId"], "manifestSha256": pin,
            "sourceRevision": rev, "payloadFiles": len(rows), "releaseReady": False,
            "installationVerified": False}


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--parent", type=Path, required=True)
    p.add_argument("--inputs", type=Path, required=True)
    p.add_argument("--output", type=Path, required=True)
    a = p.parse_args()
    print(json.dumps(build(a.parent, a.inputs, a.output), indent=2))
