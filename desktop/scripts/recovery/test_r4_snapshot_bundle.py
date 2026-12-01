import json
from pathlib import Path
import secrets
import subprocess
import tempfile
import unittest
from r4_snapshot_bundle import SECTIONS, digest, pack, restore_staging, openssl


class SnapshotRoundTrip(unittest.TestCase):
    def test_complete_synthetic_encrypted_staging_and_rejections(self):
        with tempfile.TemporaryDirectory(prefix="r41-recovery-synthetic-") as directory:
            root = Path(directory).resolve()
            source = root / "source"
            source.mkdir(mode=0o700)
            for name in SECTIONS:
                (source / name).write_bytes(("SYNTHETIC SOFTWARE MARKER ONLY " + name).encode())
            key = root / "key"
            key.write_text(secrets.token_hex(48))
            key.chmod(0o600)
            signer, public = root / "signer.pem", root / "public.pem"
            openssl("genpkey", "-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:2048", "-out", signer)
            signer.chmod(0o600)
            openssl("pkey", "-in", signer, "-pubout", "-out", public)
            snapshot = "SYNTHETIC-R41-ROUNDTRIP"
            bundle, restored = root / "bundle", root / "restored"
            pack(source, bundle, key, signer, snapshot)
            self.assertTrue(all(p.name.endswith(".enc") or p.name.startswith("SHA256SUMS") for p in bundle.iterdir()))
            result = restore_staging(bundle, restored, key, public, snapshot)
            self.assertFalse(result["independentAuthorityRestorable"])
            for name in SECTIONS:
                self.assertEqual(digest(source / name), digest(restored / name))
            print("SYNTHETIC_STAGING_SECTIONS_MATCHED", len(SECTIONS))
            with self.assertRaises(FileExistsError):
                restore_staging(bundle, restored, key, public, snapshot)
            wrong = root / "wrong-key"
            wrong.write_text(secrets.token_hex(48))
            wrong.chmod(0o600)
            with self.assertRaises((ValueError, subprocess.CalledProcessError)):
                restore_staging(bundle, root / "wrong-restore", wrong, public, snapshot)
            self.assertFalse((root / "wrong-restore").exists())
            bad = bundle / (SECTIONS[0] + ".enc")
            with bad.open("ab") as f:
                f.write(b"tampered")
            with self.assertRaises(ValueError):
                restore_staging(bundle, root / "tampered-restore", key, public, snapshot)
            self.assertFalse((root / "tampered-restore").exists())
            (source / SECTIONS[0]).unlink()
            with self.assertRaises(ValueError):
                pack(source, root / "incomplete", key, signer, snapshot)
            with self.assertRaises(ValueError):
                pack(source, root / "live", key, signer, "R4-LIVE", synthetic=False)
            print("SYNTHETIC_ONLY: no application startup, database restore or actual data")


if __name__ == "__main__":
    unittest.main()
