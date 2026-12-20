import pathlib
import subprocess
import unittest


class RtcFlowTests(unittest.TestCase):
    def test_worker_negotiation_and_revoke_with_mock_sfu(self):
        root = pathlib.Path(__file__).resolve().parents[1]
        subprocess.run(['npx', 'wrangler', '--config', 'wrangler.test.jsonc', 'deploy', '--dry-run', '--outdir', '.wrangler/test-bundle'],
                       cwd=root, check=True, stdout=subprocess.DEVNULL, timeout=60)
        subprocess.run(['node', 'tests/rtc_flow_check.mjs'], cwd=root, check=True, timeout=45)
