// Integrity-gated, idempotent npm publish helper used by release.yml.
//
// One shared algorithm for all nine packages. Registry state comes ONLY
// from structured registry responses (exact-version HTTP status), never
// from npm CLI prose: a 200 carries the exact version's `dist.integrity`,
// a 404 proves the exact version is absent, any other status or a network
// error fails closed. A 200 is trusted only when the document carries the
// exact package `name` AND exact `version` alongside `dist.integrity` —
// any other 200 body is unverifiable and fails closed. Publish conflicts are recognized ONLY from npm's
// structured JSON error payload — the `EPUBLISHCONFLICT` or `E409` error
// code, or a numeric or string 409 in a structured status field
// (`status`, `statusCode`, or `httpStatus`) — never from message
// text. On conflict the exact spec is re-queried and the fresh integrity
// must byte-match the packed archive.
//
// Publish safety seam: the real publish path (`npmPublish`) refuses to
// spawn npm unless a module-local boolean is enabled, and only the CLI
// entry (`main()`) enables it. Importing the module in tests can never
// reach the enabled state — not even by setting any environment variable.
//
// Artifact inventory: the gate requires EXACTLY the full verified release
// set produced by the shared build job — the eight expected platform
// archives, the main archive, and `native-npm-release-manifest.json` (as
// consumed by scripts/check_release_npm.py). Empty, incomplete or extra
// sets fail before any registry access or publish.
//
// Usage: node scripts/publish-gated.mjs release <dir>
// The CLI accepts ONLY the ordered `release` mode: every production
// publish invocation validates all nine artifacts and runs the eight
// platform gates before main. `runPlatformGate`/`runMainGate` remain
// exported for tests and targeted programmatic use, but the CLI never
// enables publishing for them.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const VERSION = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
).version;

// Exactly the eight platform packages declared as optionalDependencies.
export const PLATFORM_PACKAGES = [
  '@ktav-lang/js-darwin-arm64',
  '@ktav-lang/js-darwin-x64',
  '@ktav-lang/js-linux-arm64-gnu',
  '@ktav-lang/js-linux-arm64-musl',
  '@ktav-lang/js-linux-x64-gnu',
  '@ktav-lang/js-linux-x64-musl',
  '@ktav-lang/js-win32-arm64-msvc',
  '@ktav-lang/js-win32-x64-msvc',
];
export const MAIN_PACKAGE = '@ktav-lang/ktav';

// Exact release-manifact file emitted by the shared build job; the
// packed directory must contain it alongside the nine tarballs.
export const RELEASE_MANIFEST = 'native-npm-release-manifest.json';

// npm pack names scoped packages as <scope-without-@>/<name>-<version>.tgz
// joined without the slash (ktav-lang-js-...).
const tarballName = (pkg) =>
  `${pkg.slice(1).replace('/', '-')}-${VERSION}.tgz`;

export function integrityOf(file) {
  return (
    'sha512-' +
    createHash('sha512').update(readFileSync(file)).digest('base64')
  );
}

export function nameOf(archive) {
  const res = spawnSync('tar', ['-xOf', archive, 'package/package.json'], {
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
  });
  if (res.status !== 0 || res.error) {
    throw new Error(`could not read package.json from ${archive}`);
  }
  return JSON.parse(res.stdout).name;
}

// Canonical expected set for a packed release directory: eight platform
// archives + main archive + the known release manifest, no more, no
// fewer. Every entry must be a regular non-symlink file before any
// registry access or publish.
export function expectedInventory() {
  return [
    ...PLATFORM_PACKAGES.map(tarballName),
    tarballName(MAIN_PACKAGE),
    RELEASE_MANIFEST,
  ];
}

// Exactly the full release set as above. Returns the expected
// platform archive names in order.
export function checkInventory(files) {
  const present = new Set(files);
  const expected = expectedInventory();
  const missing = expected.filter((n) => !present.has(n));
  const extra = [...present].filter((n) => !expected.includes(n));
  if (missing.length || extra.length) {
    const parts = [];
    if (missing.length) parts.push(`missing: ${missing.join(', ')}`);
    if (extra.length) parts.push(`unexpected: ${extra.join(', ')}`);
    throw new Error(`artifact inventory mismatch — ${parts.join('; ')}`);
  }
  return expected.slice(0, PLATFORM_PACKAGES.length);
}

// Every expected artifact and manifest must be a regular non-symlink file
// (lstat: a directory or symlink at an archive name fails here, before any
// registry access or publish).
function assertRegularFiles(dir, files) {
  const bad = files.filter((f) => {
    const st = lstatSync(join(dir, f), { throwIfNoEntry: false });
    return !st || !st.isFile();
  });
  if (bad.length) {
    throw new Error(
      `expected release artifacts must be regular files, not directories or symlinks — ${bad.join(', ')}`,
    );
  }
}

