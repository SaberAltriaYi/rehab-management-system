"""Exercise only orchestration of inert stage statuses. No SQL or services."""
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock

from r41_fresh_continuation import advance, digest, UnboundAuthority
from r41_fresh_install import Installer, atomic, encode


def initial():
    p={"candidateId":"TEST_ONLY","manifestSha256":"a"*64,
       "project":"test-only","runtime":"/test-only",
       "volumeSlots":[{"name":"test-only_core-db"}],
       "network":{"name":"test-only_default"}}
    return {"phase":"WAITING_CORE_BOOTSTRAP","operationId":"0"*32,"plan":p,
            "coreDeliveryReceipt":{
                **{k:p[k] for k in ("candidateId","manifestSha256","project","runtime")},
                "operationId":"0"*32,
                "status":"RECEIVED_PENDING_AUTHORITY_AND_ACTUAL_IMPORT",
                "actualImportVerified":False,"genesisAuthorized":False,
                "deliveryPath":"/test-only/inert-input",
                "maintainerReceiptSha256":"b"*64,"bootstrap":{"sha256":"c"*64}},
            "hepDatabaseReceipt":{"database":"rehab_hep"},
            "redisHealth":"AUTHENTICATED_PONG",
            "receipts":{n:{"testOnly":n} for n in
                ("test-only_core-db","test-only_default","test-only-redis-1","test-only-hep-db-1")}}


class InertAuthority:
    """In-memory event recorder. Does not produce a real installation receipt."""
    def __init__(self):
        self.status={}
        self.calls=[]
        self.requests={}
        self.raise_on_begin=False

    def observe(self,stage,request):
        self.requests[stage]=digest(request)
        return {"status":self.status.get(stage,"NOT_STARTED"),
                "requestId":self.requests[stage],"receiptSha256":digest(["inert",stage])}

    def begin(self,stage,request):
        self.calls.append((stage,digest(request)))
        if self.raise_on_begin:
            raise RuntimeError("inert failure")


