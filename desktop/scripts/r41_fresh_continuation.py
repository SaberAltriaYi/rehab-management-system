"""Post-intake installation orchestration, not a database executor.

All observations and mutations belong to the project's independently
authorized stage adapters. A journal, digest, caller flag or test double
is never sufficient authority to import SQL, enroll Owner or create V2.
The production adapter remains unbound until such an interface exists.
"""
from __future__ import annotations
import hashlib
import json
from r41_stage_kit import check, HEX

STAGES = (
    ("core_import", "CORE_APPROVED_IMPORT_EXECUTOR_REQUIRED"),
    ("core_readback", "CORE_AUTHENTICATED_DATABASE_READBACK_REQUIRED"),
    ("applications", "R41_FIXED_TARGET_APPLICATION_START_EXECUTOR_REQUIRED"),
    ("owner", "R41_NATIVE_OWNER_LOCAL_ENROLLMENT_REQUIRED"),
    ("v2", "V2_GENESIS_REQUIRES_VERIFIED_INSTALLATION_PLAN"),
)


def digest(value):
    return hashlib.sha256(json.dumps(value,sort_keys=True,separators=(",",":")).encode()).hexdigest()


def binding(state):
    plan=state["plan"]
    delivery=state.get("coreDeliveryReceipt")
    check(isinstance(delivery,dict),"AUTHORIZED_FULL_CORE_BOOTSTRAP_REQUIRED")
    check(all(delivery.get(k)==plan[k] for k in
              ("candidateId","manifestSha256","project","runtime"))
          and delivery.get("operationId")==state["operationId"],
          "CONTINUATION_DELIVERY_TARGET_MISMATCH")
    check(delivery.get("status")=="RECEIVED_PENDING_AUTHORITY_AND_ACTUAL_IMPORT"
          and delivery.get("actualImportVerified") is False
          and delivery.get("genesisAuthorized") is False,
          "CONTINUATION_DELIVERY_SCOPE")
    pins=[delivery.get("maintainerReceiptSha256"),delivery.get("bootstrap",{}).get("sha256")]
    check(all(isinstance(p,str) and HEX.fullmatch(p) for p in pins),
          "CONTINUATION_DELIVERY_PINS")
    hep=state.get("hepDatabaseReceipt")
    check(isinstance(hep,dict) and hep.get("database")=="rehab_hep",
          "CONTINUATION_HEP_DATABASE_REQUIRED")
    check(state.get("redisHealth")=="AUTHENTICATED_PONG",
          "CONTINUATION_REDIS_REQUIRED")
    # Bind the original resource preparation receipts. Future official
    # adapters may add service receipts; those must be independently
    # verified by the adapter and are not a reason to change import identity.
    names={v["name"] for v in plan["volumeSlots"]} | {
        plan["network"]["name"],plan["project"]+"-redis-1",
        plan["project"]+"-hep-db-1"}
    check(names <= set(state["receipts"]),"CONTINUATION_RESOURCE_RECEIPTS_REQUIRED")
    initial={n:state["receipts"][n] for n in sorted(names)}
    return {"operationId":state["operationId"],"project":plan["project"],
            "runtime":plan["runtime"],"manifestSha256":plan["manifestSha256"],
            "candidateId":plan["candidateId"],"deliveryDigest":digest(delivery),
            "hepReceiptDigest":digest(hep),"resourceReceiptDigest":digest(initial)}


class UnboundAuthority:
    """Production wiring intentionally has no command/plugin override.

    Existing single-Core launcher and Owner CLI are not a qualified
    multi-service fresh-install authority. No SQL, shell, Docker, key,
    credential, HTTP mutation or V2 initialization is called here.
    """
    def observe(self,stage,request):
        return {"status":"UNAVAILABLE"}

    def begin(self,stage,request):
        raise ValueError(dict(STAGES)[stage])


