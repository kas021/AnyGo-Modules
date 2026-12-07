import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { verifyIndex, verifyPackage } from './anigo_verifier.mjs';

const script = path.resolve(import.meta.dirname, 'build_repository.mjs');

function zip(dir, file, manifest) {
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'build-repo-src-'));
  fs.writeFileSync(path.join(staging, 'module.json'), JSON.stringify(manifest));
  fs.writeFileSync(path.join(staging, 'index.js'), `// ${manifest.moduleVersion}`);
  const out = path.join(dir, file);
  fs.rmSync(out, { force: true });
  execFileSync('zip', ['-q', '-X', out, 'module.json', 'index.js'], { cwd: staging });
}

function workspace({ entry = {}, manifest = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'build-repo-'));
  fs.mkdirSync(path.join(dir, 'scripts'));
  fs.mkdirSync(path.join(dir, 'modules'));
  fs.copyFileSync(script, path.join(dir, 'scripts', 'build_repository.mjs'));
  zip(dir, 'modules/Demo-1.0.0.zip', { id: 'demo', moduleVersion: '1.0.0', contentType: 'video', anigo: { contract: 1 }, ...manifest });
  writeCatalogue(dir, [{ file: 'modules/Demo-1.0.0.zip', changelog: ['demo'], compatibility: { anigo: 1 }, ...entry }]);
  return dir;
}

function writeCatalogue(dir, modules, extra = {}) {
  fs.writeFileSync(path.join(dir, 'catalogue.json'), JSON.stringify({
    schemaVersion: 1, repositoryId: 'demo-repo', name: 'Demo', enabled: true, modules, ...extra,
  }));
}

function build(dir, jwk, env = {}) {
  return spawnSync('node', [path.join(dir, 'scripts', 'build_repository.mjs')], {
    encoding: 'utf8',
    env: { ...process.env, MODULE_REPOSITORY_SIGNING_JWK: JSON.stringify(jwk), ...env },
  });
}

const read = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'repository.json'), 'utf8'));
const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const privateJwk = privateKey.export({ format: 'jwk' });
const fixed = { PUBLISHED_AT_MS: '1700000000000' };

function verify(message, signature) {
  return crypto.verify('sha256', Buffer.from(message, 'utf8'),
    { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64'));
}

test('publishes only the public half of the signing key', () => {
  const dir = workspace();
  const run = build(dir, privateJwk, fixed);
  assert.equal(run.status, 0, run.stderr);
  const index = read(dir);
  assert.deepEqual(Object.keys(index.publicKeyJwk).sort(), ['crv', 'kty', 'x', 'y']);
  assert.ok(!JSON.stringify(index).includes(privateJwk.d));
  assert.ok(!fs.readFileSync(path.join(dir, 'SHA256SUMS'), 'utf8').includes(privateJwk.d));
});

test('refuses a missing or non-P-256 key', () => {
  const dir = workspace();
  const none = spawnSync('node', [path.join(dir, 'scripts', 'build_repository.mjs')], {
    encoding: 'utf8', env: { ...process.env, MODULE_REPOSITORY_SIGNING_JWK: '' },
  });
  assert.notEqual(none.status, 0);
  const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 1024 }).privateKey.export({ format: 'jwk' });
  assert.notEqual(build(dir, rsa, fixed).status, 0);
  const { d, ...publicOnly } = privateJwk;
  assert.notEqual(build(dir, publicOnly, fixed).status, 0);
});

test('signed messages keep the shared format, with empty bundle and minAppVersion slots', () => {
  const dir = workspace();
  assert.equal(build(dir, privateJwk, fixed).status, 0);
  const index = read(dir);
  const [module] = index.modules;
  assert.ok(!('bundle' in index) && !('defaultModules' in index) && !('minAppVersion' in module));
  assert.ok(verify([module.moduleId, module.version, '', '', '', module.contentType, '',
    String(index.publishedAtMs), module.packagePath, module.sha256].join('\n'), module.signature));
  assert.ok(verify([String(index.schemaVersion), index.repositoryId, index.name, String(index.enabled),
    String(index.publishedAtMs), '', module.signature].join('\n'), index.signature));
});

test('packages are raw files in kas021/AnyGo-Modules on main, and the signed path is the URL path', () => {
  const dir = workspace();
  assert.equal(build(dir, privateJwk, fixed).status, 0);
  const [module] = read(dir).modules;
  assert.equal(module.packagePath, '/kas021/AnyGo-Modules/main/modules/Demo-1.0.0.zip');
  assert.equal(module.packageUrl, `https://raw.githubusercontent.com${module.packagePath}`);
  assert.equal(new URL(module.packageUrl).pathname, module.packagePath);
});

test('the index passes the iOS and Android verification replicas', () => {
  const dir = workspace();
  assert.equal(build(dir, privateJwk, fixed).status, 0);
  const data = fs.readFileSync(path.join(dir, 'repository.json'));
  for (const platform of ['ios', 'android']) {
    const index = verifyIndex(data, { platform });
    assert.equal(index.compatible.length, 1);
    assert.equal(verifyPackage(path.join(dir, 'modules/Demo-1.0.0.zip'), index.compatible[0], index, platform).id, 'demo');
  }
});

test('every entry must be AniGo-compatible, and malformed compatibility is refused', () => {
  for (const bad of [undefined, null, [], 'anigo', { anigo: 'one' }, { anigo: -1 }, { anigo: 1.5 }, { anigo: 0 }, { other: 1 }]) {
    const dir = workspace();
    writeCatalogue(dir, [{ file: 'modules/Demo-1.0.0.zip', compatibility: bad }]);
    const run = build(dir, privateJwk, fixed);
    assert.notEqual(run.status, 0, JSON.stringify(bad));
    assert.match(run.stderr, /compatibility/);
  }
  const dir = workspace({ entry: { compatibility: { anigo: 1, other: 2 } } });
  assert.equal(build(dir, privateJwk, fixed).status, 0);
  assert.deepEqual(read(dir).modules[0].compatibility, { anigo: 1, other: 2 });
});

