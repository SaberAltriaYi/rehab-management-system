"""Lifecycle and readback tests; no actual application start or SQL."""
import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch
from r41_application_runtime import (ORDER, start_next, review_scope, probe,
    application_binds, native_create_args, configuration_files,
    validate_application_environment, validate_signed_material)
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


class NativeCreationTest(unittest.TestCase):
    """Pure configuration tests; no signing material, authority or SQL."""
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root=Path(self.temp.name).resolve()
        self.config=self.root/"application-config"
        self.config.mkdir(mode=0o700)
        self.i=SimpleNamespace(root=self.root,project="inert-test",network="inert-test-net",
            plan={"images":{s:"sha256:"+"a"*64 for s in ORDER},
                  "platforms":{s:"linux/arm64" for s in ORDER},
                  "volumeSlots":[{"service":"motion","name":"inert-test-data","destination":"/data"}]},
            state={"receipts":{"inert-test-staff-1":{"id":"b"*64}}},
            inspect=Mock(return_value="b"*64),labels=lambda:["--label","test-only=true"])
        self.deployment="INERT_TEST_DEPLOYMENT"
        self.motion_env={
            "REHAB_V6_GATE_ENABLED":"true",
            "REHAB_V6_GATE_DIRECTORY":"/run/r8-policy",
            "REHAB_V6_GATE_PUBLIC_KEY_FILE":"/run/r8-policy/public.pem",
            "REHAB_MAINTENANCE_V2_ENABLED":"true",
            "REHAB_MAINTENANCE_V2_DIRECTORY":"/run/r41-v2-policy",
            "REHAB_MAINTENANCE_V2_PUBLIC_KEY_FILE":"/run/r41-v2-public.pem",
            "REHAB_MAINTENANCE_V2_STATE_FILE":"/run/r41-v2-state/checkpoint.json",
            "REHAB_MAINTENANCE_V2_DEPLOYMENT":self.deployment,
            "OPENAI_ENABLE_AI_ANALYSIS":"false",
            "REHAB_CORE_BRIDGE_TOKEN":"INERT_PARSER_TEST_ONLY"}

    def write_env(self,extra=""):
        p=self.config/"motion.env"
        p.write_text("".join(k+"="+v+"\n" for k,v in self.motion_env.items())+extra)
        p.chmod(0o600)

    def test_missing_config_material_is_not_admitted(self):
        with self.assertRaisesRegex(ValueError,"APP_CREATE_MATERIAL_REQUIRED"):
            configuration_files(self.i)

    def test_real_native_crypto_rejects_missing_material(self):
        # Native Node crypto executes against an empty private test
        # directory. No signing fixture or trusted credential is created.
        with self.assertRaisesRegex(ValueError,"APP_CREATE_SIGNED_MATERIAL_INVALID"):
            validate_signed_material(self.i)

    def test_native_create_no_arbitrary_command_or_published_ports(self):
        for service in ORDER:
            declaration={"service":service,"binds":application_binds(self.config,service)}
            args=native_create_args(self.i,service,declaration)
            self.assertEqual(args[0],"create")
            self.assertEqual(args[-1],self.i.plan["images"][service])
            self.assertNotIn("--entrypoint",args)
            self.assertNotIn("--privileged",args)
            self.assertNotIn("--publish",args)
            self.assertNotIn("--publish-all",args)
            self.assertEqual(args[args.index("--network")+1],
                             self.i.network if service=="staff" else "container:"+"b"*64)
            if service=="motion":
                self.assertIn("type=volume,src=inert-test-data,dst=/data,volume-nocopy",args)

    def test_foreign_bind_refused(self):
        declaration={"service":"staff","binds":application_binds(self.config,"staff")}
        declaration["binds"][0]["source"]="/tmp/foreign"
        with self.assertRaisesRegex(ValueError,"APP_CREATE_FIXED_BINDS_REQUIRED"):
            native_create_args(self.i,"staff",declaration)

    def test_native_v2_authority_and_peer_layout(self):
        for s in ("core","hep","motion"):
            mounts={b["destination"]:b for b in application_binds(self.config,s)}
            self.assertTrue(mounts["/run/r41-v2-policy-authority"]["readOnly"])
            self.assertTrue(mounts["/run/r41-v2-policy-peers"]["readOnly"])
            self.assertFalse(mounts["/run/r41-v2-state"]["readOnly"])
            self.assertEqual(Path(mounts["/run/r41-v2-state"]["source"]),
                             Path(mounts["/run/r41-v2-policy-peers"]["source"])/s)

    def test_inert_motion_env_parser(self):
        self.write_env()
        self.assertEqual(validate_application_environment(self.i,"motion",self.deployment),self.motion_env)

    def test_ai_or_gate_changes_refused(self):
        for key,value in (("OPENAI_ENABLE_AI_ANALYSIS","true"),("REHAB_V6_GATE_ENABLED","false"),
                          ("REHAB_MAINTENANCE_V2_DEPLOYMENT","OTHER")):
            with self.subTest(key=key):
                old=self.motion_env[key]
                self.motion_env[key]=value
                self.write_env()
                with self.assertRaisesRegex(ValueError,"APP_CREATE_GATE_OR_TARGET_DRIFT"):
                    validate_application_environment(self.i,"motion",self.deployment)
                self.motion_env[key]=old

    def test_duplicate_or_unexpected_environment_refused(self):
        for extra,code in (("OPENAI_ENABLE_AI_ANALYSIS=true\n","APP_CREATE_ENV_FORMAT"),
                           ("LD_PRELOAD=/tmp/inert\n","APP_CREATE_UNKNOWN_ENV_FIELD")):
            with self.subTest(code=code):
                self.write_env(extra)
                with self.assertRaisesRegex(ValueError,code):
                    validate_application_environment(self.i,"motion",self.deployment)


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
