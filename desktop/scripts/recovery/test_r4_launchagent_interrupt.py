"""Mac-only, nonclinical LaunchAgent interruption rehearsal.

Only this test's newly created job and temporary files may be modified.
It cannot select the installed Owner job or read its data or credentials.
"""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import plistlib
import re
import signal
import subprocess
import sys
import tempfile
import time
import uuid

LAUNCHCTL = "/bin/launchctl"
PREFIX = "com.rehab.qa.cold-recovery."
DOMAIN = f"gui/{os.getuid()}"


def durable(path, value):
    tmp = path.with_suffix(".partial")
    with tmp.open("w") as f:
        json.dump(value, f)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)
    fd = os.open(path.parent, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def job(root):
    label = PREFIX + root.name.removeprefix("rehab-launchqa-")
    assert re.fullmatch(re.escape(PREFIX) + r"[a-f0-9]{32}", label)
    path = root / (label + ".plist")
    assert path.resolve() == path
    data = plistlib.loads(path.read_bytes())
    assert data["Label"] == label
    assert data["ProgramArguments"] == [sys.executable, str(root / "worker.py"), str(root)]
    assert data["KeepAlive"] is True
    return label, path


def run(*args, check=True):
    return subprocess.run([LAUNCHCTL, *args], capture_output=True, text=True,
                          timeout=15, check=check)


def status(root):
    label, path = job(root)
    p = run("print", f"{DOMAIN}/{label}", check=False)
    if p.returncode:
        assert "Could not find service" in p.stderr or "Could not find service" in p.stdout
        return None
    match = re.search(r"^\s*path = (.+)$", p.stdout, re.M)
    assert match and Path(match.group(1)).resolve() == path
    pid = re.search(r"^\s*pid = (\d+)$", p.stdout, re.M)
    return int(pid.group(1)) if pid else 0


def await_running(root):
    for _ in range(100):
        pid = status(root)
        if pid and (root / "ready").is_file() and (root / "ready").read_text() == str(pid):
            return pid
        time.sleep(.1)
    raise RuntimeError("isolated job did not become ready")


def await_unloaded(root):
    for _ in range(100):
        if status(root) is None:
            return
        time.sleep(.1)
    raise RuntimeError("isolated job did not unload")


def child(root, action):
    assert root.parent.name.startswith("rehab-launchqa-parent-")
    label, path = job(root)
    journal = root / "journal.json"
    with (root / "operation.lock").open("a") as lock:
        # Kernel drops this lock on SIGKILL. Never trust a stale PID file.
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        record = json.loads(journal.read_text())
        assert record["label"] == label
        assert record["plistSha256"] == hashlib.sha256(path.read_bytes()).hexdigest()
        assert record["originalLoaded"] is True
        if action == "interrupt-stop":
            assert record["phase"] == "PINNED" and await_running(root) == record["originalPid"]
            record["phase"] = "STOP_INTENT"
            durable(journal, record)
            run("bootout", f"{DOMAIN}/{label}")
            await_unloaded(root)
            os.kill(os.getpid(), signal.SIGKILL)
        assert record["phase"] in {"STOP_INTENT", "RESTORE_INTENT"}
        record["phase"] = "RESTORE_INTENT"
        durable(journal, record)
        if status(root) is None:
            run("bootstrap", DOMAIN, str(path))
        pid = await_running(root)
        if action == "interrupt-restore":
            os.kill(os.getpid(), signal.SIGKILL)
        assert action == "recover"
        record.update(phase="RESTORED", recoveredPid=pid)
        durable(journal, record)


def main():
    started = time.monotonic()
    with tempfile.TemporaryDirectory(prefix="rehab-launchqa-parent-") as parent:
        root = Path(parent).resolve() / ("rehab-launchqa-" + uuid.uuid4().hex)
        root.mkdir(mode=0o700)
        label = PREFIX + root.name.removeprefix("rehab-launchqa-")
        path = root / (label + ".plist")
        (root / "worker.py").write_text(
            "import os, pathlib, signal, sys, time\n"
            "p=pathlib.Path(sys.argv[1]); p.joinpath('ready').write_text(str(os.getpid()))\n"
            "def stop(*_):\n p.joinpath('stopped').write_text(str(os.getpid())); sys.exit(0)\n"
            "signal.signal(signal.SIGTERM,stop)\n"
            "while True: time.sleep(.2)\n"
        )
        path.write_bytes(plistlib.dumps({"Label": label,
            "ProgramArguments": [sys.executable, str(root / "worker.py"), str(root)],
            "KeepAlive": True, "RunAtLoad": True, "ThrottleInterval": 1}))
        try:
            assert status(root) is None
            run("bootstrap", DOMAIN, str(path))
            before = await_running(root)
            durable(root / "journal.json", {"label": label,
                "plistSha256": hashlib.sha256(path.read_bytes()).hexdigest(),
                "originalLoaded": True, "originalPid": before, "phase": "PINNED"})
            for action in ["interrupt-stop", "interrupt-restore", "recover"]:
                proc = subprocess.run([sys.executable, __file__, action, str(root)],
                                      capture_output=True, timeout=40)
                assert proc.returncode == (0 if action == "recover" else -signal.SIGKILL), proc.stderr.decode()
                if action == "interrupt-stop":
                    assert status(root) is None
                    assert (root / "stopped").read_text() == str(before)
                if action == "interrupt-restore":
                    recovered_pid = await_running(root)
            after = await_running(root)
            assert after == recovered_pid and before != after
            assert json.loads((root / "journal.json").read_text())["phase"] == "RESTORED"
            print(json.dumps({"scope": "one new isolated nonclinical Mac LaunchAgent, no production Owner changes",
                "keepAlive": True, "cleanStopObserved": True, "controllerInterruptedAfterBootout": True,
                "recoveryInterruptedAfterBootstrap": True, "secondRecoveryPreservedRunningPid": True,
                "elapsedSeconds": round(time.monotonic() - started, 3),
                "actualR4BackupAuthorized": False}, indent=2))
        finally:
            if status(root) is not None:
                run("bootout", f"{DOMAIN}/{label}")
                await_unloaded(root)


if __name__ == "__main__":
    if len(sys.argv) == 3:
        child(Path(sys.argv[2]), sys.argv[1])
    else:
        main()
