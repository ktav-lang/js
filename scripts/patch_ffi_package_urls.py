"""Верифицировать checksum-bound filesystem URL fix в candidate FFI adapters.

Кандидат 0.9: fix уже в дереве (коммит b31fdad), поэтому overlay больше
не мутирует source. Функциональная форма закреплена как immutable
reviewed anchor-хеш (import + точный вызов fileURLToPath), а фактические
байты каждого адаптера сверяются с точным PR head (KTAV_SOURCE_REF).
Публикация по-прежнему запрещена на PR/main.
"""

import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys

SOURCE = os.environ['KTAV_SOURCE_REF']
# Immutable reviewed functional anchors: import + точный вызов; байты
# зафиксированы из проверенного candidate source (head 081e786…).
HOOK_SHA = {
    'bun': '5b876fbd070f2b11569c9f4c2b4285bc7ab72ab24e78c40ba9346061caa37ed3',
    'deno': '3942afb61f659858ed58ffb988972c1e4f11094a2afd38ac7da146f6898b2c81',
}
REVIEWED_FILES = {'bun': 'ca5ae2529ff6d9bf8e658754bc2a13811927826e0c2ab8d233b2e72e664f4ca8', 'deno': '4c1775c56c0e5198913ac691f489a309c22d1bc589dacccd5126ed27ed9d1532'}
IMPORT_LINE = 'import { fileURLToPath } from "node:url";'
CALL = {'bun': 'return fileURLToPath(resolved);', 'deno': 'return fileURLToPath(url);'}
LEGACY = {'bun': 'return new URL(resolved).pathname;', 'deno': 'return new URL(url).pathname;'}


def sha(raw):
    return hashlib.sha256(raw).hexdigest()


def anchor_digest(runtime):
    return hashlib.sha256((IMPORT_LINE + '\n' + CALL[runtime] + '\n').encode('utf-8')).hexdigest()


def verify_in_tree(source, runtime):
    if runtime not in HOOK_SHA:
        raise ValueError('unreviewed original FFI adapter')
    if LEGACY[runtime] in source:
        raise ValueError('legacy URL pathname conversion is still present')
    if source.count(IMPORT_LINE) != 1 or source.count(CALL[runtime]) != 1:
        raise ValueError('unreviewed original FFI adapter')
    if anchor_digest(runtime) != HOOK_SHA[runtime]:
        raise ValueError('FFI URL functional anchor differs from the reviewed form')


def patch(raw, runtime):
    verify_in_tree(raw.decode('utf-8'), runtime)
    return raw


def apply(root):
    if subprocess.check_output(['git', '-C', str(root), 'rev-parse', 'HEAD'], text=True).strip() != SOURCE:
        raise ValueError('FFI compatibility overlay requires the candidate source commit')
    rows = []
    for runtime in sorted(HOOK_SHA):
        path = root / ('ts/ffi-' + runtime + '.ts')
        if path.is_symlink() or not path.is_file() or path.stat().st_size > 1024 * 1024:
            raise ValueError('invalid FFI overlay source file')
        raw = path.read_bytes()
        if sha(raw) != REVIEWED_FILES[runtime]:
            raise ValueError('unreviewed original FFI adapter bytes')
        verify_in_tree(raw.decode('utf-8'), runtime)
        rows.append({'path': 'ts/ffi-' + runtime + '.ts', 'original_sha256': sha(raw), 'compiled_sha256': sha(raw), 'hook_sha256': HOOK_SHA[runtime], 'scope': 'filesystem URL fix is committed in-tree; byte-identical to the reviewed PR head'})
    return rows


def verify_records(records):
    expected = {('ts/ffi-' + runtime + '.ts', HOOK_SHA[runtime]) for runtime in HOOK_SHA}
    if len(records) != 2 or {(item['path'], item['hook_sha256']) for item in records} != expected:
        raise ValueError('FFI URL source overlay provenance differs')
    for item in records:
        if item['original_sha256'] != item['compiled_sha256'] or item['original_sha256'] != REVIEWED_FILES[Path(item['path']).stem.removeprefix('ffi-')]:
            raise ValueError('FFI URL source overlay provenance differs')


if __name__ == '__main__':
    if len(sys.argv) != 2:
        raise SystemExit('usage: patch_ffi_package_urls.py CANDIDATE_SOURCE_ROOT')
    print(json.dumps(apply(Path(sys.argv[1]).resolve()), sort_keys=True))
