import hashlib
import io
import json
from pathlib import Path
import tarfile
import tempfile
import unittest
from r41_stage_kit import verify_archive, verify_kit, SERVICES


def write_archive(path, platforms):
    rows, expected = [], {}
    with tarfile.open(path, "w:gz") as out:
        def add(name, data):
            member = tarfile.TarInfo(name)
            member.size = len(data)
            out.addfile(member, io.BytesIO(data))
        add("layer.tar", b"synthetic image layer")
        for i, platform in enumerate(platforms):
            os, arch = platform.split("/")
            content = json.dumps({"os": os, "architecture": arch, "synthetic": i}).encode()
            digest = hashlib.sha256(content).hexdigest()
            name = "blobs/sha256/" + digest
            add(name, content)
            expected["sha256:" + digest] = platform
            rows.append({"Config": name, "RepoTags": None, "Layers": ["layer.tar"]})
        add("manifest.json", json.dumps(rows).encode())
    return expected


class StageKitTest(unittest.TestCase):
    def test_archive_actual_config_id_and_platform(self):
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "images.tar.gz"
            expected = write_archive(p, ["linux/arm64", "linux/amd64"])
            self.assertEqual(expected, verify_archive(p, expected))
            other = dict(expected)
            other[next(iter(other))] = "linux/386"
            with self.assertRaisesRegex(ValueError, "PLATFORM_MISMATCH"):
                verify_archive(p, other)
            with self.assertRaises(ValueError):
                verify_archive(p, {"sha256:" + "a" * 64: "linux/arm64"})

    def test_kit_rejects_stale_effective_selection_even_if_inventory_updated(self):
        with tempfile.TemporaryDirectory() as tmp:
            k = Path(tmp).resolve()
            expected = write_archive(k / "images.tar.gz", ["linux/arm64"] * 3 +
                                     ["linux/amd64"] + ["linux/arm64"] * 2)
            ids = list(expected)
            selection = dict(zip(SERVICES, [ids[0],ids[1],ids[2],ids[3],ids[4],ids[4],ids[5]]))
            platforms = {s: expected[selection[s]] for s in SERVICES}
            override = {"services": {s: {"image": selection[s], "pull_policy": "never",
                                          "platform": platforms[s]} for s in SERVICES}}
            (k / "image-map.json").write_text(json.dumps(selection))
            (k / "compose-image-override.json").write_text(json.dumps(override))
            def seal():
                files = ["images.tar.gz", "image-map.json", "compose-image-override.json"]
                hashes = {f: hashlib.sha256((k/f).read_bytes()).hexdigest() for f in files}
                inv = "".join(h + "  " + f + "\n" for f,h in hashes.items())
                (k/"PAYLOAD-SHA256SUMS").write_text(inv)
                m = {"schema":"rehab.r41-unified-candidate/1","candidateId":"R4.1-20261201-C5",
                     "aiEnabled":False,"formalReleaseApproved":False,"releaseReady":False,
                     "components":{s:{"imageId":selection[s]} for s in ("core","staff","hep","motion")},
                     "artifactInventory":{"sha256":hashlib.sha256(inv.encode()).hexdigest(),"files":3},
                     "installKit":{"selectedImagePlatforms":platforms,"archiveImageConfigIds":list(expected),
                                   "archiveSha256":hashes["images.tar.gz"],
                                   "archiveBytes":(k/"images.tar.gz").stat().st_size}}
                raw=json.dumps(m).encode()
                (k/"release-manifest.json").write_bytes(raw)
                digest=hashlib.sha256(raw).hexdigest()
                (k/"release-manifest.sha256").write_text(digest+"  release-manifest.json\n")
                return digest
            digest=seal()
            self.assertEqual(expected, verify_kit(k, digest)[1])
            override["services"]["motion"]["image"]="sha256:"+"0"*64
            (k/"compose-image-override.json").write_text(json.dumps(override))
            digest=seal()
            with self.assertRaisesRegex(ValueError, "COMPOSE_IMAGE_MAP_DRIFT"):
                verify_kit(k,digest)


if __name__ == "__main__":
    unittest.main()
