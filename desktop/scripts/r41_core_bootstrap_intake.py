"""Receive a maintainer delivery without authorizing a Core SQL import.

Independent operator-supplied pins are required for the artifact and the
maintainer receipt. Original build/import logs are mandatory attachments.
No builder, SQL execution, license, trust or genesis mutation here.
"""
import fcntl
import json
import os
import stat
import tempfile
from r41_stage_kit import check, member, sha256, HEX
from r41_fresh_install_inputs import bootstrap_metadata, ledger

CORE_REVISION = "e81e9ccaa9748c4b2c7874ba31acf8595df21c6e"
RECEIPT_SCHEMA = "rehab.r41.core-maintainer-delivery/1"
FILES = ("desktop-bootstrap.sql", "maintainer-receipt.json", "build.log",
         "import.log", "schema-verification.json")
MAX_DELIVERY_BYTES = 128 * 1024 * 1024


def receive(kit, delivery, artifact_pin, receipt_pin, plan, operation):
    check(delivery.is_absolute() and delivery.resolve()==delivery and delivery.is_dir(),
          "CORE_DELIVERY_DIRECTORY_REQUIRED")
    check(HEX.fullmatch(artifact_pin or "") and HEX.fullmatch(receipt_pin or ""),
          "CORE_INDEPENDENT_PINS_REQUIRED")
    receipt=member(delivery,"maintainer-receipt.json")
    check(sha256(receipt)==receipt_pin,"CORE_MAINTAINER_RECEIPT_PIN_MISMATCH")
    d=json.loads(receipt.read_text())
    check(d.get("schema")==RECEIPT_SCHEMA and d.get("coreRevision")==CORE_REVISION
          and d.get("bootstrapSha256")==artifact_pin
          and isinstance(d.get("maintainer"),str) and bool(d["maintainer"].strip()),
          "CORE_MAINTAINER_SOURCE_MISMATCH")
    rows,manifest=ledger(kit)
    check(d.get("migrationManifestSha256")==manifest and
          d.get("migrationRows")==50 and d.get("baselineRows")==19 and
          d.get("patientRows")==0 and d.get("defaultAdministratorLoginDisabled") is True
          and d.get("buildExitCode")==0 and d.get("importExitCode")==0,
          "CORE_MAINTAINER_EVIDENCE_INCOMPLETE")
    artifacts={"build.log":d.get("buildLogSha256"),"import.log":d.get("importLogSha256"),
               "schema-verification.json":d.get("schemaVerificationSha256")}
    for name,pin in artifacts.items():
        check(HEX.fullmatch(pin or "") and sha256(member(delivery,name))==pin,
              "CORE_MAINTAINER_ATTACHMENT_MISMATCH")
    boot=member(delivery,"desktop-bootstrap.sql")
    metadata=bootstrap_metadata(boot,artifact_pin,rows)
    # The receipt and independent pins identify the received bytes; they
    # are not a trust grant. The existing installation authority must
    # independently validate provenance and actual clean import before
    # any Core/Owner service start. Never use caller booleans for genesis.
    return {"operationId":operation,"project":plan["project"],"runtime":plan["runtime"],
            "candidateId":plan["candidateId"],"manifestSha256":plan["manifestSha256"],
            "coreRevision":CORE_REVISION,"bootstrap":metadata,
            "maintainerReceiptSha256":receipt_pin,"attachmentSha256":artifacts,
            "deliveryPath":str(delivery),"status":"RECEIVED_PENDING_AUTHORITY_AND_ACTUAL_IMPORT",
            "actualImportVerified":False,"coreDatabaseReady":False,"genesisAuthorized":False}


def private_directory(path):
    s=path.lstat()
    check(path.resolve()==path and stat.S_ISDIR(s.st_mode)
          and s.st_uid==os.getuid() and s.st_mode & 0o077==0,
          "CORE_INBOX_UNSAFE")


