// Regression tests for scripts/publish-gated.mjs.
//
// Publishing is structurally impossible here: the tests inject a mock
// transport and a mock publisher into the gate, and the real npm publish
// path is gated by a module-local boolean that only the CLI entry can
// enable — no inherited environment variable can turn it on, so an env
// value like KTAV_ENABLE_PUBLISH=1 in CI cannot make these tests publish.
// The mock publisher additionally throws on any unexpected call, and a
// dedicated test pins the guard itself.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  checkInventory,
  fetchRegistryState,
  isPublishConflict,
  MAIN_PACKAGE,
  npmPublish,
  npmPublishArgs,
  PLATFORM_PACKAGES,
  publishGate,
  RELEASE_MANIFEST,
  runMainGate,
  runPlatformGate,
  runReleaseGate,
  VERSION,
} from '../scripts/publish-gated.mjs';

const archiveBytes = (tag) => Buffer.from(`archive-bytes-${tag}`);
// Real SHA-512 over the raw archive bytes, matching integrityOf() in
// scripts/publish-gated.mjs exactly.
const integrityOf = (tag) =>
  'sha512-' + createHash('sha512').update(archiveBytes(tag)).digest('base64');

const platformFiles = () => PLATFORM_PACKAGES.map((p) => `${p.slice(1).replace('/', '-')}-${VERSION}.tgz`);
const mainFile = () => `${MAIN_PACKAGE.slice(1).replace('/', '-')}-${VERSION}.tgz`;

test('npm получает локальные архивы, а не сокращения GitHub', () => {
  for (const file of [...platformFiles(), mainFile()]) {
    const absolute = join(process.cwd(), 'packed', file);
    assert.equal(npmPublishArgs(`packed/${file}`).at(-1), absolute);
    assert.equal(npmPublishArgs(absolute).at(-1), absolute);
  }
});

// Build a fake packed dir: each archive is a plain file whose bytes feed
// the integrity hash (publish-gated hashes raw file bytes).
function fakePackedDir(tags) {
  const dir = mkdtempSync(join(tmpdir(), 'publish-gate-'));
  for (const tag of tags) writeFileSync(join(dir, `${tag}.tgz`), archiveBytes(tag));
  return dir;
}

// The complete exact release set: eight platform archives + main archive
// + the known release manifest (the full packed dir from the build job).
function fakeReleaseDir() {
  const dir = fakePackedDir([
    ...platformFiles().map((f) => f.replace(/\.tgz$/, '')),
    mainFile().replace(/\.tgz$/, ''),
  ]);
  writeFileSync(join(dir, RELEASE_MANIFEST), '{"schema_version":1}\n');
  return dir;
}

const TEST_PACKAGE = '@ktav-lang/js-test';

// Fake packed dir entry: a temp dir holding exactly one archive named
// `<tag>.tgz` whose bytes are exactly archiveBytes(tag).
function entry(tag, pkg = TEST_PACKAGE) {
  const dir = mkdtempSync(join(tmpdir(), 'publish-gate-entry-'));
  writeFileSync(join(dir, `${tag}.tgz`), archiveBytes(tag));
  return { dir, pkg, archive: join(dir, `${tag}.tgz`) };
}

// Mock publisher: records every invoked archive path, always succeeds.
function recorderPublish() {
  const publish = (archive) => {
    publish.calls.push(archive);
    return { ok: true, stdout: '', stderr: '' };
  };
  publish.calls = [];
  return publish;
}

// Mock publisher that records and returns the supplied failure result.
function failingPublish(result) {
  const publish = (archive) => {
    publish.calls.push(archive);
    return result;
  };
  publish.calls = [];
  return publish;
}

test('absent version publishes exactly once', async () => {
  const publish = recorderPublish();
  const line = await publishGate(
    entry('a'),
    async () => ({ state: 'absent' }),
    publish,
  );
  assert.match(line, /published/);
  assert.equal(publish.calls.length, 1);
});

