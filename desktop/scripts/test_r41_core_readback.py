"""Inert result parsing and scope tests: no live database or SQL fixture."""
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock
from r41_core_readback import validate_rows, read_live, reconcile_import, REQUIRED_INDEXES, REQUIRED_COLUMNS, QUERIES
from r41_fresh_install_inputs import NEW


class CoreReadbackTest(unittest.TestCase):
    def setUp(self):
        self.expected=[(f"{i:03d}","INERT_TEST_CHECKSUM",f"metadata-{i}")
                       for i in range(1,51)]
        self.rows=[
            "IDENTITY\trehab_core\t8.4.10\t00000000-0000-0000-0000-000000000000",
            "EMPTY\t1\t0\t1",
        ]
        self.rows += ["\t".join(("LEDGER",v,h,p,"1" if int(v)<=19 else "0"))
                      for v,h,p in self.expected]
        self.rows += ["\t".join(("INDEX",t,k,v)) for (t,k),v in REQUIRED_INDEXES.items()]
        self.rows += ["\t".join(("COLUMN",t,c)) for t,c in sorted(REQUIRED_COLUMNS)]

    def validate(self):
        return validate_rows("\n".join(self.rows),self.expected)

    def test_aggregate_parser_never_grants_installation(self):
        a=self.validate()
        self.assertEqual(a["migrationRows"],50)
        self.assertEqual(a["baselineRows"],19)
        for k in ("administratorLoginTested","businessWriteTested","installationVerified","genesisAuthorized"):
            self.assertFalse(a[k])

    def test_missing_last_ledger_row(self):
        self.rows=[r for r in self.rows if not r.startswith("LEDGER\t050\t")]
        with self.assertRaisesRegex(ValueError,"CORE_READBACK_LEDGER_MISMATCH"):
            self.validate()

    def test_wrong_baseline(self):
        i=next(i for i,r in enumerate(self.rows) if r.startswith("LEDGER\t020\t"))
        self.rows[i]=self.rows[i][:-1]+"1"
        with self.assertRaisesRegex(ValueError,"CORE_READBACK_LEDGER_MISMATCH"):
            self.validate()

    def test_wrong_checksum(self):
        i=next(i for i,r in enumerate(self.rows) if r.startswith("LEDGER\t047\t"))
        self.rows[i]=self.rows[i].replace("INERT_TEST_CHECKSUM","OTHER_TEST_VALUE")
        with self.assertRaisesRegex(ValueError,"CORE_READBACK_LEDGER_MISMATCH"):
            self.validate()

    def test_nonzero_patients(self):
        self.rows[1]="EMPTY\t1\t2\t1"
        with self.assertRaisesRegex(ValueError,"CORE_READBACK_SANITIZATION_MISMATCH"):
            self.validate()

    def test_admin_placeholder_not_present(self):
        self.rows[1]="EMPTY\t1\t0\t0"
        with self.assertRaisesRegex(ValueError,"CORE_READBACK_SANITIZATION_MISMATCH"):
            self.validate()

    def test_wrong_database(self):
        self.rows[0]=self.rows[0].replace("rehab_core","wrong_db")
        with self.assertRaisesRegex(ValueError,"CORE_READBACK_DATABASE_IDENTITY"):
            self.validate()

    def test_constraint_order(self):
        i=next(i for i,r in enumerate(self.rows) if r.startswith("INDEX\trehab_daily_checkin\t"))
        self.rows[i]=self.rows[i].replace("tenant_id,plan_id","plan_id,tenant_id")
        with self.assertRaisesRegex(ValueError,"CORE_READBACK_REQUIRED_UNIQUE_CONSTRAINTS"):
            self.validate()

    def test_prefix_index_is_not_full_unique_constraint(self):
        i=next(i for i,r in enumerate(self.rows) if r.startswith("INDEX\tsystem_tenant\t"))
        self.rows[i]=self.rows[i]+"(8)"
        with self.assertRaisesRegex(ValueError,"CORE_READBACK_REQUIRED_UNIQUE_CONSTRAINTS"):
            self.validate()

    def test_required_registration_column(self):
        self.rows=[r for r in self.rows if r!="COLUMN\tsaas_provisioning_requests\tadmin_user_id"]
        with self.assertRaisesRegex(ValueError,"CORE_READBACK_REGISTRATION_COLUMNS"):
            self.validate()

    def test_fixed_select_only(self):
        self.assertTrue(all(q.startswith("SELECT ") and ";" not in q for q in QUERIES))

    def test_old_deployment_refused_before_docker(self):
        i=SimpleNamespace(plan={"mode":"daily"},docker=Mock(),inspect=Mock())
        with self.assertRaisesRegex(ValueError,"CORE_READBACK_REVIEW_TARGET_REQUIRED"):
            read_live(i)
        i.docker.assert_not_called()
        i.inspect.assert_not_called()

    def test_missing_import_outcome_refused_before_docker(self):
        p={"mode":"review","project":NEW["review"]}
        i=SimpleNamespace(plan=p,project=p["project"],
              root=Path.home()/"my-project/rehab-runtime"/p["project"],
              state={"plan":p,"phase":"WAITING_CORE_BOOTSTRAP","receipts":{}},
              docker=Mock(),inspect=Mock())
        with self.assertRaisesRegex(ValueError,"CORE_READBACK_IMPORT_OUTCOME_REQUIRED"):
            read_live(i)
        i.docker.assert_not_called()
        i.inspect.assert_not_called()


    def test_no_container_does_not_authorize_retry(self):
        p={"mode":"review","project":NEW["review"]}
        i=SimpleNamespace(plan=p,project=p["project"],
              root=Path.home()/"my-project/rehab-runtime"/p["project"],
              state={"plan":p,"phase":"WAITING_CORE_BOOTSTRAP","receipts":{},
                     "operationId":"0"*32,"coreDeliveryReceipt":{"inert":True},
                     "continuation":{"steps":{"core_import":{"status":"OUTCOME_UNKNOWN",
                                                            "requestId":"a"*64}}}},
              check_resources=Mock(),names=Mock(return_value=set()),
              docker=Mock(),inspect=Mock())
        r=reconcile_import(i)
        self.assertEqual(r["status"],"NO_CONTAINER_OBSERVED_VOLUME_NOT_QUALIFIED")
        self.assertFalse(r["retryAuthorized"])
        self.assertFalse(r["importCompletionAuthorized"])
        i.docker.assert_not_called()
        i.inspect.assert_not_called()


if __name__=="__main__":
    unittest.main()
