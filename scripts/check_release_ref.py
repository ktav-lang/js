import json
import os
from pathlib import Path

REVIEWED_VERSION = '0.9.0'


def check_release_ref(ref, version):
    if version != REVIEWED_VERSION:
        raise SystemExit('native npm payload requires review for this package version')
    if ref.startswith('refs/tags/') and ref != f'refs/tags/v{version}':
        raise SystemExit('release tag does not match the reviewed package version')


if __name__ == '__main__':
    package = Path(__file__).resolve().parents[1] / 'package.json'
    check_release_ref(os.environ['GITHUB_REF'], json.loads(package.read_bytes())['version'])
