import json
import runpy
import unittest
from unittest.mock import Mock

probe = runpy.run_path("scripts/daytona/ready")["probe"]


class Ready(unittest.TestCase):
    def check(self, identity="new-id", authenticated=False, methods=None, status=200):
        conn = Mock()
        auth = {"policy": "remote-reachable", "bootstrapMethods":
                ["one-time-token"] if methods is None else methods}
        bodies = [{"environmentId": identity}, {"authenticated": authenticated, "auth": auth}]
        conn.getresponse.side_effect = [
            Mock(status=status, read=Mock(return_value=json.dumps(body).encode()))
            for body in bodies
        ]
        return probe(conn)

    def test_ready(self):
        self.assertEqual(self.check(), "new-id")

    def test_reject(self):
        for case in [{"identity": "bad\nid"}, {"authenticated": True}, {"methods": []},
                     {"status": 302}, {"identity": "a" * 17000}]:
            with self.subTest(case=list(case)), self.assertRaises(ValueError):
                self.check(**case)


if __name__ == "__main__":
    unittest.main()
