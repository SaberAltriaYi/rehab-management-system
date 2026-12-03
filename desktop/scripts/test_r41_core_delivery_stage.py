"""Tests for private file staging, never a SQL builder or import fixture."""
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from r41_stage_kit import sha256, check
from r41_core_bootstrap_intake import FILES, receive, stage_delivery


class CoreDeliveryStageTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.delivery = self.root / "delivery"
        self.delivery.mkdir()
        self.inbox = self.root / "inbox"
        for n in FILES:
            # Plain inert bytes, not a bootstrap, SQL or a genuine receipt.
            (self.delivery/n).write_text("inert storage test: "+n+"\n")
        self.pins = {n:sha256(self.delivery/n) for n in FILES}
        self.artifact = self.pins["desktop-bootstrap.sql"]
        self.receipt = self.pins["maintainer-receipt.json"]
        self.plan = {"mode":"review"}

    def stage(self):
        return stage_delivery(self.root,self.delivery,self.artifact,
                              self.receipt,self.plan,self.inbox)

    def mock_metadata_only(self,kit,delivery,artifact,receipt,plan,operation):
        check(all(sha256(delivery/n)==h for n,h in self.pins.items()),
              "TEST_BYTES_DRIFT")
        return {"deliveryPath":str(delivery),"operationId":operation,
                "actualImportVerified":False,"genesisAuthorized":False}

    def test_copy_and_exact_retry(self):
        with patch("r41_core_bootstrap_intake.receive",self.mock_metadata_only):
            a=self.stage()
            self.assertFalse(a["reused"])
            self.assertFalse(a["importAuthorized"])
            self.assertFalse(a["applicationStartupAllowed"])
            self.assertFalse(a["ownerBootstrapAllowed"])
            b=self.stage()
            self.assertTrue(b["reused"])
            self.assertEqual(a["deliveryPath"],b["deliveryPath"])
            for n,h in self.pins.items():
                self.assertEqual(sha256(Path(a["deliveryPath"])/n),h)

    def test_changed_staged_file_rejected(self):
        with patch("r41_core_bootstrap_intake.receive",self.mock_metadata_only):
            a=self.stage()
            (Path(a["deliveryPath"])/"build.log").write_text("drift")
            with self.assertRaisesRegex(ValueError,"TEST_BYTES_DRIFT"):
                self.stage()

    def test_changed_source_rejected(self):
        with patch("r41_core_bootstrap_intake.receive",self.mock_metadata_only):
            self.stage()
            (self.delivery/"build.log").write_text("drift")
            with self.assertRaisesRegex(ValueError,"TEST_BYTES_DRIFT"):
                self.stage()

    def test_missing_pin_no_inbox(self):
        self.artifact=None
        with self.assertRaisesRegex(ValueError,"CORE_INDEPENDENT_PINS_REQUIRED"):
            self.stage()
        self.assertFalse(self.inbox.exists())

    def test_non_receipt_rejected_no_inbox(self):
        (self.delivery/"maintainer-receipt.json").write_text("{}")
        self.receipt=sha256(self.delivery/"maintainer-receipt.json")
        with self.assertRaisesRegex(ValueError,"CORE_MAINTAINER_SOURCE_MISMATCH"):
            self.stage()
        self.assertFalse(self.inbox.exists())

    def test_symlink_inbox_rejected(self):
        self.inbox.symlink_to(self.delivery,target_is_directory=True)
        with patch("r41_core_bootstrap_intake.receive",self.mock_metadata_only):
            with self.assertRaisesRegex(ValueError,"CORE_INBOX_UNSAFE"):
                self.stage()

    def test_missing_attachment_no_inbox(self):
        (self.delivery/"import.log").unlink()
        with self.assertRaisesRegex(ValueError,"UNSAFE_OR_MISSING_PAYLOAD"):
            self.stage()
        self.assertFalse(self.inbox.exists())

    def test_receipt_pin_mismatch(self):
        self.receipt="0"*64
        with self.assertRaisesRegex(ValueError,"CORE_MAINTAINER_RECEIPT_PIN_MISMATCH"):
            self.stage()
        self.assertFalse(self.inbox.exists())

    def test_missing_delivery_directory(self):
        with self.assertRaisesRegex(ValueError,"CORE_DELIVERY_DIRECTORY_REQUIRED"):
            receive(self.root,self.root/"missing",self.artifact,self.receipt,self.plan,"none")


if __name__=="__main__":
    unittest.main()
