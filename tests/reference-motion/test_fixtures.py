"""Local fixture publication checks; no network or media executables."""

import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import fixtures


class Publication(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory(dir=Path(__file__).parent)
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)
        self.out = self.root / 'assets'
        self.out.mkdir()
        output = patch.object(fixtures, 'OUT', self.out)
        output.start()
        self.addCleanup(output.stop)

    def test_reordered_writers(self):
        target = self.out / 'example.mp4'
        with fixtures.staged(target.name) as slow:
            slow.write_bytes(b'slow')
            with fixtures.staged(target.name) as fast:
                fast.write_bytes(b'fast')
                self.assertFalse(target.exists())
            self.assertEqual(target.read_bytes(), b'fast')
            self.assertEqual(slow.read_bytes(), b'slow')
        self.assertEqual(target.read_bytes(), b'fast')
        self.assertEqual(list(self.root.iterdir()), [self.out])

    def test_failed_encoder(self):
        def fail(command, *, check):
            self.assertTrue(check)
            self.assertIn('-n', command)
            Path(command[-1]).write_bytes(b'incomplete')
            raise RuntimeError('failed encode')

        with patch.object(fixtures.subprocess, 'run', fail):
            with self.assertRaisesRegex(RuntimeError, 'failed encode'):
                fixtures.encode('example.mp4')
        self.assertEqual(list(self.out.iterdir()), [])
        self.assertEqual(list(self.root.iterdir()), [self.out])


if __name__ == '__main__':
    unittest.main()
