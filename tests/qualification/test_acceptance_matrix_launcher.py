"""Unit tests for the offline acceptance matrix launcher guardrails."""
import importlib.util
from pathlib import Path
import unittest

LAUNCHER_PATH = Path(__file__).resolve().parents[1] / 'integration' / 'run-acceptance-matrix.py'
SPEC = importlib.util.spec_from_file_location('run_acceptance_matrix', LAUNCHER_PATH)
LAUNCHER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(LAUNCHER)


class AcceptanceMatrixLauncherTests(unittest.TestCase):
    def test_rejects_ambient_credentials_and_enabled_flags(self):
        for key in ('GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_CREDENTIALS',
                    'CLOUDSDK_AUTH_ACCESS_TOKEN', 'CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE'):
            with self.assertRaises(ValueError):
                LAUNCHER.validate_environment({key: '/tmp/creds.json'})
        for flag in LAUNCHER.FLAGS:
            with self.assertRaises(ValueError):
                LAUNCHER.validate_environment({flag: 'true'})
        with self.assertRaises(ValueError):
            LAUNCHER.validate_environment({'SCHEDULER_PAUSED': 'false'})
        with self.assertRaises(ValueError):
            LAUNCHER.validate_environment({'GOOGLE_CLOUD_PROJECT': 'real-project'})

    def test_strips_non_allowlisted_environment_variables(self):
        env = LAUNCHER.validate_environment({
            'PATH': '/usr/bin',
            'GITHUB_TOKEN': 'synthetic',
            'HTTPS_PROXY': 'http://127.0.0.1:9999',
        })
        self.assertEqual(env, {'PATH': '/usr/bin'})

    def test_backend_selection(self):
        self.assertEqual(LAUNCHER.select_backend('auto', {}), 'in-memory')
        self.assertEqual(
            LAUNCHER.select_backend('auto', {'LOCAL_FIRESTORE_JAVA': '/java', 'LOCAL_FIRESTORE_JAR': '/emu.jar'}),
            'emulator',
        )
        self.assertEqual(LAUNCHER.select_backend('in-memory', {'LOCAL_FIRESTORE_JAVA': '/java'}), 'in-memory')

    def test_parse_tap_requires_twelve_passes_and_zero_skips(self):
        lines = [f'ok {i} - scenario {i}' for i in range(1, 13)]
        tap = '\n'.join(lines) + '\n# tests 12\n# pass 12\n# fail 0\n# skipped 0\n# cancelled 0\n'
        summary, cases = LAUNCHER.parse_tap(tap, 0)
        self.assertTrue(summary['complete'])
        self.assertEqual(len(cases), 12)

        skipped_tap = '\n'.join(lines) + '\n# tests 12\n# pass 11\n# fail 0\n# skipped 1\n# cancelled 0\n'
        self.assertFalse(LAUNCHER.parse_tap(skipped_tap, 0)[0]['complete'])

        eleven_tap = '\n'.join(lines[:-1]) + '\n# tests 11\n# pass 11\n# fail 0\n# skipped 0\n# cancelled 0\n'
        self.assertFalse(LAUNCHER.parse_tap(eleven_tap, 0)[0]['complete'])

        short_tap = 'ok 1 - only one\n# tests 1\n# pass 1\n# fail 0\n# skipped 0\n# cancelled 0\n'
        self.assertFalse(LAUNCHER.parse_tap(short_tap, 0)[0]['complete'])


if __name__ == '__main__':
    unittest.main()