test('a package without an anigo block in module.json is refused', () => {
  const dir = workspace({ manifest: { anigo: undefined } });
  const run = build(dir, privateJwk, fixed);
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /anigo block/);
});

test('name: the catalogue name wins, then the manifest name, else none', () => {
  const both = workspace({ entry: { name: 'Listed' }, manifest: { name: 'Manifest' } });
  assert.equal(build(both, privateJwk, fixed).status, 0);
  assert.equal(read(both).modules[0].name, 'Listed');
  const manifestOnly = workspace({ manifest: { name: 'Manifest' } });
  assert.equal(build(manifestOnly, privateJwk, fixed).status, 0);
  assert.equal(read(manifestOnly).modules[0].name, 'Manifest');
  const neither = workspace();
  assert.equal(build(neither, privateJwk, fixed).status, 0);
  assert.ok(!('name' in read(neither).modules[0]));
});

test('catalogue identity fields must match the package manifest', () => {
  const ok = workspace({
    entry: { moduleId: 'demo', version: '1.0.0', moduleFamilyId: 'fam', moduleIdentity: 'ID-1', moduleIdentityNumber: 7 },
    manifest: { moduleFamilyId: 'fam', moduleIdentity: 'ID-1', moduleIdentityNumber: 7 },
  });
  assert.equal(build(ok, privateJwk, fixed).status, 0);
  assert.equal(read(ok).modules[0].moduleIdentityNumber, 7);
  for (const entry of [{ moduleId: 'other' }, { version: '1.0.1' }, { moduleFamilyId: 'x' }, { moduleIdentityNumber: 8 }]) {
    const run = build(workspace({ entry }), privateJwk, fixed);
    assert.notEqual(run.status, 0, JSON.stringify(entry));
    assert.match(run.stderr, /does not match the package/);
  }
});

test('bundle and default-module fields are refused', () => {
  for (const extra of [{ bundleFile: 'bundles/B.zip' }, { bundleVersion: 1 }, { defaultModules: { video: 'demo' } }]) {
    const dir = workspace();
    writeCatalogue(dir, [{ file: 'modules/Demo-1.0.0.zip', compatibility: { anigo: 1 } }], extra);
    assert.notEqual(build(dir, privateJwk, fixed).status, 0);
  }
});

test('an unchanged catalogue leaves repository.json untouched; a change advances publishedAtMs', () => {
  const dir = workspace();
  assert.equal(build(dir, privateJwk, fixed).status, 0);
  const first = fs.readFileSync(path.join(dir, 'repository.json'), 'utf8');
  const again = build(dir, privateJwk);
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /left unchanged/);
  assert.equal(fs.readFileSync(path.join(dir, 'repository.json'), 'utf8'), first);

  zip(dir, 'modules/Demo-1.0.1.zip', { id: 'demo', moduleVersion: '1.0.1', contentType: 'video', anigo: { contract: 1 } });
  writeCatalogue(dir, [{ file: 'modules/Demo-1.0.1.zip', compatibility: { anigo: 1 } }]);
  assert.equal(build(dir, privateJwk).status, 0);
  const next = read(dir);
  assert.ok(next.publishedAtMs > 1700000000000);
  assert.equal(next.modules[0].version, '1.0.1');
  assert.equal(next.modules[0].publishedAtMs, next.publishedAtMs);

  // A changelog edit alone is a content change too.
  writeCatalogue(dir, [{ file: 'modules/Demo-1.0.1.zip', compatibility: { anigo: 1 }, changelog: ['edited'] }]);
  assert.equal(build(dir, privateJwk).status, 0);
  assert.ok(read(dir).publishedAtMs > next.publishedAtMs);
});

test('version downgrades, same-version content changes and repositoryId changes are refused', () => {
  const dir = workspace();
  zip(dir, 'modules/Demo-1.0.1.zip', { id: 'demo', moduleVersion: '1.0.1', contentType: 'video', anigo: { contract: 1 } });
  writeCatalogue(dir, [{ file: 'modules/Demo-1.0.1.zip', compatibility: { anigo: 1 } }]);
  assert.equal(build(dir, privateJwk, fixed).status, 0);

  writeCatalogue(dir, [{ file: 'modules/Demo-1.0.0.zip', compatibility: { anigo: 1 } }]);
  assert.match(build(dir, privateJwk).stderr, /downgrade/);

  zip(dir, 'modules/Demo-1.0.1-rebuilt.zip', { id: 'demo', moduleVersion: '1.0.1', contentType: 'video', anigo: { contract: 1 }, x: 1 });
  writeCatalogue(dir, [{ file: 'modules/Demo-1.0.1-rebuilt.zip', compatibility: { anigo: 1 } }]);
  assert.match(build(dir, privateJwk).stderr, /without a new version/);

  writeCatalogue(dir, [{ file: 'modules/Demo-1.0.1.zip', compatibility: { anigo: 1 } }], { repositoryId: 'renamed' });
  assert.match(build(dir, privateJwk).stderr, /repositoryId changed/);
});

test('publishedAtMs never moves backwards', () => {
  const dir = workspace();
  assert.equal(build(dir, privateJwk, fixed).status, 0);
  writeCatalogue(dir, [{ file: 'modules/Demo-1.0.0.zip', compatibility: { anigo: 1 }, changelog: ['x'] }]);
  assert.notEqual(build(dir, privateJwk, { PUBLISHED_AT_MS: '1600000000000' }).status, 0);
});
