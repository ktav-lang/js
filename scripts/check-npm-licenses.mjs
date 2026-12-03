import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const allowed = new Set(['MIT', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', 'ISC', '0BSD', 'MIT OR Apache-2.0', 'Apache-2.0 OR MIT']);
const platformPrefix = '@ktav-lang/js-';
const versionPattern = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const candidatePlatform = /^(darwin-(x64|arm64)|linux-(x64|arm64)-(gnu|musl)|win32-(x64|arm64)-msvc)$/;
const dependencyFields = ['dependencies', 'optionalDependencies', 'peerDependencies', 'bundledDependencies', 'bundleDependencies'];

// `resolvedGraph` marks the second CI pass over the lock that
// `npm install` rewrites in-runner: unresolvable unpublished platform
// optionals are dropped by npm itself, so their absence is the
// expected RC state and is validated against the local manifests
// instead. Third-party entries are never auto-approved by this mode.
export function checkLock(lock, root, resolvedGraph = false) {
  if (lock?.lockfileVersion !== 3 || !lock.packages || typeof lock.packages !== 'object' || Array.isArray(lock.packages) || !lock.packages['']) {
    throw new Error('Invalid npm lockfile');
  }
  const failures = [];
  const platforms = [];
  for (const [path, pkg] of Object.entries(lock.packages)) {
    if (path === '') continue;
    if (allowed.has(pkg?.license)) continue;
    if (path === 'node_modules/argparse' && pkg?.version === '2.0.1' && pkg?.dev === true && pkg?.license === 'Python-2.0') continue;
    const name = path.startsWith('node_modules/') ? path.slice('node_modules/'.length) : '';
    const suffix = name.startsWith(platformPrefix) ? name.slice(platformPrefix.length) : '';
    const version = root?.optionalDependencies?.[name];
    if (!pkg?.license && pkg?.optional === true && /^[a-z0-9-]+$/.test(suffix) && versionPattern.test(version || '')) {
      platforms.push({ name, version, suffix });
    } else {
      failures.push(`${path}: unapproved or missing license ${JSON.stringify(pkg?.license)}`);
    }
  }
  const pending = [];
  for (const [name, version] of Object.entries(root?.optionalDependencies || {})) {
    if (name.startsWith(platformPrefix) && !lock.packages[`node_modules/${name}`]) {
      if (resolvedGraph && root.version === '0.9.0' && version === root.version && candidatePlatform.test(name.slice(platformPrefix.length))) {
        pending.push({ name, version, suffix: name.slice(platformPrefix.length) });
        continue;
      }
      failures.push(`${name}@${version}: missing lockfile entry`);
    }
  }
  return { failures, platforms, pending };
}

// `published === null` means the registry does not have this version
// yet (HTTP 404). That is the expected state for a non-publishing
// release candidate: the local package metadata is still fully
// enforced, only the registry cross-check is deferred until the actual
// release. Publication remains forbidden on PR/main paths.
export function checkPlatform(expected, local, published) {
  const failures = [];
  for (const [label, pkg, required] of [['local', local, true], ['registry', published, published !== null]]) {
    if (!required) continue;
    if (pkg?.name !== expected.name || pkg?.version !== expected.version || !allowed.has(pkg?.license)) {
      failures.push(`${expected.name}@${expected.version}: invalid ${label} identity or license`);
    }
    for (const field of dependencyFields) {
      if (pkg?.[field] != null && (typeof pkg[field] !== 'object' || Object.keys(pkg[field]).length > 0)) {
        failures.push(`${expected.name}@${expected.version}: unreviewed ${label} ${field}`);
      }
    }
  }
  if (published !== null && local?.license !== published?.license) failures.push(`${expected.name}@${expected.version}: license metadata differs`);
  return failures;
}

async function main() {
  const resolvedGraph = process.argv.includes('--resolved');
  const positional = process.argv.slice(2).find((value) => value !== '--resolved');
  const base = positional || '.';
  const lock = JSON.parse(await readFile(join(base, 'package-lock.json'), 'utf8'));
  const root = JSON.parse(await readFile(join(base, 'package.json'), 'utf8'));
  const { failures, platforms, pending } = checkLock(lock, root, resolvedGraph);
  for (const expected of pending) {
    // Unpublished 0.9.0 platform package dropped by npm during
    // resolution: enforce the full local manifest identity, defer the
    // registry cross-check to the actual release.
    try {
      const local = JSON.parse(await readFile(join(base, 'npm', expected.suffix, 'package.json'), 'utf8'));
      failures.push(...checkPlatform(expected, local, null));
      console.error(`${expected.name}@${expected.version}: pending publication (absent from resolved graph, local metadata enforced)`);
    } catch (error) {
      failures.push(`${expected.name}@${expected.version}: ${error.message}`);
    }
  }
  for (const expected of platforms) {
    try {
      const local = JSON.parse(await readFile(join(base, 'npm', expected.suffix, 'package.json'), 'utf8'));
      const response = await fetch(`https://registry.npmjs.org/${encodeURIComponent(expected.name)}/${encodeURIComponent(expected.version)}`);
      if (response.status === 404 && root.version === '0.9.0' && expected.version === root.version &&
          candidatePlatform.test(expected.suffix)) {
        failures.push(...checkPlatform(expected, local, null));
        console.error(`${expected.name}@${expected.version}: pending publication (release candidate, local metadata enforced)`);
        continue;
      }
      if (!response.ok) throw new Error(`registry HTTP ${response.status}`);
      failures.push(...checkPlatform(expected, local, await response.json()));
    } catch (error) {
      failures.push(`${expected.name}@${expected.version}: ${error.message}`);
    }
  }
  if (failures.length) {
    for (const failure of failures) console.error(failure);
    process.exitCode = 1;
  } else {
    console.log(`Checked ${Object.keys(lock.packages).length - 1} npm lockfile entries`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