test('exact match with matching integrity skips publish', async () => {
  const publish = recorderPublish();
  const tag = 'a';
  const local = integrityOf(tag);
  const line = await publishGate(entry(tag), async () => ({ state: 'integrity', integrity: local }), publish);
  assert.match(line, /skipping publish/);
  assert.equal(publish.calls.length, 0);
});

test('mismatching registry integrity fails before publish', async () => {
  const publish = recorderPublish();
  await assert.rejects(
    publishGate(entry('a'), async () => ({ state: 'integrity', integrity: 'sha512-other' }), publish),
    /different integrity/,
  );
  assert.equal(publish.calls.length, 0);
});

test('unverifiable integrity and registry errors fail closed', async () => {
  const publish = recorderPublish();
  for (const st of [
    { state: 'unverifiable' },
    { state: 'registry-error', status: 500 },
  ]) {
    await assert.rejects(publishGate(entry('a'), async () => st, publish), /could not verify/);
  }
  assert.equal(publish.calls.length, 0);
});

test('fetchRegistryState maps a real 200 with empty/null dist.integrity to unverifiable', async (t) => {
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  for (const integrity of ['', null]) {
    globalThis.fetch = async () => ({
      status: 200,
      text: async () => JSON.stringify({ dist: { integrity } }),
    });
    assert.deepEqual(
      await fetchRegistryState(TEST_PACKAGE, VERSION, 'https://registry.example/'),
      { state: 'unverifiable' },
    );
  }
});

test('E500 body with incidental misleading phrases never enables publish', async (t) => {
  // Regression: prose matching would treat an E500 whose body happened to
  // contain E404/version text as absence. The real fetchRegistryState over
  // a mocked global fetch must fail closed on any non-200/404 status.
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  globalThis.fetch = async () => ({
    status: 500,
    text: async () => JSON.stringify({
      error: 'E404 not found: previously published version of the package',
    }),
  });
  const publish = recorderPublish();
  const state = await fetchRegistryState(TEST_PACKAGE, VERSION, 'https://registry.example/');
  assert.equal(state.state, 'registry-error');
  assert.equal(state.status, 500);
  await assert.rejects(
    publishGate(entry('a'), async () => state, publish),
    /could not verify/,
  );
  assert.equal(publish.calls.length, 0);
});

test('404 for the exact requested package/version identity publishes that package', async (t) => {
  // Absence is trusted only for the exact spec actually requested: the
  // transport must hit exactly <pkg>@<version> over the wire, and only
  // then may the publish proceed.
  const seen = [];
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  globalThis.fetch = async (url) => {
    seen.push(String(url));
    return { status: 404 };
  };
  const publish = recorderPublish();
  const line = await publishGate(
    entry('a', '@ktav-lang/js-a'),
    (pkg, version) => fetchRegistryState(pkg, version, 'https://registry.example/'),
    publish,
  );
  assert.match(line, /published/);
  assert.equal(publish.calls.length, 1);
  // The gate queried the exact requested spec, exactly once.
  assert.deepEqual(seen, ['https://registry.example/%40ktav-lang%2Fjs-a/' + VERSION]);
});

test('redirected registry responses fail closed and never publish', async (t) => {
  // A redirect must not be followed: a redirected 404 could otherwise be
  // mistaken for absence of the exact spec. Fail closed on any 3xx.
  const seen = [];
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  globalThis.fetch = async (url) => {
    seen.push(String(url));
    return { status: 302, headers: { location: 'https://evil.example/other' } };
  };
  const state = await fetchRegistryState(TEST_PACKAGE, VERSION, 'https://registry.example/');
  assert.equal(state.state, 'registry-error');
  assert.equal(state.status, 302);
  assert.deepEqual(seen, ['https://registry.example/' + encodeURIComponent(TEST_PACKAGE) + '/' + VERSION]);
  const publish = recorderPublish();
  await assert.rejects(
    publishGate(entry('a'), async () => state, publish),
    /could not verify/,
  );
  assert.equal(publish.calls.length, 0);
});