def delivery_files(delivery):
    check(delivery.resolve()==delivery and delivery.is_dir(), "CORE_DELIVERY_DIRECTORY_REQUIRED")
    paths={n:member(delivery,n) for n in FILES}
    check(sum(p.stat().st_size for p in paths.values())<=MAX_DELIVERY_BYTES,
          "CORE_DELIVERY_TOO_LARGE")
    return paths


def stage_delivery(kit, delivery, artifact_pin, receipt_pin, plan, inbox):
    """Retain a byte-pinned delivery independently of Docker or installation.

    Neither the received metadata nor the local copy is an authority grant.
    The staging copy is private, never added to a release payload or logs.
    Every reuse rechecks both independent pins and all attached bytes.
    """
    check(HEX.fullmatch(artifact_pin or "") and HEX.fullmatch(receipt_pin or ""),
          "CORE_INDEPENDENT_PINS_REQUIRED")
    check(inbox.is_absolute() and inbox.parent.resolve()==inbox.parent
          and inbox.parent.is_dir(), "CORE_INBOX_PARENT_UNSAFE")
    paths=delivery_files(delivery)
    received=receive(kit,delivery,artifact_pin,receipt_pin,plan,"UNBOUND_REVIEW")
    check(received["actualImportVerified"] is False and
          received["genesisAuthorized"] is False, "CORE_RECEIPT_SCOPE")
    # Directory is created only after the supplied delivery passes metadata
    # validation. It is separate from review runtime and old deployment.
    inbox.mkdir(mode=0o700,exist_ok=True)
    private_directory(inbox)
    fd=os.open(inbox/".lock",os.O_RDWR|os.O_CREAT|os.O_NOFOLLOW,0o600)
    try:
        fcntl.flock(fd,fcntl.LOCK_EX)
        final=inbox/receipt_pin
        def verify_copy(root):
            private_directory(root)
            check({p.name for p in root.iterdir()}==set(FILES),"CORE_INBOX_FILE_SET")
            for p in delivery_files(root).values():
                s=p.lstat()
                check(s.st_uid==os.getuid() and s.st_mode & 0o077==0,
                      "CORE_INBOX_FILE_PERMISSIONS")
            return receive(kit,root,artifact_pin,receipt_pin,plan,"UNBOUND_REVIEW")
        if final.exists() or final.is_symlink():
            result=verify_copy(final)
            reused=True
        else:
            # Copy to a new private sibling then verify the copied bytes,
            # not just the mutable source, before atomic publication.
            with tempfile.TemporaryDirectory(prefix=".core-intake-",dir=inbox) as temp:
                root=type(inbox)(temp).resolve()/"payload"
                root.mkdir(mode=0o700)
                copied=0
                for name,src in paths.items():
                    with src.open("rb") as inp, (root/name).open("xb") as out:
                        for block in iter(lambda:inp.read(1024*1024),b""):
                            copied+=len(block)
                            check(copied<=MAX_DELIVERY_BYTES,"CORE_DELIVERY_TOO_LARGE")
                            out.write(block)
                        out.flush()
                        os.fsync(out.fileno())
                    (root/name).chmod(0o600)
                verified=verify_copy(root)
                check({k:v for k,v in verified.items() if k!="deliveryPath"}==
                      {k:v for k,v in received.items() if k!="deliveryPath"},
                      "CORE_INBOX_RECEIPT_CONFLICT")
                check(not final.exists() and not final.is_symlink(),"CORE_INBOX_OCCUPIED")
                root.rename(final)
                dfd=os.open(inbox,os.O_RDONLY)
                try:os.fsync(dfd)
                finally:os.close(dfd)
            result=verify_copy(final)
            reused=False
        # Compare all metadata except the expected change in delivery path.
        check({k:v for k,v in result.items() if k!="deliveryPath"}==
              {k:v for k,v in received.items() if k!="deliveryPath"},
              "CORE_INBOX_RECEIPT_CONFLICT")
        return {**result,"staged":True,"reused":reused,
                "status":"STAGED_PENDING_AUTHORITY_AND_ACTUAL_IMPORT",
                "importAuthorized":False,"applicationStartupAllowed":False,
                "ownerBootstrapAllowed":False}
    finally:
        os.close(fd)