def advance(state, save, authority, revalidate_delivery, *,
            native_readback=None, native_create=None, native_start=None,
            native_reconcile=None):
    """Advance only from independently observed, operation-bound outcomes.

    The injected authority interface is an internal implementation seam,
    not a user-supplied executable or authorization mechanism. Callers
    must provide the real authorized adapters; the CLI uses UnboundAuthority.
    In tests, only inert fake operations are used.
    """
    check(state["phase"]=="WAITING_CORE_BOOTSTRAP",
          "CONTINUATION_REQUIRES_ACTIVE_REVIEW")
    if not state.get("coreDeliveryReceipt"):
        return {"stage":"core_import","status":"BLOCKED",
                "reason":"AUTHORIZED_FULL_CORE_BOOTSTRAP_REQUIRED"}
    key=binding(state)
    # Verify stored C11 intake receipt and source bytes before any authority
    # call, on every continuation. No caller-asserted ready flags.
    revalidate_delivery()
    journal=state.get("continuation")
    if journal is None:
        journal={"schema":"rehab.r41.continuation/1","binding":key,"steps":{}}
        state["continuation"]=journal
        save()
    check(journal["schema"]=="rehab.r41.continuation/1" and
          journal["binding"]==key,"CONTINUATION_BINDING_CHANGED")
    steps=journal["steps"]
    check(set(steps)<=set(dict(STAGES)),"CONTINUATION_UNKNOWN_STAGE")
    previous=None
    for stage,blocked in STAGES:
        request={"binding":key,"stage":stage,"previousReceipt":previous}
        if stage=="core_import":
            delivery=state["coreDeliveryReceipt"]
            request["input"]={"deliveryPath":delivery["deliveryPath"],
                 "bootstrapSha256":delivery["bootstrap"]["sha256"],
                 "maintainerReceiptSha256":delivery["maintainerReceiptSha256"],
                 "database":"rehab_core"}
        request_id=digest(request)
        entry=steps.get(stage)
        if entry is not None:
            check(entry["requestId"]==request_id,"CONTINUATION_REQUEST_CHANGED")
        # The installer already owns a native read-only Core qualification
        # method. Once the real import authority has independently observed
        # DONE, use that method instead of demanding a second importer.
        # Never repeat the startup-empty checks after apps may have written.
        if stage=="core_readback" and native_readback is not None and "applications" not in steps:
            check(steps["core_import"]["status"]=="DONE",
                  "CONTINUATION_CORE_IMPORT_REQUIRED")
            if entry is None:
                entry={"requestId":request_id,"status":"INTENT"}
                steps[stage]=entry
                save()
            try:
                evidence=native_readback()
                check(evidence["operationId"]==key["operationId"] and
                      evidence["manifestSha256"]==key["manifestSha256"] and
                      evidence["database"]=="rehab_core" and
                      evidence["migrationRows"]==50 and evidence["baselineRows"]==19 and
                      evidence["installationVerified"] is False and
                      evidence["genesisAuthorized"] is False,
                      "CONTINUATION_NATIVE_READBACK_SCOPE")
                receipt=digest(evidence)
                check(entry.get("receiptSha256",receipt)==receipt,
                      "CONTINUATION_RECEIPT_CHANGED")
            except Exception:
                return {"stage":stage,"status":"BLOCKED",
                        "reason":"CONTINUATION_NATIVE_DATABASE_READBACK_FAILED"}
            entry.update(status="DONE",receiptSha256=receipt,readback=evidence)
            save()
            previous=receipt
            continue
        observation=authority.observe(stage,request)
        status=observation.get("status")
        if stage=="core_import" and entry is not None and "applications" not in steps and native_reconcile is not None and status in (
                "UNAVAILABLE","UNKNOWN","FAILED","NOT_STARTED","RETRYABLE"):
            # Read-only diagnosis is deliberately not an importer receipt.
            # Even an apparently complete schema cannot advance this
            # stage or justify replay of an interrupted import.
            if status!="UNAVAILABLE":
                check(observation.get("requestId")==request_id,
                      "CONTINUATION_OBSERVATION_MISMATCH")
            evidence=native_reconcile()
            check(evidence.get("requestId")==request_id and
                  evidence.get("operationId")==key["operationId"] and
                  evidence.get("importCompletionAuthorized") is False and
                  evidence.get("retryAuthorized") is False,
                  "CONTINUATION_CORE_DIAGNOSTIC_SCOPE")
            entry["lastDiagnostic"]=evidence
            save()
            return {"stage":stage,"status":"BLOCKED",
                    "reason":"CORE_IMPORT_REQUIRES_AUTHORITATIVE_RECONCILIATION",
                    "diagnostic":evidence}
        if status=="UNAVAILABLE":
            return {"stage":stage,"status":"BLOCKED","reason":blocked}
        # Every other observation is scoped to the exact idempotency key.
        check(observation.get("requestId")==request_id,
              "CONTINUATION_OBSERVATION_MISMATCH")
        if status=="DONE":
            receipt=observation.get("receiptSha256")
            check(isinstance(receipt,str) and HEX.fullmatch(receipt),
                  "CONTINUATION_RECEIPT_INVALID")
            # A completed operation is never accepted without a durable
            # local intent (foreign operations are not adopted).
            check(entry is not None,"CONTINUATION_UNEXPECTED_COMPLETION")
            check(entry.get("receiptSha256",receipt)==receipt,
                  "CONTINUATION_RECEIPT_CHANGED")
            entry.update(status="DONE",receiptSha256=receipt)
            save()
            previous=receipt
            continue
        if entry is not None and entry.get("status")=="DONE":
            return {"stage":stage,"status":"BLOCKED","reason":"CONTINUATION_COMPLETED_STATE_NOT_CONFIRMED"}
        if status=="NEEDS_LOCAL_AUTH":
            check(stage in ("owner","v2"),"CONTINUATION_UNEXPECTED_AUTH_REQUEST")
            if entry is None:
                steps[stage]={"requestId":request_id,"status":"LOCAL_INTENT"}
                save()
            return {"stage":stage,"status":"WAITING_LOCAL_AUTH","reason":blocked}
        if status=="READY_FOR_NATIVE_CREATE":
            # Configuration is supplied by the same independently
            # observing authority, not by an external CLI flag or
            # caller-authored journal. No SQL or service starts here.
            check(stage=="applications" and native_create is not None
                  and isinstance(observation.get("configuration"),dict),
                  "CONTINUATION_NATIVE_CREATE_UNAVAILABLE")
            if entry is None:
                steps[stage]={"requestId":request_id,"status":"INTENT"}
                save()
            try:
                result=native_create(request,observation["configuration"])
            except Exception:
                steps[stage]["status"]="OUTCOME_UNKNOWN"
                save()
                return {"stage":stage,"status":"UNKNOWN",
                        "reason":"CONTINUATION_NATIVE_CREATE_RESULT_UNKNOWN"}
            return {"stage":stage,"status":"AWAITING_READBACK",
                    "reason":"CONTINUATION_AUTHORITY_READBACK_REQUIRED",
                    "nativeCreationStatus":result["status"]}
        if status=="READY_FOR_NATIVE_START":
            # Only the formal authority may report that it has provisioned
            # and admitted the exact application containers. This is not
            # an authorization derived from a local journal or delivery.
            check(stage=="applications" and native_start is not None,
                  "CONTINUATION_NATIVE_START_UNAVAILABLE")
            if entry is None:
                steps[stage]={"requestId":request_id,"status":"INTENT"}
                save()
            try:
                result=native_start(authority,request)
            except Exception:
                steps[stage]["status"]="OUTCOME_UNKNOWN"
                save()
                return {"stage":stage,"status":"UNKNOWN","reason":"CONTINUATION_NATIVE_START_RESULT_UNKNOWN"}
            return {"stage":stage,"status":"AWAITING_READBACK",
                    "reason":"CONTINUATION_AUTHORITY_READBACK_REQUIRED",
                    "nativeLifecycleStatus":result["status"]}
        if status in ("IN_PROGRESS","UNKNOWN","FAILED"):
            return {"stage":stage,"status":status,
                    "reason":"CONTINUATION_RECONCILE_WITH_AUTHORITY"}
        # NOT_STARTED is sufficient for a first attempt only. After an
        # intent was persisted, ambiguous absence never causes replay.
        # The authoritative adapter must explicitly reconcile as RETRYABLE.
        if entry is not None and status!="RETRYABLE":
            return {"stage":stage,"status":"BLOCKED","reason":"CONTINUATION_RETRY_NOT_AUTHORIZED"}
        check(status in ("NOT_STARTED","RETRYABLE") and
              (status!="RETRYABLE" or entry is not None),
              "CONTINUATION_STATUS_INVALID")
        # Owner and V2 are never automatically initialized or retried.
        # The real local enrollment/verified genesis interfaces must own
        # this action, then supply an authenticated status receipt.
        if stage in ("owner","v2"):
            # NOT_STARTED is not evidence that the local interactive
            # entry is ready. Only a real NEEDS_LOCAL_AUTH observation
            # may create the local enrollment intent.
            return {"stage":stage,"status":"BLOCKED","reason":blocked}
        steps[stage]={"requestId":request_id,"status":"INTENT"}
        save()
        try:
            authority.begin(stage,request)
        except Exception:
            # Never leak a credential or raw executor error into journal.
            # Read back via the authority next time before any retry.
            steps[stage]["status"]="OUTCOME_UNKNOWN"
            save()
            return {"stage":stage,"status":"UNKNOWN","reason":"CONTINUATION_EXECUTOR_RESULT_UNKNOWN"}
        # An exit code or returned token is not a DB success receipt.
        # The next call must observe the actual result.
        return {"stage":stage,"status":"AWAITING_READBACK","reason":"CONTINUATION_AUTHORITY_READBACK_REQUIRED"}
    return {"stage":"independent_business_review","status":"PENDING",
            "reason":"R41_INDEPENDENT_REGISTRATION_APPROVAL_AND_LOGIN_REQUIRED"}
