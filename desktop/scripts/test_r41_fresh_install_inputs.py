"""Metadata-only unit tests; no SQL, Docker or authorization mutation."""
import hashlib
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from r41_fresh_install_inputs import (
    bootstrap_metadata, target_plan, stage_inputs, NEW, OLD, CORE, HEP, HEP_NAMES,
)
from r41_stage_kit import SERVICES, sha256


class FreshInputsTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()
        self.kit = self.root / "kit"
        self.kit.mkdir()
        self.images = {s: "sha256:" + hashlib.sha256(s.encode()).hexdigest() for s in SERVICES}
        self.manifest = {"candidateId": "R4.1-20261202-C7", "installKit": {
            "selectedImagePlatforms": {s: "linux/arm64" for s in SERVICES}}}
        (self.kit / "release-manifest.json").write_text(json.dumps(self.manifest))
        (self.kit / "image-map.json").write_text(json.dumps(self.images))
        self.rows = []
        for i in range(1, 51):
            name = {13: "deploy/internal/disable-ai.sql", 14: "deploy/internal/internal-hardening.sql",
                    15: "deploy/internal/clean-demo-rehab-data.sql"}.get(i, f"sql/mysql/test-{i}.sql")
            p = self.kit / CORE / name
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(f"-- synthetic metadata-only input {i}\n")
            self.rows.append((f"{i:03d}", sha256(p), name))
        p = self.kit / CORE / "deploy/internal/migrations.manifest"
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text("".join("|".join((*r, "fixture")) + "\n" for r in self.rows))
        for n in HEP_NAMES:
            p = self.kit / HEP / n
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text("-- synthetic metadata-only input\n")
        self.pin = sha256(self.kit / "release-manifest.json")

    def metadata_fixture(self, rows, name="metadata-only.txt"):
        # Not a usable SQL artifact or a build receipt. Never execute it.
        p = self.root / name
        p.write_text("-- 增量迁移 020-050；不包含患者、演示账号或云端密钥\n"
                     "INSERT INTO `internal_schema_history` VALUES " +
                     ",".join("('" + "','".join(r) + "')" for r in rows) + ";\n")
        return p

    def test_exact_history_only(self):
        p = self.metadata_fixture(self.rows)
        self.assertFalse(bootstrap_metadata(p, sha256(p), self.rows)["actualImportVerified"])
        with self.assertRaisesRegex(ValueError, "PIN_MISMATCH"):
            bootstrap_metadata(p, "0" * 64, self.rows)
        for rows in (self.rows[:-4], self.rows[::-1], self.rows + [self.rows[0]]):
            p = self.metadata_fixture(rows)
            with self.assertRaisesRegex(ValueError, "LEDGER_MISMATCH"):
                bootstrap_metadata(p, sha256(p), self.rows)

    def test_new_targets_are_disjoint_and_default_closed(self):
        a = target_plan("review", self.root, self.manifest, self.pin, self.images)
        b = target_plan("daily", self.root, self.manifest, self.pin, self.images)
        self.assertEqual(set(NEW.values()), {a["project"], b["project"]})
        self.assertFalse({v["name"] for v in a["volumeSlots"]} &
                         {v["name"] for v in b["volumeSlots"]})
        self.assertEqual(len(a["volumeSlots"]), 7)
        self.assertEqual(a["publishedPorts"], [])
        self.assertTrue(all(p.startswith("127.0.0.1:") for p in b["publishedPorts"]))
        self.assertNotIn(OLD, json.dumps([a, b]))
        for p in (a, b):
            self.assertFalse(p["maintenance"]["genesisAuthorized"])
            self.assertFalse(p["installationAuthorized"])
            self.assertFalse(p["aiEnabled"])

    def test_staged_bytes_resume_and_drift(self):
        # The existing kit verifier has independent tests. Only its return
        # is mocked here; actual C7 verification occurs in the operator run.
        with patch("r41_fresh_install_inputs.verify_kit", return_value=(self.manifest, {})):
            dest = self.root / "stage"
            data, reused = stage_inputs(self.kit, self.pin, dest)
            self.assertFalse(reused)
            self.assertFalse(data["installReady"])
            self.assertIn("AUTHORIZED_FULL_CORE_BOOTSTRAP_REQUIRED", data["blocked"])
            self.assertEqual(stage_inputs(self.kit, self.pin, dest), (data, True))
            self.assertEqual(len(list((dest / "hep-init").iterdir())), 3)
            (dest / "hep-init" / HEP_NAMES[0]).write_text("drift")
            with self.assertRaisesRegex(ValueError, "BYTES_CHANGED"):
                stage_inputs(self.kit, self.pin, dest)

    def test_incomplete_artifact_never_published(self):
        with patch("r41_fresh_install_inputs.verify_kit", return_value=(self.manifest, {})):
            dest = self.root / "stage"
            p = self.metadata_fixture(self.rows[:46])
            with self.assertRaisesRegex(ValueError, "LEDGER_MISMATCH"):
                stage_inputs(self.kit, self.pin, dest, p, sha256(p))
            self.assertFalse(dest.exists())


if __name__ == "__main__":
    unittest.main()
