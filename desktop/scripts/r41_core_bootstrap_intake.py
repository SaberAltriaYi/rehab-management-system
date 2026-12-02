"""Receive a maintainer delivery without authorizing a Core SQL import.

Independent operator-supplied pins are required for the artifact and the
maintainer receipt. Original build/import logs are mandatory attachments.
No builder, SQL execution, license, trust or genesis mutation here.
"""
import json
from r41_stage_kit import check, member, sha256, HEX
from r41_fresh_install_inputs import bootstrap_metadata, ledger

CORE_REVISION = "e81e9ccaa9748c4b2c7874ba31acf8595df21c6e"
RECEIPT_SCHEMA = "rehab.r41.core-maintainer-delivery/1"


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
