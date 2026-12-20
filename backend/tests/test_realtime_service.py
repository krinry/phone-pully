import pathlib
import subprocess
import unittest


class RealtimeServiceTests(unittest.TestCase):
    def test_provider_contract_with_mock_network(self):
        root = pathlib.Path(__file__).resolve().parents[1]
        subprocess.run(['node', '--disable-warning=ExperimentalWarning', '--experimental-strip-types', 'tests/realtime_service_check.mjs'],
                       cwd=root, check=True, timeout=20)
