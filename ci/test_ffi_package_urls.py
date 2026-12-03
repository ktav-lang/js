"""Проверить in-tree verification filesystem URL fix без выполнения runtime code."""

from pathlib import Path
import hashlib
import os
import sys
import tempfile
import unittest
from unittest.mock import patch as mock_patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'scripts'))
# Синтетический fixture ref — не утверждение о реальном коммите.
os.environ.setdefault('KTAV_SOURCE_REF', 'd' * 40)
import patch_ffi_package_urls as OVERLAY

CALL = {'bun': 'return fileURLToPath(resolved);', 'deno': 'return fileURLToPath(url);'}


def committed_form(runtime):
    """Функциональная форма fix, фактически закоммиченная в candidate."""
    return (ROOT / 'ts' / ('ffi-' + runtime + '.ts')).read_bytes()


class FfiUrlOverlayTests(unittest.TestCase):
    def test_committed_form_is_a_byte_identical_no_op(self):
        # Кандидат 0.9: fix уже в дереве — overlay не мутирует байты.
        for runtime in ['bun', 'deno']:
            raw = committed_form(runtime)
            self.assertEqual(OVERLAY.patch(raw, runtime), raw)
            OVERLAY.verify_in_tree(raw.decode('utf-8'), runtime)

    def test_legacy_or_missing_anchors_are_rejected(self):
        legacy = committed_form('bun').replace(
            CALL['bun'].encode(), b'return new URL(resolved).pathname;')
        with self.assertRaisesRegex(ValueError, 'legacy URL pathname'):
            OVERLAY.patch(legacy, 'bun')
        for wrong in [committed_form('bun').replace(OVERLAY.IMPORT_LINE.encode(), b''),
                      committed_form('deno').replace(CALL['deno'].encode(), b'')]:
            with self.assertRaisesRegex(ValueError, 'unreviewed'):
                OVERLAY.patch(wrong, 'deno' if b'fileURLToPath(url)' in wrong else 'bun')
        with self.assertRaisesRegex(ValueError, 'unreviewed'):
            OVERLAY.patch(committed_form('bun'), 'unknown-runtime')

    def test_functional_anchor_hash_is_immutable(self):
        for runtime in ['bun', 'deno']:
            digest = hashlib.sha256((OVERLAY.IMPORT_LINE + '\n' + CALL[runtime] + '\n').encode('utf-8')).hexdigest()
            self.assertEqual(OVERLAY.anchor_digest(runtime), OVERLAY.HOOK_SHA[runtime])

    def test_apply_records_in_tree_bytes_against_the_candidate_head(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / 'ts').mkdir()
            for runtime in ['bun', 'deno']:
                (root / ('ts/ffi-' + runtime + '.ts')).write_bytes(committed_form(runtime))
            with mock_patch.object(OVERLAY.subprocess, 'check_output', return_value=OVERLAY.SOURCE + '\n'):
                records = OVERLAY.apply(root)
            self.assertEqual({item['path'] for item in records}, {'ts/ffi-bun.ts', 'ts/ffi-deno.ts'})
            for item in records:
                raw = (root / item['path']).read_bytes()
                self.assertEqual(item['original_sha256'], OVERLAY.sha(raw))
                self.assertEqual(item['compiled_sha256'], OVERLAY.sha(raw))
                self.assertEqual(item['hook_sha256'], OVERLAY.HOOK_SHA[Path(item['path']).stem.removeprefix('ffi-')])

    def test_bad_second_input_does_not_partially_change_first(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / 'ts').mkdir()
            before = committed_form('bun')
            (root / 'ts/ffi-bun.ts').write_bytes(before)
            (root / 'ts/ffi-deno.ts').write_bytes(b'changed')
            with mock_patch.object(OVERLAY.subprocess, 'check_output', return_value=OVERLAY.SOURCE + '\n'), self.assertRaisesRegex(ValueError, 'unreviewed'):
                OVERLAY.apply(root)
            self.assertEqual((root / 'ts/ffi-bun.ts').read_bytes(), before)

    def test_overlay_provenance_drift_is_rejected(self):
        records = [
            {'path': 'ts/ffi-' + runtime + '.ts', 'original_sha256': OVERLAY.sha(committed_form(runtime)),
             'compiled_sha256': OVERLAY.sha(committed_form(runtime)), 'hook_sha256': OVERLAY.HOOK_SHA[runtime]}
            for runtime in ['bun', 'deno']
        ]
        OVERLAY.verify_records(records)
        for key in ['path', 'hook_sha256']:
            changed = [dict(item) for item in records]
            changed[0][key] = 'unknown'
            with self.assertRaisesRegex(ValueError, 'provenance differs'):
                OVERLAY.verify_records(changed)
        diverged = [dict(item) for item in records]
        diverged[0]['compiled_sha256'] = 'f' * 64
        with self.assertRaisesRegex(ValueError, 'provenance differs'):
            OVERLAY.verify_records(diverged)
        with self.assertRaisesRegex(ValueError, 'provenance differs'):
            OVERLAY.verify_records(records[:1])

    def test_wrong_project_revision_is_rejected(self):
        with tempfile.TemporaryDirectory() as temporary:
            with mock_patch.object(OVERLAY.subprocess, 'check_output', return_value='0' * 40 + '\n'), self.assertRaisesRegex(ValueError, 'candidate source commit'):
                OVERLAY.apply(Path(temporary))


if __name__ == '__main__':
    unittest.main()