// Structured registry read of the EXACT `<pkg>@<version>` document.
// States: integrity | absent | registry-error | network-error.
// Redirect statuses are never followed: npm never redirects an exact-version
// document, so any 3xx is fail-closed registry-error (a redirected 404 must
// not be mistaken for absence).
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export async function fetchRegistryState(pkg, version, base = 'https://registry.npmjs.org/') {
  const url = base + encodeURIComponent(pkg) + '/' + version;
  let res;
  try {
    res = await fetch(url, {
      headers: { accept: 'application/vnd.npm.install-v1+json' },
      redirect: 'manual',
    });
  } catch (e) {
    return { state: 'network-error', message: String(e && e.message ? e.message : e) };
  }
  if (REDIRECT_STATUSES.has(res.status)) {
    return { state: 'registry-error', status: res.status, message: 'unexpected redirect' };
  }
  if (res.status === 404) return { state: 'absent' };
  if (res.status !== 200) {
    return { state: 'registry-error', status: res.status };
  }
  let doc;
  try {
    doc = JSON.parse(await res.text());
  } catch {
    return { state: 'registry-error', status: 200, message: 'unparseable registry document' };
  }
  const integrity = doc && doc.dist && doc.dist.integrity;
  // A 200 must identify the EXACT requested spec (name and version), not
  // just any document with an integrity field.
  if (!doc || doc.name !== pkg || doc.version !== version) {
    return { state: 'unverifiable' };
  }
  if (typeof integrity !== 'string' || !integrity) {
    return { state: 'unverifiable' };
  }
  return { state: 'integrity', integrity };
}

// Structured npm publish conflict detection: parse npm's --json error
// payload and look ONLY at the fields of the top-level `error` object —
// the `EPUBLISHCONFLICT` or `E409` code, or a numeric or string 409 in
// one of the documented structured status fields (`status`, `statusCode`,
// or `httpStatus`) of that error object. No recursive walk, no reliance
// on nested or context objects, and no message prose. Unparseable output
// or any other structured code is a hard failure.
const CONFLICT_CODES = new Set(['EPUBLISHCONFLICT', 'E409']);
const STATUS_FIELDS = ['status', 'statusCode', 'httpStatus'];

export function isPublishConflict(result) {
  if (result.ok) return false;
  const errors = [];
  for (const stream of [result.stdout, result.stderr]) {
    if (!stream || !stream.trim()) continue;
    try {
      const doc = JSON.parse(stream);
      if (doc && typeof doc.error === 'object' && doc.error !== null && !Array.isArray(doc.error)) {
        errors.push(doc.error);
      }
    } catch {
      // npm --json should emit structured JSON; free text is never trusted.
    }
  }
  return errors.some(
    (err) =>
      CONFLICT_CODES.has(err.code) ||
      STATUS_FIELDS.some((f) => err[f] === 409 || err[f] === '409'),
  );
}

// В журнал попадают только известные коды и фиксированные метки.
const failureCodes = new Set([
  'E400', 'E401', 'E403', 'E404', 'E422', 'E429', 'E500', 'E502', 'E503', 'E504',
  'ENEEDAUTH', 'EOTP', 'EUSAGE', 'EPRIVATE', 'EBADPLATFORM', 'EINTEGRITY',
  'ENOENT', 'EACCES', 'ENOBUFS', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND',
  'EAI_AGAIN', 'EINVALIDTAGNAME', 'EINVALIDPACKAGENAME', 'EUNSCOPED',
]);

function failureDetails(result) {
  const details = new Set();
  if (Number.isInteger(result.status)) details.add(`exit=${result.status}`);
  if (failureCodes.has(result.spawnCode)) details.add(`spawn=${result.spawnCode}`);
  const output = [result.stdout, result.stderr].filter(Boolean).join(' ');
  for (const word of output.split(/[^A-Za-z0-9_]+/)) {
    if (failureCodes.has(word)) details.add(word);
  }
  for (const [label, pattern] of [
    ['oidc', /oidc|trusted publish/i],
    ['authentication', /authentication|unauthorized|must be logged in|access token/i],
    ['provenance', /provenance|sigstore|fulcio|rekor/i],
    ['repository', /repository|repositoryurl/i],
    ['two-factor', /two.factor|one.time pass/i],
    ['platform', /unsupported platform/i],
    ['version-policy', /previously published|higher version|version already exists/i],
    ['registry-put', /PUT https:\/\/registry[.]npmjs[.]org/i],
  ]) {
    if (pattern.test(output)) details.add(label);
  }
  return [...details].join(', ') || 'unknown';
}

