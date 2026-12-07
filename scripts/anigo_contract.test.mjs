// Builds this repository's real catalogue with a throwaway key (in a temp copy, never in the
// working tree) and checks it the way both AniGo apps do. Also pins the replica against the
// test vector the iOS unit tests use (ScriptModuleTests.nodeSignedIndex).
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { verifyIndex, verifyPackage, urlAllowed, Refused } from './anigo_verifier.mjs';

const root = path.resolve(import.meta.dirname, '..');
const catalogue = JSON.parse(fs.readFileSync(path.join(root, 'catalogue.json'), 'utf8'));
const platforms = ['ios', 'android'];

function code(fn) {
  try { fn(); } catch (error) { if (error instanceof Refused) return error.code; throw error; }
  return 'accepted';
}

function buildReal() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anigo-contract-'));
  for (const sub of ['scripts', 'modules', 'assets']) fs.cpSync(path.join(root, sub), path.join(dir, sub), { recursive: true });
  fs.copyFileSync(path.join(root, 'catalogue.json'), path.join(dir, 'catalogue.json'));
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const run = spawnSync('node', [path.join(dir, 'scripts', 'build_repository.mjs')], {
    encoding: 'utf8',
    env: { ...process.env, MODULE_REPOSITORY_SIGNING_JWK: JSON.stringify(privateKey.export({ format: 'jwk' })) },
  });
  assert.equal(run.status, 0, run.stderr);
  return dir;
}

const dir = buildReal();
const indexText = fs.readFileSync(path.join(dir, 'repository.json'), 'utf8');

test('the real catalogue verifies on both platforms and every listing installs', () => {
  for (const platform of platforms) {
    const index = verifyIndex(Buffer.from(indexText), { platform });
    assert.equal(index.repositoryId, 'anigo-modules');
    assert.equal(index.name, 'AniGo Modules');
    assert.deepEqual(index.compatible.map((m) => m.moduleId), catalogue.modules.map((m) => m.moduleId));
    for (const [i, listing] of index.compatible.entries()) {
      assert.ok(urlAllowed(listing.packageUrl), listing.packageUrl);
      const url = new URL(listing.packageUrl);
      assert.equal(url.hostname, 'raw.githubusercontent.com');
      assert.equal(url.pathname, listing.packagePath);
      assert.ok(listing.packagePath.startsWith('/kas021/AnyGo-Modules/main/modules/'));
      const manifest = verifyPackage(path.join(dir, catalogue.modules[i].file), listing, index, platform);
      assert.equal(manifest.version, catalogue.modules[i].version);
    }
  }
});

test('names and identity fields come through as listed', () => {
  const index = JSON.parse(indexText);
  for (const [i, module] of index.modules.entries()) {
    const entry = catalogue.modules[i];
    for (const key of ['moduleId', 'version', 'name', 'moduleFamilyId', 'moduleIdentity', 'moduleIdentityNumber']) {
      assert.equal(module[key], entry[key], key);
    }
    assert.deepEqual(module.compatibility, { anigo: 1 });
  }
});

test('tampering is refused the same way on both platforms', () => {
  const json = JSON.parse(indexText);
  const variants = {
    repositorySignatureInvalid: (j) => { j.name = 'Evil Modules'; },
    moduleSignatureInvalid: (j) => { j.modules[0].sha256 = '0'.repeat(64); },
    noSigningKey: (j) => { delete j.publicKeyJwk; },
    invalidSigningKey: (j) => { j.publicKeyJwk.crv = 'P-384'; },
    repositoryUnreadable: (j) => { j.publishedAtMs = String(j.publishedAtMs); },
  };
  for (const [expected, mutate] of Object.entries(variants)) {
    const copy = structuredClone(json);
    mutate(copy);
    for (const platform of platforms) {
      assert.equal(code(() => verifyIndex(Buffer.from(JSON.stringify(copy)), { platform })), expected, `${platform} ${expected}`);
    }
  }
  // A moved packagePath breaks that listing's signature.
  const moved = structuredClone(json);
  moved.modules[1].packagePath = moved.modules[1].packagePath.replace('/main/', '/other/');
  for (const platform of platforms) {
    assert.equal(code(() => verifyIndex(Buffer.from(JSON.stringify(moved)), { platform })), 'moduleSignatureInvalid');
  }
  // A different pinned key (an existing user of another repository) is a key change.
  const other = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'jwk' });
  for (const platform of platforms) {
    assert.equal(code(() => verifyIndex(Buffer.from(indexText), { platform, pinned: other })), 'signingKeyChanged');
  }
});

test('a package that is not the listed one is refused', () => {
  for (const platform of platforms) {
    const index = verifyIndex(Buffer.from(indexText), { platform });
    const [anime, flux] = index.compatible;
    assert.equal(code(() => verifyPackage(path.join(dir, catalogue.modules[1].file), anime, index, platform)), 'hashMismatch');
    assert.equal(code(() => verifyPackage(path.join(dir, catalogue.modules[0].file), flux, index, platform)), 'hashMismatch');
  }
});

test('the replica agrees with the app unit-test vector (iOS ScriptModuleTests.nodeSignedIndex)', () => {
  const vector = fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'app-test-vector.json'), 'utf8').trim();
  for (const platform of platforms) {
    const index = verifyIndex(Buffer.from(vector), { platform });
    assert.deepEqual(index.compatible.map((m) => m.moduleId), ['flux-a']);
    assert.equal(index.modules.length, 2);
    const renamed = vector.replace('"name":"Test Modules"', '"name":"Evil Modules"');
    assert.equal(code(() => verifyIndex(Buffer.from(renamed), { platform })), 'repositorySignatureInvalid');
    const rehashed = vector.replace('981435370632d221a3cfd961d155687857a58cbc3d61edd8d1375903f0eb5cc5', '0'.repeat(64));
    assert.equal(code(() => verifyIndex(Buffer.from(rehashed), { platform })), 'moduleSignatureInvalid');
  }
});