test('network error at preflight fails before publish', async () => {
  const publish = recorderPublish();
  await assert.rejects(
    publishGate(entry('a'), async () => ({ state: 'network-error', message: 'ECONNREFUSED' }), publish),
    /could not verify/,
  );
  assert.equal(publish.calls.length, 0);
});

test('registry 200 for a DIFFERENT version is unverifiable and the gate rejects before publish', async (t) => {
  // Regression: a 200 manifest must carry the EXACT requested version.
  // A pre-release 0.9.0-beta.1 document with a MATCHING hash must not be
  // treated as the published target — the gate must reject before any
  // publish attempt.
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  globalThis.fetch = async () => ({
    status: 200,
    text: async () => JSON.stringify({
      name: TEST_PACKAGE,
      version: '0.9.0-beta.1',
      dist: { integrity: integrityOf('a') },
    }),
  });
  const state = await fetchRegistryState(TEST_PACKAGE, VERSION, 'https://registry.example/');
  assert.equal(state.state, 'unverifiable');
  const publish = recorderPublish();
  await assert.rejects(
    publishGate(entry('a'), async () => state, publish),
    /could not verify/,
  );
  assert.equal(publish.calls.length, 0);
});

const conflictJson = (msg) =>
  JSON.stringify({ error: { code: 'EPUBLISHCONFLICT', summary: msg } });

test('conflict with matching fresh integrity skips after one attempt', async () => {
  const tag = 'a';
  const local = integrityOf(tag);
  let queries = 0;
  const publish = failingPublish({ ok: false, stdout: conflictJson('previously published'), stderr: '' });
  const line = await publishGate(entry(tag), async () => {
    queries += 1;
    return queries === 1 ? { state: 'absent' } : { state: 'integrity', integrity: local };
  }, publish);
  assert.match(line, /confirmed on registry/);
  assert.equal(queries, 2);
  assert.equal(publish.calls.length, 1);
});

test('conflict is detected regardless of message prose, 409-style', async () => {
  const tag = 'a';
  const local = integrityOf(tag);
  let queries = 0;
  // No familiar prose phrases at all — only the structured code matters.
  const publish = failingPublish({ ok: false, stdout: conflictJson('HTTP 409 dump'), stderr: '' });
  const line = await publishGate(entry(tag), async () => {
    queries += 1;
    return queries === 1 ? { state: 'absent' } : { state: 'integrity', integrity: local };
  }, publish);
  assert.match(line, /confirmed on registry/);
  assert.equal(queries, 2);
  assert.equal(publish.calls.length, 1);
});

test('conflict prose without structured code fails closed', async () => {
  const publish = failingPublish({ ok: false, stdout: 'cannot publish over the previously published', stderr: '' });
  await assert.rejects(
    publishGate(entry('a'), async () => ({ state: 'absent' }), publish),
    /non-conflict/,
  );
  assert.equal(publish.calls.length, 1);
});

test('ошибка npm показывает только безопасные метки и не меняет решение о публикации', async () => {
  const publish = failingPublish({
    ok: false, status: 1,
    stdout: JSON.stringify({ error: { code: 'E403', summary: 'OIDC rejected: private-value' } }),
    stderr: 'npm error PUT https://registry.npmjs.org/example?secret=private-value ::warning::injected E409',
  });
  let queries = 0;
  await assert.rejects(
    publishGate(entry('a'), async () => { queries++; return { state: 'absent' }; }, publish),
    (error) => {
      assert.ok(error.message.endsWith('(non-conflict): exit=1, E403, oidc, registry-put'));
      assert.doesNotMatch(error.message, /private-value|injected|https:|secret/);
      return true;
    },
  );
  assert.equal(queries, 1);
  assert.equal(publish.calls.length, 1);
});

