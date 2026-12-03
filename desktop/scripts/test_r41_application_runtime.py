"""Lifecycle and readback tests; no actual application start or SQL."""
import json
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch
from r41_application_runtime import ORDER, start_next, review_scope, probe
from r41_fresh_install_inputs import NEW


class ApplicationRuntimeTest(unittest.TestCase):
    def setUp(self):
        project=NEW["review"]
        p={"mode":"review","project":project,"publishedPorts":[],
           "network":{"internal":True}}
        self.i=SimpleNamespace(plan=p,project=project,
            root=Path.home()/"my-project/rehab-runtime"/project,
            state={"plan":p,"phase":"WAITING_CORE_BOOTSTRAP",
                   "continuation":{"steps":{"core_import":{"status":"DONE"},
                                            "core_readback":{"status":"DONE"}}},
                   "hepDatabaseReceipt":{"database":"rehab_hep"},
                   "redisHealth":"AUTHENTICATED_PONG","deployment":"TEST_ONLY_DEPLOYMENT"},
            docker=Mock(),save=Mock())
        self.rows={s:{"id":str(n)*64,"imageId":"TEST_ONLY_"+s,"state":"created"}
                   for n,s in enumerate(ORDER,1)}
        self.authority=Mock()
        self.authority.require_application_start.return_value="TEST_ONLY_DEPLOYMENT"
        self.request={"inertTestOnly":True}
        for name,value in (("native_images",{}),("inspect_prepared",self.rows),
                           ("probe",{"ready":True})):
            m=patch("r41_application_runtime."+name,return_value=value)
            setattr(self,name,m.start())
            self.addCleanup(m.stop)

    def start(self):
        return start_next(self.i,self.authority,self.request)

    def test_missing_database_stops_before_any_docker(self):
        self.i.state["continuation"]["steps"].pop("core_readback")
        with self.assertRaisesRegex(ValueError,"APP_VERIFIED_DATABASE_OUTCOMES_REQUIRED"):
            self.start()
        self.i.docker.assert_not_called()
        self.authority.require_application_start.assert_not_called()

    def test_old_target_refused(self):
        self.i.plan["mode"]="daily"
        with self.assertRaisesRegex(ValueError,"APP_REVIEW_SCOPE"):
            review_scope(self.i)

    def test_authority_denial_no_start(self):
        self.authority.require_application_start.side_effect=ValueError("inert refusal")
        with self.assertRaisesRegex(ValueError,"inert refusal"):
            self.start()
        self.i.docker.assert_not_called()

    def test_intent_persisted_before_native_start(self):
        def run(*args):
            self.i.save.assert_called()
            self.assertEqual(self.i.state["applicationStartIntents"]["staff"]["status"],"INTENT")
        self.i.docker.side_effect=run
        self.assertEqual(self.start()["service"],"staff")
        self.i.docker.assert_called_once_with("start",self.rows["staff"]["id"])

    def test_started_service_read_back_then_next(self):
        self.start()
        self.rows["staff"]["state"]="running"
        self.assertEqual(self.start()["service"],"core")
        self.assertEqual(self.i.state["applicationStartIntents"]["staff"]["status"],"READY")
        self.assertEqual(self.i.docker.call_count,2)
        self.i.docker.assert_called_with("start",self.rows["core"]["id"])

    def test_probe_failure_no_downstream_start_or_restart(self):
        self.start()
        self.rows["staff"]["state"]="running"
        self.probe.side_effect=ValueError("INSTALL_DOCKER_EXEC_FAILED")
        self.assertEqual(self.start()["status"],"WAITING_FOR_NATIVE_READBACK")
        self.assertEqual(self.i.docker.call_count,1)

    def test_lost_outcome_requires_authoritative_reconciliation(self):
        self.i.docker.side_effect=ValueError("inert lost response")
        with self.assertRaises(ValueError):
            self.start()
        self.i.docker.side_effect=None
        self.authority.require_reconciled_restart.side_effect=ValueError("inert no retry")
        with self.assertRaisesRegex(ValueError,"inert no retry"):
            self.start()
        self.assertEqual(self.i.docker.call_count,1)

    def test_unowned_running_container_not_adopted(self):
        self.rows["staff"]["state"]="running"
        with self.assertRaisesRegex(ValueError,"APP_RUNNING_WITHOUT_START_INTENT"):
            self.start()
        self.i.docker.assert_not_called()

    def test_exact_start_order_and_no_second_initialization(self):
        for s in ORDER:
            self.assertEqual(self.start()["service"],s)
            self.rows[s]["state"]="running"
        result=self.start()
        self.assertEqual(result["status"],"READY_PREGENESIS")
        self.assertFalse(result["ownerInitialized"])
        self.assertFalse(result["genesisAuthorized"])
        self.assertFalse(result["installationVerified"])
        self.assertEqual(self.i.docker.call_count,4)
        self.assertEqual(self.start(),result)
        self.assertEqual(self.i.docker.call_count,4)


class NativeStatusTest(unittest.TestCase):
    def test_reject_nonfrozen_stale_and_wrong_deployment(self):
        rows={"staff":{"id":"test","state":"running"},"core":{"state":"running"}}
        state={"scope":"LOCAL_EVIDENCE_ONLY","schema":"rehab.maintenance/2",
               "deployment":"test-only","mode":"FROZEN","trusted":False,"revision":0,
               "digest":None,"observed_at_ms":10000,"active_mutations":0,"active_jobs":0}
        for change in ({"mode":"NORMAL"},{"observed_at_ms":1},{"deployment":"other"},
                       {"schema":"rehab.v6.maintenance/1"},{"active_mutations":1}):
            with self.subTest(change=change):
                i=SimpleNamespace(docker=Mock(side_effect=["",json.dumps({**state,**change})]))
                with self.assertRaisesRegex(ValueError,"APP_NATIVE_PREGENESIS_STATE_REQUIRED"):
                    probe(i,rows,"core","test-only",10000)

    def test_frozen_native_status_accepted_not_genesis(self):
        rows={"staff":{"id":"test","state":"running"},"core":{"state":"running"}}
        state={"scope":"LOCAL_EVIDENCE_ONLY","schema":"rehab.maintenance/2",
               "deployment":"test-only","mode":"FROZEN","trusted":False,"revision":0,
               "digest":None,"observed_at_ms":10000,"active_mutations":0,"active_jobs":0}
        i=SimpleNamespace(docker=Mock(side_effect=["",json.dumps(state)]))
        r=probe(i,rows,"core","test-only",10000)
        self.assertEqual(r["revision"],0)
        self.assertFalse(r["trusted"])


if __name__=="__main__":
    unittest.main()
