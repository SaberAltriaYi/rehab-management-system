"""Verify exact build against actual isolated HTTPS gateway; no real accounts."""
import os, pathlib, json, ssl, hashlib
from urllib.request import Request, build_opener, ProxyHandler, HTTPSHandler
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import quote

def verify():
    base = os.environ["REHAB_BROWSER_BASE"]
    assert base.startswith("https://127.0.0.1:")
    root = pathlib.Path(__file__).resolve().parents[2]
    dist = root / "yudao-ui/yudao-ui-admin-vue3-app/dist-internal"
    receipt = json.loads((root / "desktop/build/frontend-build-receipt.json").read_text())
    digest = hashlib.sha256()
    files = sorted((p for p in dist.rglob("*") if p.is_file()), key=lambda p:p.relative_to(dist).as_posix())
    manifest = {}
    for p in files:
        rel = p.relative_to(dist).as_posix()
        manifest[rel] = hashlib.sha256(p.read_bytes()).hexdigest()
        digest.update((rel + "\0" + manifest[rel] + "\n").encode())
    assert len(files) == receipt["outputFileCount"] and digest.hexdigest() == receipt["outputSha256"]
    ctx = ssl.create_default_context(cafile=os.environ["REHAB_QA_CA"])
    def read(rel):
        opener = build_opener(ProxyHandler({}), HTTPSHandler(context=ctx))
        req = Request(base + "/" + quote(rel), headers={"Accept-Encoding": "identity"})
        with opener.open(req, timeout=25) as response:
            actual = hashlib.sha256(response.read()).hexdigest()
        return rel, actual
    with ThreadPoolExecutor(max_workers=8) as pool:
        served = dict(pool.map(read, manifest))
    mismatches = [rel for rel in manifest if manifest[rel] != served[rel]]
    result = {"receipt":receipt, "servedCount":len(served), "mismatches":mismatches,
              "servedSha256":hashlib.sha256("".join(k+"\0"+served[k]+"\n" for k in sorted(served)).encode()).hexdigest(),
              "indexSha256":served["index.html"]}
    out = pathlib.Path(os.environ["REHAB_BROWSER_EVIDENCE_DIR"]).parent / "served-frontend.json"
    out.write_text(json.dumps(result, indent=2))
    assert not mismatches, f"{len(mismatches)} served assets differ; see receipt"
    print("PASS exact served frontend",len(served),result["servedSha256"],flush=True)

if __name__ == "__main__":
    verify()
