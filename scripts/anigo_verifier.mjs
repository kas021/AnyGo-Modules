// A Node replica of how AniGo accepts this repository, used by the tests and by
// `node scripts/anigo_verifier.mjs [repository.json]` before a release.
//
// Mirrors, check for check:
// - iOS:     app/SyntheticClips/Modules/ModuleRepositoryVerifier.swift (verifyIndex, verifyPackage)
//            and ScriptModuleManifest.decode / ScriptModuleImporter.isAllowed;
// - Android: android/app/src/main/java/uk/synthetiq/anigo/Modules.java (parseIndex, verifyIndex,
//            verifyPackage, manifest, allowed).
// Not replicated: the apps' own zip readers (size/CRC/zip64/encryption limits). The packages
// here are byte-identical to ones both apps already install from the shared repository.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export const ANIGO_CONTRACT = 1; // anigoSupportedContract (iOS), Modules.CONTRACT (Android)
const MAX_INDEX = 1024 * 1024;
const MAX_PACKAGE = 15 * 1024 * 1024;
const P = BigInt('0xffffffff00000001000000000000000000000000ffffffffffffffffffffffff');
const B = BigInt('0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604b');

export class Refused extends Error {
  constructor(code, detail) { super(detail ? `${code}: ${detail}` : code); this.code = code; }
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isInteger = (v) => typeof v === 'number' && Number.isInteger(v);

// ------------------------------------------------------------------ decoding
// Swift JSONDecoder: required keys must exist with the right type; decodeIfPresent accepts
// absent or null but throws on a wrong type; `try?` fields silently become nil.
function iosDecode(json) {
  const req = (o, k, t) => { if (t(o[k])) return o[k]; throw new Refused('repositoryUnreadable', k); };
  const opt = (o, k, t) => { if (o[k] == null) return null; if (t(o[k])) return o[k]; throw new Refused('repositoryUnreadable', k); };
  const str = (v) => typeof v === 'string';
  if (!isObject(json)) throw new Refused('repositoryUnreadable');
  const index = {
    schemaVersion: req(json, 'schemaVersion', isInteger),
    repositoryId: req(json, 'repositoryId', str),
    name: req(json, 'name', str),
    enabled: req(json, 'enabled', (v) => typeof v === 'boolean'),
    publishedAtMs: req(json, 'publishedAtMs', isInteger),
    signature: req(json, 'signature', str),
    bundleSignature: null,
    key: null,
    modules: [],
  };
  const bundle = opt(json, 'bundle', isObject);
  if (bundle) index.bundleSignature = opt(bundle, 'signature', str);
  const jwk = opt(json, 'publicKeyJwk', isObject);
  if (jwk) index.key = { kty: req(jwk, 'kty', str), crv: req(jwk, 'crv', str), x: req(jwk, 'x', str), y: req(jwk, 'y', str) };
  for (const m of req(json, 'modules', Array.isArray)) {
    if (!isObject(m)) throw new Refused('repositoryUnreadable', 'module');
    let anigo = null;
    // compatibility: [String: Int]? via try? -> one non-integer value drops the whole map.
    if (isObject(m.compatibility) && Object.values(m.compatibility).every(isInteger)) anigo = m.compatibility.anigo ?? null;
    index.modules.push({
      moduleId: req(m, 'moduleId', str),
      familyId: opt(m, 'moduleFamilyId', str),
      identity: opt(m, 'moduleIdentity', str),
      identityNumber: opt(m, 'moduleIdentityNumber', (v) => typeof v === 'number'),
      contentType: opt(m, 'contentType', str),
      version: req(m, 'version', str),
      minAppVersion: opt(m, 'minAppVersion', str),
      packageUrl: req(m, 'packageUrl', str),
      packagePath: req(m, 'packagePath', str),
      sha256: req(m, 'sha256', str),
      signature: req(m, 'signature', str),
      publishedAtMs: opt(m, 'publishedAtMs', isInteger),
      anigo,
    });
  }
  return index;
}

// org.json: integral numbers only for longs, strings strictly typed, a malformed key is unreadable.
function androidDecode(json) {
  const unreadable = (k) => new Refused('repositoryUnreadable', k);
  const reqString = (o, k) => { if (typeof o[k] === 'string') return o[k]; throw unreadable(k); };
  const optString = (o, k) => { if (o[k] == null) return null; if (typeof o[k] === 'string') return o[k]; throw unreadable(k); };
  const optLong = (o, k) => { if (o[k] == null) return null; if (isInteger(o[k])) return o[k]; throw unreadable(k); };
  if (!isObject(json)) throw unreadable();
  const schema = optLong(json, 'schemaVersion');
  const published = optLong(json, 'publishedAtMs');
  if (schema == null || published == null || typeof json.enabled !== 'boolean') throw unreadable('header');
  if (!Array.isArray(json.modules)) throw unreadable('modules');
  const modules = json.modules.map((m) => {
    if (!isObject(m)) throw unreadable('module');
    if (m.moduleIdentityNumber != null && typeof m.moduleIdentityNumber !== 'number') throw unreadable('moduleIdentityNumber');
    let anigo = null;
    if (isObject(m.compatibility) && Object.values(m.compatibility).every(isInteger) && typeof m.compatibility.anigo === 'number') {
      anigo = m.compatibility.anigo;
    }
    return {
      moduleId: reqString(m, 'moduleId'), familyId: optString(m, 'moduleFamilyId'), identity: optString(m, 'moduleIdentity'),
      identityNumber: typeof m.moduleIdentityNumber === 'number' ? m.moduleIdentityNumber : null,
      contentType: optString(m, 'contentType'), version: reqString(m, 'version'), minAppVersion: optString(m, 'minAppVersion'),
      packageUrl: reqString(m, 'packageUrl'), packagePath: reqString(m, 'packagePath'), sha256: reqString(m, 'sha256'),
      signature: reqString(m, 'signature'), publishedAtMs: optLong(m, 'publishedAtMs'), anigo,
    };
  });
  const bundle = isObject(json.bundle) ? json.bundle : null;
  let key = null;
  if (isObject(json.publicKeyJwk)) {
    const k = json.publicKeyJwk;
    if (![k.kty, k.crv, k.x, k.y].every((v) => typeof v === 'string')) throw unreadable('publicKeyJwk');
    key = { kty: k.kty, crv: k.crv, x: k.x, y: k.y };
  } else if (json.publicKeyJwk != null) throw unreadable('publicKeyJwk');
  return {
    schemaVersion: schema, repositoryId: reqString(json, 'repositoryId'), name: reqString(json, 'name'), enabled: json.enabled,
    publishedAtMs: published, bundleSignature: bundle ? optString(bundle, 'signature') : null, modules,
    signature: reqString(json, 'signature'), key,
  };
}

// ------------------------------------------------------------------ messages
// JS Number#toString, which is what the generator signed; the apps' jsNumber matches it for integers.
function jsNumber(v) { return String(v); }

export function indexMessage(i) {
  return [String(i.schemaVersion), i.repositoryId, i.name, String(i.enabled), String(i.publishedAtMs),
    i.bundleSignature ?? '', ...i.modules.map((m) => m.signature)].join('\n');
}

export function moduleMessage(m, indexPublishedAtMs) {
  return [m.moduleId, m.version, m.familyId ?? '', m.identity ?? '',
    m.identityNumber == null ? '' : jsNumber(m.identityNumber), m.contentType ?? 'video', m.minAppVersion ?? '',
    String(m.publishedAtMs ?? indexPublishedAtMs), m.packagePath, m.sha256].join('\n');
}

const compatible = (m) => m.anigo != null && m.anigo >= 1 && m.anigo <= ANIGO_CONTRACT;

// ------------------------------------------------------------------ keys and signatures
function b64url(text, platform) {
  let s = text.replace(/-/g, '+').replace(/_/g, '/');
  s = platform === 'ios' ? s.replace(/^=+|=+$/g, '') : s.replace(/=+$/, '');
  const pad = (4 - (s.length % 4)) % 4;
  if (pad === 3) return null;
  if (!/^[A-Za-z0-9+/]*$/.test(s)) return null;
  return Buffer.from(s + '='.repeat(pad), 'base64');
}

function publicKey(k, platform) {
  if (!k || k.kty !== 'EC' || k.crv !== 'P-256') throw new Refused('invalidSigningKey');
  const x = b64url(k.x, platform);
  const y = b64url(k.y, platform);
  if (!x || !y || x.length !== 32 || y.length !== 32) throw new Refused('invalidSigningKey');
  const bx = BigInt(`0x${x.toString('hex')}`);
  const by = BigInt(`0x${y.toString('hex')}`);
  const mod = (a) => ((a % P) + P) % P;
  // Android checks the point explicitly; iOS's x963 init rejects off-curve points the same way.
  if (bx >= P || by >= P || mod(by * by) !== mod(bx * bx * bx - 3n * bx + B)) throw new Refused('invalidSigningKey');
  return crypto.createPublicKey({ key: spki(x, y), format: 'der', type: 'spki' });
}

function spki(x, y) {
  // SubjectPublicKeyInfo for an uncompressed P-256 point.
  const prefix = Buffer.from('3059301306072a8648ce3d020106082a8648ce3d030107034200', 'hex');
  return Buffer.concat([prefix, Buffer.from([4]), x, y]);
}

function valid(base64, message, key) {
  // Standard base64 only (Data(base64Encoded:) / java.util.Base64), exactly 64 raw bytes r||s.
  if (typeof base64 !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(base64) || base64.length % 4 !== 0) return false;
  const raw = Buffer.from(base64, 'base64');
  if (raw.length !== 64) return false;
  return crypto.verify('sha256', Buffer.from(message, 'utf8'), { key, dsaEncoding: 'ieee-p1363' }, raw);
}

function sameKey(a, b, platform) {
  return a.kty === b.kty && a.crv === b.crv && Buffer.compare(b64url(a.x, platform) ?? Buffer.alloc(0), b64url(b.x, platform) ?? Buffer.alloc(1)) === 0
    && Buffer.compare(b64url(a.y, platform) ?? Buffer.alloc(0), b64url(b.y, platform) ?? Buffer.alloc(1)) === 0;
}

// ------------------------------------------------------------------ public checks
export function verifyIndex(data, { platform, pinned = null }) {
  if (data.length > MAX_INDEX) throw new Refused('tooLarge');
  let json;
  try { json = JSON.parse(Buffer.from(data).toString('utf8')); } catch (_) { throw new Refused('repositoryUnreadable'); }
  const index = platform === 'ios' ? iosDecode(json) : androidDecode(json);
  if (!index.key) throw new Refused('noSigningKey');
  if (pinned && !sameKey(pinned, index.key, platform)) throw new Refused('signingKeyChanged');
  const key = publicKey(index.key, platform);
  if (!valid(index.signature, indexMessage(index), key)) throw new Refused('repositorySignatureInvalid');
  for (const m of index.modules) {
    if (compatible(m) && !valid(m.signature, moduleMessage(m, index.publishedAtMs), key)) {
      throw new Refused('moduleSignatureInvalid', m.moduleId);
    }
  }
  return { ...index, compatible: index.modules.filter(compatible) };
}

function safeComponent(v) {
  return typeof v === 'string' && v.length >= 1 && v.length <= 100 && !v.startsWith('.') && /^[A-Za-z0-9._+-]+$/.test(v);
}

function textOf(v, platform) {
  let raw = typeof v === 'string' ? v : null;
  if (raw == null && platform === 'android' && typeof v === 'number') raw = jsNumber(v);
  if (raw == null) return null;
  raw = raw.trim();
  return raw || null;
}

export function readPackage(file) {
  const entries = execFileSync('unzip', ['-Z1', file], { encoding: 'utf8' }).split('\n').filter(Boolean);
  for (const e of entries) if (e.includes('..') || e.startsWith('/') || e.includes('\\')) throw new Refused('package', `unsafe path ${e}`);
  const pick = (name) => entries.find((e) => e === name) ?? entries.find((e) => e.split('/').length === 2 && e.endsWith(`/${name}`));
  const mj = pick('module.json');
  const js = pick('index.js');
  if (!mj || !js) throw new Refused('package', 'module.json and index.js must be at the root or one folder deep');
  const moduleJSON = execFileSync('unzip', ['-p', file, mj]);
  const indexJS = execFileSync('unzip', ['-p', file, js], { maxBuffer: MAX_PACKAGE });
  try { new TextDecoder('utf-8', { fatal: true }).decode(indexJS); } catch (_) { throw new Refused('package', 'index.js is not UTF-8'); }
  return { moduleJSON, indexJS };
}

export function decodeManifest(bytes, platform) {
  let json;
  try { json = JSON.parse(bytes.toString('utf8')); } catch (_) { throw new Refused('manifestUnreadable'); }
  if (!isObject(json)) throw new Refused('manifestUnreadable');
  const config = isObject(json.config) ? json.config : {};
  const id = textOf(json.id, platform) ?? textOf(json.moduleId, platform);
  const version = textOf(json.moduleVersion, platform) ?? textOf(json.version, platform) ?? textOf(config.moduleVersion, platform);
  if (!id || !version) throw new Refused('manifestUnreadable');
  if (!safeComponent(id) || !safeComponent(version)) throw new Refused('unsafeIdentifier');
  if (!('anigo' in json)) throw new Refused('notForAniGo');
  const contract = isObject(json.anigo) ? json.anigo.contract : undefined;
  if (!isInteger(contract) || contract < 1) throw new Refused('missingContract');
  if (contract > ANIGO_CONTRACT) throw new Refused('needsNewerContract');
  return { id, version, name: textOf(json.name, platform) ?? id, contract };
}

export function verifyPackage(file, listing, index, platform) {
  const data = fs.readFileSync(file);
  if (data.length > MAX_PACKAGE) throw new Refused('tooLarge');
  const key = publicKey(index.key, platform);
  if (!compatible(listing)) throw new Refused('notCompatible');
  if (!valid(listing.signature, moduleMessage(listing, index.publishedAtMs), key)) throw new Refused('moduleSignatureInvalid', listing.moduleId);
  const digest = crypto.createHash('sha256').update(data).digest('hex');
  if (digest !== listing.sha256.toLowerCase()) throw new Refused('hashMismatch');
  const manifest = decodeManifest(readPackage(file).moduleJSON, platform);
  if (manifest.id !== listing.moduleId || manifest.version !== listing.version) throw new Refused('packageDoesNotMatchListing');
  return manifest;
}

// Release builds: https with a host and no credentials (Android parses with java.net.URI).
export function urlAllowed(link) {
  let u;
  try { u = new URL(link); } catch (_) { return false; }
  return u.protocol === 'https:' && !!u.hostname && !u.username && !u.password;
}

// ------------------------------------------------------------------ CLI
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  const root = path.resolve(import.meta.dirname, '..');
  const indexFile = path.resolve(process.argv[2] ?? path.join(root, 'repository.json'));
  const catalogue = JSON.parse(fs.readFileSync(path.join(root, 'catalogue.json'), 'utf8'));
  const data = fs.readFileSync(indexFile);
  for (const platform of ['ios', 'android']) {
    const index = verifyIndex(data, { platform });
    if (index.compatible.length !== index.modules.length) throw new Error(`${platform}: some listings are not AniGo-compatible`);
    for (const [i, listing] of index.modules.entries()) {
      if (!urlAllowed(listing.packageUrl)) throw new Error(`${platform}: packageUrl refused for ${listing.moduleId}`);
      const manifest = verifyPackage(path.join(root, catalogue.modules[i].file), listing, index, platform);
      console.log(`${platform}: ${listing.moduleId} ${manifest.version} verified`);
    }
  }
}