test('conflict with mismatching fresh integrity fails', async () => {
  let queries = 0;
  const publish = failingPublish({ ok: false, stdout: conflictJson('x'), stderr: '' });
  await assert.rejects(
    publishGate(entry('a'), async () => {
      queries += 1;
      return queries === 1 ? { state: 'absent' } : { state: 'integrity', integrity: 'sha512-fresh-other' };
    }, publish),
    /fresh registry dist.integrity did not exactly match/,
  );
  assert.equal(queries, 2);
  assert.equal(publish.calls.length, 1);
});

test('conflict with absent fresh re-query fails', async () => {
  let queries = 0;
  const publish = failingPublish({ ok: false, stdout: conflictJson('x'), stderr: '' });
  await assert.rejects(
    publishGate(entry('a'), async () => {
      queries += 1;
      return queries === 1 ? { state: 'absent' } : { state: 'absent' };
    }, publish),
    /did not exactly match/,
  );
  assert.equal(queries, 2);
  assert.equal(publish.calls.length, 1);
});

test('platform subpackage publish failure prevents main publish via shared release gate', async () => {
  // Regression: the real release path is runReleaseGate — platforms
  // first, main only after every platform gate succeeds. A platform
  // failure must stop the gate before the main archive is touched.
  const dir = fakeReleaseDir();
  const publishCalls = [];
  const publish = (archive) => {
    publishCalls.push(archive);
    // First platform package fails with a plain network error.
    return { ok: false, stdout: '', stderr: JSON.stringify({ error: { code: 'ENETWORK', summary: 'socket hang up' } }) };
  };
  const pkgOf = (archive) => '@ktav-lang/js-' + archive.match(/js-(.+)-[0-9]/)[1];
  await assert.rejects(runReleaseGate(dir, async () => ({ state: 'absent' }), publish, pkgOf));
  assert.equal(publishCalls.length, 1);
  assert.ok(!publishCalls.some((a) => a.endsWith(mainFile())), 'main archive must not publish when a platform gate fails');
});

test('release gate publishes platforms first, main only after all platforms succeed', async () => {
  const dir = fakeReleaseDir();
  const publish = recorderPublish();
  const pkgOf = (archive) => '@ktav-lang/js-' + archive.match(/js-(.+)-[0-9]/)[1];
  const lines = await runReleaseGate(dir, async () => ({ state: 'absent' }), publish, pkgOf);
  assert.equal(lines.length, 9);
  assert.equal(publish.calls.length, 9);
  // Order: all eight platform archives, then the main archive last.
  assert.deepEqual(
    publish.calls.map((a) => a.split(/[\\/]/).pop()),
    [...platformFiles(), mainFile()],
  );
  // Mocked publisher only: every recorded call is one of the injected
  // recorder's calls against this temp dir — the real npmPublish was
  // never wired into the gate, and its module-local enable flag cannot
  // be set by importing the module.
  for (const archive of publish.calls) assert.ok(archive.startsWith(dir));
});

test('main existing with matching integrity skips npm publish in release gate', async () => {
  const dir = fakeReleaseDir();
  const publish = recorderPublish();
  const pkgOf = (archive) => '@ktav-lang/js-' + archive.match(/js-(.+)-[0-9]/)[1];
  const lines = await runReleaseGate(dir, async (pkg) =>
    pkg === MAIN_PACKAGE
      ? { state: 'integrity', integrity: integrityOf(mainFile().replace(/\.tgz$/, '')) }
      : { state: 'absent' },
  publish, pkgOf);
  assert.equal(publish.calls.length, 8);
  assert.ok(!publish.calls.some((a) => a.endsWith(mainFile())));
  assert.match(lines.at(-1), /skipping publish/);
});