let publishEnabled = false;

export function npmPublishArgs(archive) {
  // npm трактует packed/name.tgz как сокращение GitHub.
  return ['publish', '--json', '--access', 'public', '--tag', 'latest', '--provenance', resolve(archive)];
}

export function npmPublish(archive) {
  // Publish guard: unreachable in tests. Only the CLI entry (`main()`)
  // below enables this module-local flag, so importing this module and
  // running the gate with the default publisher can never spawn
  // `npm publish` — regardless of any inherited environment variable.
  if (!publishEnabled) {
    throw new Error('publishing is disabled: publish capability is only enabled by the CLI entry point');
  }
  const res = spawnSync('npm', npmPublishArgs(archive), { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return {
    ok: res.status === 0 && !res.error,
    status: res.status,
    spawnCode: res.error?.code,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
  };
}

// One shared gate for a single archive. Returns a log line or throws.
export async function publishGate(entry, transport, publish) {
  const { archive, pkg } = entry;
  const local = integrityOf(archive);
  const pre = await transport(pkg, VERSION);
  if (pre.state === 'integrity') {
    if (pre.integrity !== local) {
      throw new Error(
        `${pkg}@${VERSION} already published with different integrity ` +
        `(registry: ${pre.integrity}, local: ${local}, ${archive})`,
      );
    }
    return `[gate] ${pkg}@${VERSION} already on registry with matching integrity — skipping publish`;
  }
  if (pre.state !== 'absent') {
    throw new Error(
      `could not verify ${pkg}@${VERSION} in the registry ` +
      `(state: ${pre.state}${pre.status !== undefined ? ` status: ${pre.status}` : ''}${pre.message ? `: ${pre.message}` : ''})`,
    );
  }
  const result = publish(archive);
  if (result.ok) return `[gate] published ${pkg}@${VERSION}`;
  if (!isPublishConflict(result)) {
    throw new Error(`npm publish failed for ${pkg}@${VERSION} (non-conflict): ${failureDetails(result)}`);
  }
  // Conflict after preflight confirmed absence: re-query the exact spec
  // and accept only an exact fresh-integrity match.
  const fresh = await transport(pkg, VERSION);
  if (fresh.state !== 'integrity' || fresh.integrity !== local) {
    throw new Error(
      `${pkg}@${VERSION} publish conflict but the fresh registry dist.integrity did not exactly match the packed archive (state: ${fresh.state})`,
    );
  }
  return `[gate] ${pkg}@${VERSION} confirmed on registry with matching integrity — skipping`;
}

export async function runPlatformGate(dir, transport, publish, pkgOf = nameOf) {
  const files = readdirSync(dir).sort();
  const expected = checkInventory(files);
  // Full inventory (platforms + main tarball + manifest), so a directory
  // or symlink at the main tarball name fails here before ANY platform
  // publish — the exact-inventory contract covers every artifact.
  assertRegularFiles(dir, expectedInventory());
  const lines = [];
  for (const file of expected) {
    const archive = join(dir, file);
    lines.push(await publishGate({ archive, pkg: pkgOf(archive) }, transport, publish));
  }
  return lines;
}

export async function runMainGate(dir, transport, publish) {
  // Full inventory is re-validated here too, so a main-only run cannot
  // slip past the complete release-set contract.
  const files = readdirSync(dir);
  checkInventory(files);
  assertRegularFiles(dir, expectedInventory());
  const file = tarballName(MAIN_PACKAGE);
  const archive = join(dir, file);
  return publishGate({ archive, pkg: MAIN_PACKAGE }, transport, publish);
}

// One shared, ordered release path: the full inventory is validated once
// up front (before any registry access), the eight platform gates run
// first, and the main gate runs ONLY after every platform gate succeeded.
export async function runReleaseGate(dir, transport, publish, pkgOf = nameOf) {
  const platformLines = await runPlatformGate(dir, transport, publish, pkgOf);
  const mainLine = await runMainGate(dir, transport, publish);
  return [...platformLines, mainLine];
}

// CLI entry — the only place publishing is enabled.
async function main() {
  const mode = process.argv[2];
  const dir = process.argv[3];
  if (mode !== 'release' || !dir) {
    console.error('usage: node scripts/publish-gated.mjs release <packed-dir>');
    process.exit(1);
  }
  publishEnabled = true;
  const transport = (pkg, version) => fetchRegistryState(pkg, version);
  const publish = npmPublish;
  try {
    const lines = await runReleaseGate(dir, transport, publish);
    for (const line of lines) console.log(line);
  } catch (e) {
    console.error(`::error::${e.message}`);
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1].replace(/\\/g, '/')}`).href) {
  await main();
}
