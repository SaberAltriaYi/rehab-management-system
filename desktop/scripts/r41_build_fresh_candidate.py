"""Build local C8 preparation kit from exact C7 bytes, without SQL execution."""
from __future__ import annotations
import argparse
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
from datetime import datetime
from r41_stage_kit import check, sha256, verify_kit
from r41_fresh_install import PARENT_PIN, STAGE_PIN


def write(path, doc):
    path.write_text(json.dumps(doc, ensure_ascii=False, indent=2) + "\n")


def build(parent, inputs, output):
    m, _ = verify_kit(parent, PARENT_PIN)
    check(m["candidateId"] == "R4.1-20261202-C7" and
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
        (kit / "installer").mkdir()
        sources = {}
        for n in ("r41_fresh_install.py", "r41_fresh_install_inputs.py", "r41_stage_kit.py"):
            src, dst = scripts / n, kit / "installer" / n
            shutil.copyfile(src, dst)
            sources[str(src.relative_to(repo))] = {"runtimePath": "installer/" + n,
                                                   "sha256": sha256(dst)}
        shutil.copytree(inputs, kit / "install-inputs")
        m.update(candidateId="R4.1-20261202-C8", status="FRESH_PREPARATION_ONLY_NOT_READY",
                 createdAt=datetime.now().astimezone().isoformat())
        m["parentCandidate"] = {"id": "R4.1-20261202-C7", "manifestSha256": PARENT_PIN}
        integration = {"candidateId": m["candidateId"], "sourceRevision": rev,
                       "parentCandidate": m["parentCandidate"],
                       "parentSourceIntegrationSha256": sha256(parent / "source-integration.json"),
                       "installerSources": sources, "inputStageSha256": STAGE_PIN,
                       "qualification": "preparation phase only; actual test pending",
                       "releaseReady": False}
        write(kit / "source-integration.json", integration)
        m["sourceIntegration"].update(deliveryRevision=rev,
            parentDeliveryRevision="fc1addbfa377178fa7132062e3ee3ff4363b62a2",
            sourceDeltaFiles=len(sources), sourceIntegrationSha256=sha256(kit / "source-integration.json"),
            scope="C7 application runtime unchanged; fixed fresh preparation entry", gateVerified=False)
        m["installKit"].update(freshInstallerPhase="PREPARE_ONLY",
            freshInstallerEntrypoint="installer/r41_fresh_install.py",
            freshInputStageSha256=STAGE_PIN, liveInstallAuthorized=False,
            scope="actual independent resource preparation only; complete bootstrap and genesis missing")
        m["recovery"]["scope"] = "Plan B old recovery not applicable; new data recovery not qualified"
        m["installationVerified"] = False
        (kit / "INSTALLATION-STATUS.md").write_text(
            "# C8 — fresh preparation only, NOT READY\n\n"
            "C7 applications and image archive unchanged. Actual review resource preparation "
            "can stop at BLOCKED_DATABASE_INPUT. The Core 001–050 authorized artifact, "
            "full installer, Owner enrollment, V2 admission, new-data recovery and all "
            "business gates remain unqualified. No daily installation or old deployment deletion.\n")
        excluded = {"PAYLOAD-SHA256SUMS", "release-manifest.json", "release-manifest.sha256"}
        rows = {p.relative_to(kit).as_posix(): sha256(p) for p in sorted(kit.rglob("*"))
                if p.is_file() and p.relative_to(kit).as_posix() not in excluded}
        (kit / "PAYLOAD-SHA256SUMS").write_text("".join(h + "  " + n + "\n" for n,h in rows.items()))
        m["artifactInventory"].update(scope="C8 preparation kit excluding outer manifest/inventory",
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