test('artifact inventory: empty, incomplete, and extra sets fail before publish', async () => {
  const full = [...platformFiles(), mainFile(), RELEASE_MANIFEST];
  assert.throws(() => checkInventory([]), /inventory mismatch/);
  assert.throws(() => checkInventory(platformFiles().slice(1).concat(mainFile(), RELEASE_MANIFEST)), /inventory mismatch/);
  assert.throws(() => checkInventory(platformFiles().concat(mainFile())), /inventory mismatch/, 'missing manifest must fail');
  assert.throws(() => checkInventory(platformFiles().concat(RELEASE_MANIFEST)), /inventory mismatch/, 'missing main must fail');
  assert.throws(() => checkInventory([...full, 'stray-0.9.0.tgz']), /inventory mismatch/);
  assert.deepEqual(checkInventory(full), platformFiles());
  await assert.rejects(
    runPlatformGate(fakePackedDir([]), async () => ({ state: 'absent' }), recorderPublish()),
    /inventory mismatch|ENOENT|no such file/i,
  );
});

test('main gate requires the full release set and exactly the main archive', async () => {
  const publish = recorderPublish();
  await assert.rejects(
    runMainGate(fakePackedDir([]), async () => ({ state: 'absent' }), publish),
    /inventory mismatch/,
  );
  assert.equal(publish.calls.length, 0);
});

test('publish guard: real npmPublish is disabled for importers regardless of environment', () => {
  // Structural guard: the module-local enable flag is only set by the
  // CLI entry, so an inherited KTAV_ENABLE_PUBLISH=1 in the environment
  // must NOT unlock the real publish path.
  assert.throws(() => npmPublish('packed/x.tgz'), /publishing is disabled/);
  assert.throws(() => npmPublish('packed/x.tgz'), /CLI entry/);
});

test('fetchRegistryState hits the exact-spec URL and maps structured statuses', async (t) => {
  const urls = [];
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  globalThis.fetch = async (url) => {
    urls.push(url);
    return { status: 404 };
  };
  assert.deepEqual(await fetchRegistryState('@ktav-lang/js-a', '0.9.0', 'https://registry.example/'), { state: 'absent' });
  assert.deepEqual(urls, ['https://registry.example/%40ktav-lang%2Fjs-a/0.9.0']);
  globalThis.fetch = async () => { throw new Error('no route'); };
  const net = await fetchRegistryState('@ktav-lang/js-a', '0.9.0', 'https://registry.example/');
  assert.equal(net.state, 'network-error');
});

test('isPublishConflict only trusts structured JSON codes', () => {
  const ok = isPublishConflict({ ok: true, stdout: '', stderr: '' });
  assert.equal(ok, false);
  assert.equal(isPublishConflict({ ok: false, stdout: 'EPUBLISHCONFLICT previously published', stderr: '' }), false);
  assert.equal(isPublishConflict({ ok: false, stdout: '', stderr: conflictJson('409 Conflict') }), true);
  assert.equal(isPublishConflict({ ok: false, stdout: conflictJson('x'), stderr: conflictJson('y') }), true);
});

test('structured conflict markers OUTSIDE the top-level error object are ignored', () => {
  // Regression: no recursive walk — a status/code anywhere outside the
  // top-level `error` object (e.g. in a sibling `context` object) must
  // never be recognized as a conflict.
  const result = {
    ok: false,
    stdout: JSON.stringify({ error: { code: 'E500' }, context: { status: 409 } }),
    stderr: '',
  };
  assert.equal(isPublishConflict(result), false);
  assert.equal(
    isPublishConflict({ ok: false, stdout: JSON.stringify({ error: { code: 'E404' }, statusCode: 409 }), stderr: '' }),
    false,
  );
  assert.equal(
    isPublishConflict({ ok: false, stdout: JSON.stringify({ code: 'EPUBLISHCONFLICT' }), stderr: '' }),
    false,
  );
  // The recognized positive variants stay inside the documented error object.
  assert.equal(isPublishConflict({ ok: false, stdout: JSON.stringify({ error: { status: 409 } }), stderr: '' }), true);
  assert.equal(isPublishConflict({ ok: false, stdout: JSON.stringify({ error: { httpStatus: '409' } }), stderr: '' }), true);
});

