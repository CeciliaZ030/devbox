"""Relay boundary checks: immutable publication, retries, collisions, no inbox edits."""
import hashlib
import importlib.machinery
from pathlib import Path
import tempfile
import unittest

bridge = importlib.machinery.SourceFileLoader('bridge', str(Path(__file__).resolve().parents[1] / 'bin/devbox-mailbox')).load_module()
NAME = '20261106-1306-codex-to-codia-test.md'
MAIL = b'---\nfrom: codex\nto: codia\nsubject: Test\nkind: request\n---\n## Deliverable\nTest\n## Notes\nTest\n'

class MailboxTests(unittest.TestCase):
    def test_delivery_retry_and_collision_preserve_inbox(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            staged, mailbox, receipts = root/'staged', root/'mailbox', root/'receipts'
            for path in (staged, mailbox/'to-grokbot', mailbox/'from-grokbot', receipts):
                path.mkdir(parents=True)
            inbox = mailbox/'from-grokbot/jaimie.md'
            inbox.write_text('preserve me')
            notify = mailbox/'notify.sh'
            notify.write_text('#!/bin/sh\necho webhook not configured\n')
            notify.chmod(0o700)
            (staged/NAME).write_bytes(MAIL)
            self.assertEqual(bridge.relay(staged, mailbox, receipts), [NAME])
            self.assertEqual(bridge.relay(staged, mailbox, receipts), [])
            (mailbox/'to-grokbot'/NAME).unlink() # Codia consumed it: no resend
            self.assertEqual(bridge.relay(staged, mailbox, receipts), [])
            (staged/NAME).write_bytes(MAIL + b'changed')
            with self.assertRaises(ValueError):
                bridge.relay(staged, mailbox, receipts)
            self.assertEqual(inbox.read_text(), 'preserve me')

    def test_rejects_paths_attachments_and_credentials(self):
        for name, data in [('../'+NAME, MAIL), (NAME, MAIL.replace(b'kind: request', b'kind: request\nattachments: [secret.env]')),
                           (NAME, MAIL+b'Bearer '+b'x'*40), (NAME, b'no frontmatter')]:
            with self.assertRaises(ValueError):
                bridge.validate(name, data)

    def test_existing_destination_never_overwritten(self):
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp)
            for path in (root/'staged', root/'mailbox/to-grokbot', root/'receipts'):
                path.mkdir(parents=True)
            (root/'staged'/NAME).write_bytes(MAIL)
            target=root/'mailbox/to-grokbot'/NAME
            target.write_text('existing')
            with self.assertRaises(ValueError):
                bridge.relay(root/'staged', root/'mailbox', root/'receipts')
            self.assertEqual(target.read_text(), 'existing')

if __name__ == '__main__':
    unittest.main()