class ContinuationTest(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.path=Path(self.temp.name)/"journal.json"
        self.state=initial()
        self.authority=InertAuthority()
        self.revalidate=Mock()
        self.save()

    def save(self):
        atomic(self.path,encode(self.state))

    def run_stage(self):
        return advance(self.state,self.save,self.authority,self.revalidate)

    def reload(self):
        self.state=json.loads(self.path.read_text())

    def complete(self,stage):
        self.assertEqual(self.run_stage()["stage"],stage)
        self.authority.status[stage]="DONE"

    def test_missing_delivery_no_authority_call(self):
        self.state.pop("coreDeliveryReceipt")
        self.assertEqual(self.run_stage()["reason"],"AUTHORIZED_FULL_CORE_BOOTSTRAP_REQUIRED")
        self.assertEqual(self.authority.requests,{})
        self.revalidate.assert_not_called()

    def test_production_adapter_unbound(self):
        self.authority=UnboundAuthority()
        self.assertEqual(self.run_stage()["reason"],"CORE_APPROVED_IMPORT_EXECUTOR_REQUIRED")
        self.assertEqual(self.state["continuation"]["steps"],{})

    def test_failed_import_no_app_start(self):
        self.authority.raise_on_begin=True
        self.assertEqual(self.run_stage()["status"],"UNKNOWN")
        self.reload()
        self.authority.status["core_import"]="FAILED"
        self.assertEqual(self.run_stage()["status"],"FAILED")
        self.assertEqual([s for s,_ in self.authority.calls],["core_import"])
        self.assertNotIn("applications",self.authority.requests)

    def test_lost_return_and_restart_no_repeat(self):
        self.authority.raise_on_begin=True
        self.assertEqual(self.run_stage()["status"],"UNKNOWN")
        self.reload()
        self.authority.raise_on_begin=False
        self.assertEqual(self.run_stage()["reason"],"CONTINUATION_RETRY_NOT_AUTHORIZED")
        self.authority.status["core_import"]="DONE"
        self.assertEqual(self.run_stage()["stage"],"core_readback")
        self.reload()
        self.authority.status["core_readback"]="DONE"
        self.assertEqual(self.run_stage()["stage"],"applications")
        self.assertEqual([s for s,_ in self.authority.calls],
                         ["core_import","core_readback","applications"])

    def test_only_authoritative_retry_same_key(self):
        self.complete("core_import")
        self.authority.status["core_import"]="RETRYABLE"
        self.reload()
        self.assertEqual(self.run_stage()["status"],"AWAITING_READBACK")
        self.assertEqual(len(self.authority.calls),2)
        self.assertEqual(self.authority.calls[0],self.authority.calls[1])

    def test_readback_failure_prevents_apps(self):
        self.complete("core_import")
        self.complete("core_readback")
        self.authority.status["core_readback"]="FAILED"
        self.assertEqual(self.run_stage()["stage"],"core_readback")
        self.assertNotIn("applications",self.authority.requests)

    def test_owner_and_v2_not_automatically_initialized(self):
        for stage in ("core_import","core_readback","applications"):
            self.complete(stage)
        for stage in ("owner","v2"):
            self.authority.status[stage]="NEEDS_LOCAL_AUTH"
            self.assertEqual(self.run_stage()["status"],"WAITING_LOCAL_AUTH")
            self.reload()
            self.assertEqual(self.run_stage()["stage"],stage)
            self.authority.status[stage]="DONE"
        self.assertEqual(self.run_stage()["stage"],"independent_business_review")
        self.reload()
        self.assertEqual(self.run_stage()["stage"],"independent_business_review")
        self.assertEqual([s for s,_ in self.authority.calls],
                         ["core_import","core_readback","applications"])

    def test_no_owner_prompt_without_ready_local_entry(self):
        for stage in ("core_import","core_readback","applications"):
            self.complete(stage)
        result=self.run_stage()
        self.assertEqual(result["stage"],"owner")
        self.assertEqual(result["status"],"BLOCKED")
        self.assertNotIn("owner",self.state["continuation"]["steps"])

    def test_completed_stage_disappears(self):
        self.complete("core_import")
        self.complete("core_readback")
        self.authority.status["core_import"]="NOT_STARTED"
        self.assertEqual(self.run_stage()["reason"],"CONTINUATION_COMPLETED_STATE_NOT_CONFIRMED")

    def test_target_binding_drift(self):
        self.complete("core_import")
        self.state["receipts"]["test-only_core-db"]={"testOnly":"different"}
        with self.assertRaisesRegex(ValueError,"CONTINUATION_BINDING_CHANGED"):
            self.run_stage()

    def test_revalidation_failure_no_authority(self):
        self.revalidate.side_effect=ValueError("inert drift")
        with self.assertRaisesRegex(ValueError,"inert drift"):
            self.run_stage()
        self.assertEqual(self.authority.requests,{})

    def test_unexpected_completion_not_adopted(self):
        self.authority.status["core_import"]="DONE"
        with self.assertRaisesRegex(ValueError,"CONTINUATION_UNEXPECTED_COMPLETION"):
            self.run_stage()

    def test_persist_intent_before_call(self):
        def fail_save():
            if self.state.get("continuation",{}).get("steps"):
                raise OSError("inert disk failure")
            self.save()
        with self.assertRaises(OSError):
            advance(self.state,fail_save,self.authority,self.revalidate)
        self.assertEqual(self.authority.calls,[])

    def test_installer_entry_missing_delivery(self):
        i=Installer.__new__(Installer)
        i.state=initial()
        i.state.pop("coreDeliveryReceipt")
        i.save=Mock()
        i.check_resources=Mock()
        self.assertEqual(i.continue_install()["reason"],"AUTHORIZED_FULL_CORE_BOOTSTRAP_REQUIRED")
        i.check_resources.assert_called_once()
        i.save.assert_not_called()

    def test_native_readback_requires_observed_import(self):
        native=Mock()
        self.authority=UnboundAuthority()
        r=advance(self.state,self.save,self.authority,self.revalidate,native_readback=native)
        self.assertEqual(r["reason"],"CORE_APPROVED_IMPORT_EXECUTOR_REQUIRED")
        native.assert_not_called()

    def test_native_stage_dispatch_inert(self):
        # Pure callback routing test. No real SQL, resource, or authority.
        self.complete("core_import")
        evidence={"operationId":self.state["operationId"],
                  "manifestSha256":self.state["plan"]["manifestSha256"],
                  "database":"rehab_core","migrationRows":50,"baselineRows":19,
                  "installationVerified":False,"genesisAuthorized":False}
        native=Mock(return_value=evidence)
        start=Mock(return_value={"status":"AWAITING_READBACK"})
        self.authority.status["applications"]="READY_FOR_NATIVE_START"
        result=advance(self.state,self.save,self.authority,self.revalidate,
                       native_readback=native,native_start=start)
        self.assertEqual(result["stage"],"applications")
        self.assertEqual(result["nativeLifecycleStatus"],"AWAITING_READBACK")
        self.assertEqual(self.state["continuation"]["steps"]["core_readback"]["receiptSha256"],digest(evidence))
        native.assert_called_once()
        start.assert_called_once()
        # After application intent, rely on the actual authority's
        # reconciliation; do not re-run the empty-database predicate.
        self.authority.status["core_readback"]="UNAVAILABLE"
        self.reload()
        result=advance(self.state,self.save,self.authority,self.revalidate,
                       native_readback=native,native_start=start)
        self.assertEqual(result["stage"],"core_readback")
        native.assert_called_once()
        start.assert_called_once()

    def test_create_dispatch_keeps_stage_pending(self):
        # Inert routing only; never supply this observation to a real
        # installation authority or execute a Docker command.
        self.complete("core_import")
        self.complete("core_readback")
        original=self.authority.observe
        def observe(stage,request):
            row=original(stage,request)
            if stage=="applications":
                row.update(status="READY_FOR_NATIVE_CREATE",configuration={"inert":True})
            return row
        self.authority.observe=observe
        def create(request,configuration):
            self.assertEqual(self.state["continuation"]["steps"]["applications"]["status"],"INTENT")
            return {"status":"PREPARED_STOPPED"}
        creator=Mock(side_effect=create)
        result=advance(self.state,self.save,self.authority,self.revalidate,
                       native_create=creator)
        creator.assert_called_once()
        self.assertEqual(result["nativeCreationStatus"],"PREPARED_STOPPED")
        self.assertEqual(self.state["continuation"]["steps"]["applications"]["status"],"INTENT")
        self.assertNotIn("owner",self.state["continuation"]["steps"])

    def test_preparation_and_cleanup_refuse_unreconciled_intent(self):
        i=Installer.__new__(Installer)
        i.state=initial()
        i.state["continuation"]={"steps":{"core_import":{"status":"INTENT"}}}
        with self.assertRaisesRegex(ValueError,"INSTALL_CONTINUATION_IN_PROGRESS"):
            i.prepare()
        with self.assertRaisesRegex(ValueError,"INSTALL_CONTINUATION_REQUIRES_AUTHORITY_RECONCILIATION"):
            i.cleanup()


    def test_native_diagnostic_cannot_authorize_retry(self):
        self.authority.raise_on_begin=True
        self.assertEqual(self.run_stage()["status"],"UNKNOWN")
        self.reload()
        self.authority.status["core_import"]="RETRYABLE"
        entry=self.state["continuation"]["steps"]["core_import"]
        diagnostic={"requestId":entry["requestId"],"operationId":self.state["operationId"],
                    "status":"STRUCTURE_MATCHES_IMPORT_OUTCOME_UNCONFIRMED",
                    "importCompletionAuthorized":False,"retryAuthorized":False}
        observer=Mock(return_value=diagnostic)
        r=advance(self.state,self.save,self.authority,self.revalidate,native_reconcile=observer)
        self.assertEqual(r["reason"],"CORE_IMPORT_REQUIRES_AUTHORITATIVE_RECONCILIATION")
        self.assertEqual(entry["status"],"OUTCOME_UNKNOWN")
        self.assertEqual(len(self.authority.calls),1)
        self.assertEqual(entry["lastDiagnostic"],diagnostic)


if __name__=="__main__":
    unittest.main()