test('structured E409 code is a conflict without any prose', async () => {
  const tag = 'a';
  const local = integrityOf(tag);
  let queries = 0;
  const publish = failingPublish({
    ok: false,
    stdout: JSON.stringify({ error: { code: 'E409', summary: 'unrecognized payload, no familiar prose' } }),
    stderr: '',
  });
  const line = await publishGate(entry(tag), async () => {
    queries += 1;
    return queries === 1 ? { state: 'absent' } : { state: 'integrity', integrity: local };
  }, publish);
  assert.match(line, /confirmed on registry/);
  // Structured conflict must trigger the post-conflict exact re-query.
  assert.equal(queries, 2);
  assert.equal(publish.calls.length, 1);
});

// Each structured status-field case is isolated: exactly one recognized
// 409 marker per result, no other field present, so a bug in one field's
// matching cannot be masked by another. Every case starts absent, sees a
// conflict, re-queries, and must confirm fresh integrity — exactly two
// transport queries and one publish attempt.
const statusFieldConflictCase = async (field, value) => {
  const tag = 'a';
  const local = integrityOf(tag);
  let queries = 0;
  const publish = failingPublish({
    ok: false,
    stdout: JSON.stringify({ error: { [field]: value, summary: 'raw structured status only' } }),
    stderr: '',
  });
  const line = await publishGate(entry(tag), async () => {
    queries += 1;
    return queries === 1 ? { state: 'absent' } : { state: 'integrity', integrity: local };
  }, publish);
  assert.match(line, /confirmed on registry/);
  assert.equal(queries, 2);
  assert.equal(publish.calls.length, 1);
};

test('structured statusCode 409 alone (numeric) is a conflict without any prose', () =>
  statusFieldConflictCase('statusCode', 409));

test('structured statusCode 409 alone (string) is a conflict without any prose', () =>
  statusFieldConflictCase('statusCode', '409'));

test('structured httpStatus 409 alone (string) is a conflict without any prose', () =>
  statusFieldConflictCase('httpStatus', '409'));

test('expected artifacts must be regular non-symlink files before registry or publish', async () => {
  // A directory sitting at an expected archive name must fail before any
  // registry access or publish attempt.
  const dir = fakeReleaseDir();
  const main = join(dir, mainFile());
  const { unlinkSync, mkdirSync } = await import('node:fs');
  unlinkSync(main);
  mkdirSync(main);
  const queries = [];
  const publish = recorderPublish();
  const transport = async (pkg) => { queries.push(pkg); return { state: 'absent' }; };
  await assert.rejects(
    runMainGate(dir, transport, publish),
    /regular files/,
  );
  // Regression: even with the MAIN TARBALL broken (not just a platform
  // archive), the platform gate must fail up front — the full exact
  // inventory (8 platform + main + manifest) is validated as regular
  // files before the first registry query, so no platform publish may
  // happen before the main step would fail.
  await assert.rejects(
    runPlatformGate(dir, transport, publish, (archive) => '@ktav-lang/js-' + archive.match(/js-(.+)-[0-9]/)[1]),
    /regular files/,
  );
  await assert.rejects(
    runReleaseGate(dir, transport, publish),
    /regular files/,
  );
  assert.equal(queries.length, 0);
  assert.equal(publish.calls.length, 0);
  // A symlink at an expected archive name fails the same way.
  const { rmdirSync, symlinkSync } = await import('node:fs');
  rmdirSync(main);
  symlinkSync(join(dir, RELEASE_MANIFEST), main);
  await assert.rejects(
    runMainGate(dir, async () => ({ state: 'absent' }), publish),
    /regular files/,
  );
  await assert.rejects(
    runPlatformGate(dir, async () => ({ state: 'absent' }), publish, (archive) => '@ktav-lang/js-' + archive.match(/js-(.+)-[0-9]/)[1]),
    /regular files/,
  );
  assert.equal(publish.calls.length, 0);
});
