// Builds the signed AniGo module index (repository.json) and SHA256SUMS from catalogue.json.
//
// Trimmed from Synthetiq-Modules' build_repository.mjs. The signed message formats are
// unchanged, so AniGo's verifiers (iOS ModuleRepositoryVerifier, Android Modules.java)
// check this index exactly as they check the shared one. Differences:
// - packages are served as raw files from this repository's main branch (no GitHub releases);
// - there is no bootstrap bundle and no defaultModules: AniGo reads neither, and both
//   verifiers treat a missing bundle as an empty bundle signature in the index message;
// - every entry must declare compatibility.anigo, and may declare moduleId / version / identity
//   fields that are cross-checked against the package's own module.json;
// - publishedAtMs advances whenever the listed content changes, and an unchanged catalogue
//   leaves repository.json untouched (ECDSA signatures are randomised, so re-signing
//   identical content would otherwise produce a new commit on every run).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const REPOSITORY_SLUG = 'kas021/AnyGo-Modules';
const BRANCH = 'main';

const root = path.resolve(import.meta.dirname, '..');
const catalogue = JSON.parse(fs.readFileSync(path.join(root, 'catalogue.json'), 'utf8'));
const privateJwkRaw = process.env.MODULE_REPOSITORY_SIGNING_JWK;
if (!privateJwkRaw) throw new Error('MODULE_REPOSITORY_SIGNING_JWK is required');
const privateJwk = JSON.parse(privateJwkRaw);
if (privateJwk.kty !== 'EC' || privateJwk.crv !== 'P-256' || !privateJwk.d) {
  throw new Error('MODULE_REPOSITORY_SIGNING_JWK must be a private P-256 EC JWK');
}
const privateKey = crypto.createPrivateKey({ key: privateJwk, format: 'jwk' });
// Public half only (never d). Clients pin this key on first use.
const publicKeyJwk = { kty: privateJwk.kty, crv: privateJwk.crv, x: privateJwk.x, y: privateJwk.y };
const existingIndexPath = path.join(root, 'repository.json');
const existingIndex = fs.existsSync(existingIndexPath)
  ? JSON.parse(fs.readFileSync(existingIndexPath, 'utf8'))
  : null;

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function sign(message) {
  return crypto.sign('sha256', Buffer.from(message, 'utf8'), {
    key: privateKey,
    dsaEncoding: 'ieee-p1363',
  }).toString('base64');
}

function zipEntries(file) {
  return execFileSync('unzip', ['-Z1', file], { encoding: 'utf8' })
    .split('\n').map((line) => line.trim()).filter(Boolean);
}

function readManifest(file) {
  const entries = zipEntries(file);
  for (const entry of entries) {
    if (entry.includes('..') || entry.startsWith('/') || entry.includes('\\')) {
      throw new Error(`${path.basename(file)} contains an unsafe path: ${entry}`);
    }
  }
  const candidates = entries.filter((entry) => {
    const depth = entry.split('/').filter(Boolean).length;
    return entry.endsWith('.json') && depth <= 2 && !entry.toLowerCase().includes('metadata');
  });
  for (const entry of candidates) {
    try {
      const decoded = JSON.parse(execFileSync('unzip', ['-p', file, entry], { encoding: 'utf8' }));
      if (decoded.id || decoded.moduleId) return decoded;
    } catch (_) {}
  }
  throw new Error(`${path.basename(file)} has no valid root module manifest`);
}

function text(value) {
  const result = value == null ? '' : String(value).trim();
  return result || null;
}

function versionOf(manifest) {
  return text(manifest.moduleVersion) || text(manifest.version) || text(manifest.config?.moduleVersion);
}

function valueOf(manifest, key) {
  return manifest[key] ?? manifest.config?.[key];
}

function compareVersions(left, right) {
  const a = String(left).split(/[^0-9]+/).filter(Boolean).map(Number);
  const b = String(right).split(/[^0-9]+/).filter(Boolean).map(Number);
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i += 1) {
    const difference = (a[i] ?? 0) - (b[i] ?? 0);
    if (difference !== 0) return Math.sign(difference);
  }
  return 0;
}

// The signed path is the raw URL's path, so a listing cannot be pointed at another file.
function packagePath(file) {
  const parts = file.split('/').map(encodeURIComponent).join('/');
  return `/${REPOSITORY_SLUG}/${BRANCH}/${parts}`;
}

function validatePresentation(item) {
  if (!item.presentation) return;
  if (typeof item.presentation !== 'object' || Array.isArray(item.presentation)) {
    throw new Error(`${item.file} has invalid presentation metadata`);
  }
  const iconUrl = text(item.presentation.iconUrl);
  if (!iconUrl) return;
  let parsed;
  try {
    parsed = new URL(iconUrl);
  } catch (_) {
    throw new Error(`${item.file} has an invalid presentation icon URL`);
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) {
    throw new Error(`${item.file} presentation icon must use plain HTTPS`);
  }
  const prefix = `/${REPOSITORY_SLUG}/${BRANCH}/assets/module-icons/`;
  if (parsed.hostname !== 'raw.githubusercontent.com' || !parsed.pathname.startsWith(prefix)) {
    throw new Error(`${item.file} presentation icon must be hosted in this repository`);
  }
  const relative = parsed.pathname.slice(`/${REPOSITORY_SLUG}/${BRANCH}/`.length);
  const iconPath = path.join(root, relative);
  if (!fs.existsSync(iconPath)) throw new Error(`${item.file} is missing ${relative}`);
  const bytes = fs.readFileSync(iconPath);
  const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (bytes.length > 256 * 1024 || !bytes.subarray(0, 8).equals(pngMagic)) {
    throw new Error(`${relative} must be a PNG no larger than 256 KB`);
  }
}

function validateCompatibility(item) {
  const value = item.compatibility;
  if (value == null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${item.file} needs compatibility metadata (this repository is AniGo-only)`);
  }
  for (const [client, level] of Object.entries(value)) {
    if (!client || !Number.isInteger(level) || level < 0) {
      throw new Error(`${item.file} has invalid compatibility entry: ${client}`);
    }
  }
  if (!Number.isInteger(value.anigo) || value.anigo < 1) {
    throw new Error(`${item.file} needs compatibility.anigo >= 1, otherwise AniGo hides it`);
  }
}

// Optional catalogue fields that must agree with the package's own manifest.
function crossCheck(item, actual) {
  for (const [key, value] of Object.entries(actual)) {
    if (item[key] !== undefined && item[key] !== value) {
      throw new Error(`${item.file}: catalogue ${key} ${JSON.stringify(item[key])} does not match the package (${JSON.stringify(value)})`);
    }
  }
}

if (catalogue.bundleFile || catalogue.bundleVersion || catalogue.defaultModules) {
  throw new Error('This repository publishes no bundle or default modules; remove them from catalogue.json');
}
if (!Array.isArray(catalogue.modules) || catalogue.modules.length === 0) {
  throw new Error('catalogue.json lists no modules');
}
const minAppVersion = text(catalogue.minAppVersion);

const ids = new Set();
const identities = new Set();
const identityNumbers = new Set();
const entries = catalogue.modules.map((item) => {
  validatePresentation(item);
  validateCompatibility(item);
  if (!/^modules\/[A-Za-z0-9._+-]+\.zip$/.test(item.file ?? '')) {
    throw new Error(`${item.file} must be a .zip directly under modules/ with a plain file name`);
  }
  const absolute = path.join(root, item.file);
  if (!fs.existsSync(absolute)) throw new Error(`Missing ${item.file}`);
  if (fs.statSync(absolute).size > 15 * 1024 * 1024) throw new Error(`${item.file} exceeds 15 MB`);
  const manifest = readManifest(absolute);
  const moduleId = text(manifest.id) || text(manifest.moduleId);
  const moduleVersion = versionOf(manifest);
  const moduleFamilyId = text(valueOf(manifest, 'moduleFamilyId'));
  const moduleIdentity = text(valueOf(manifest, 'moduleIdentity'));
  const rawNumber = valueOf(manifest, 'moduleIdentityNumber');
  const moduleIdentityNumber = rawNumber == null ? null : Number(rawNumber);
  const contentType = (text(manifest.contentType) || 'video').toLowerCase();
  if (!moduleId || !moduleVersion) throw new Error(`${item.file} lacks id or version`);
  if (!manifest.anigo || typeof manifest.anigo !== 'object') {
    throw new Error(`${item.file} has no anigo block in module.json, so AniGo would refuse it`);
  }
  crossCheck(item, { moduleId, version: moduleVersion, moduleFamilyId, moduleIdentity, moduleIdentityNumber });
  if (!['video', 'image', 'text', 'music'].includes(contentType)) throw new Error(`${item.file} has invalid contentType`);
  if (ids.has(moduleId)) throw new Error(`Duplicate module id: ${moduleId}`);
  ids.add(moduleId);
  if (moduleIdentity && identities.has(moduleIdentity)) throw new Error(`Duplicate identity: ${moduleIdentity}`);
  if (moduleIdentity) identities.add(moduleIdentity);
  const numberKey = moduleIdentityNumber == null ? null : `${contentType}:${moduleIdentityNumber}`;
  if (numberKey && identityNumbers.has(numberKey)) throw new Error(`Duplicate identity number: ${numberKey}`);
  if (numberKey) identityNumbers.add(numberKey);
  const name = text(item.name) || text(manifest.name);
  const assetPath = packagePath(item.file);
  return {
    moduleId,
    // Optional display name. Not part of any signed message.
    ...(name ? { name } : {}),
    moduleFamilyId,
    moduleIdentity,
    moduleIdentityNumber,
    contentType,
    version: moduleVersion,
    ...(minAppVersion ? { minAppVersion } : {}),
    packageUrl: `https://raw.githubusercontent.com${assetPath}`,
    packagePath: assetPath,
    sha256: sha256(absolute),
    changelog: item.changelog ?? [],
    ...(item.presentation ? { presentation: item.presentation } : {}),
    compatibility: item.compatibility,
  };
});

// What the index says, apart from signatures and timestamps.
function content(index) {
  return JSON.stringify({
    schemaVersion: index.schemaVersion,
    repositoryId: index.repositoryId,
    name: index.name,
    enabled: index.enabled,
    publicKeyJwk: index.publicKeyJwk,
    modules: index.modules.map(({ signature, publishedAtMs, ...rest }) => rest),
  });
}

const draft = {
  schemaVersion: catalogue.schemaVersion,
  repositoryId: catalogue.repositoryId,
  name: catalogue.name,
  enabled: catalogue.enabled !== false,
  publicKeyJwk,
  modules: entries,
};
if (!process.env.PUBLISHED_AT_MS && existingIndex && content(existingIndex) === content(draft)) {
  console.log(`repository.json already lists exactly this catalogue (${entries.length} modules); left unchanged`);
  process.exit(0);
}

if (existingIndex) {
  if (existingIndex.repositoryId !== catalogue.repositoryId) {
    throw new Error(`repositoryId changed: ${existingIndex.repositoryId} -> ${catalogue.repositoryId}`);
  }
  const previousById = new Map(existingIndex.modules.map((module) => [module.moduleId, module]));
  for (const module of entries) {
    const previous = previousById.get(module.moduleId);
    if (!previous) continue;
    const order = compareVersions(module.version, previous.version);
    if (order < 0) {
      throw new Error(`Module version downgrade rejected for ${module.moduleId}: ${previous.version} -> ${module.version}`);
    }
    if (order === 0 && module.version === previous.version && module.sha256 !== previous.sha256) {
      throw new Error(`${module.moduleId} ${module.version} changed contents without a new version`);
    }
  }
}

// Clients refuse an index older than one they have seen, so time only moves forward.
const previousMs = Number(existingIndex?.publishedAtMs ?? 0);
const publishedAtMs = process.env.PUBLISHED_AT_MS
  ? Number(process.env.PUBLISHED_AT_MS)
  : Math.max(Date.now(), previousMs + 1);
if (!Number.isSafeInteger(publishedAtMs) || publishedAtMs < previousMs) {
  throw new Error(`publishedAtMs must be an integer no older than the current index (${previousMs})`);
}

const modules = entries.map((entry) => {
  const message = [entry.moduleId, entry.version, entry.moduleFamilyId ?? '', entry.moduleIdentity ?? '',
    entry.moduleIdentityNumber?.toString() ?? '', entry.contentType, entry.minAppVersion ?? '',
    String(publishedAtMs), entry.packagePath, entry.sha256].join('\n');
  const { changelog, presentation, compatibility, ...head } = entry;
  return {
    ...head,
    signature: sign(message),
    publishedAtMs,
    changelog,
    ...(presentation ? { presentation } : {}),
    compatibility,
  };
});

const index = {
  schemaVersion: draft.schemaVersion,
  repositoryId: draft.repositoryId,
  name: draft.name,
  enabled: draft.enabled,
  publishedAtMs,
  publicKeyJwk,
  modules,
};
// The empty line is where the shared format puts the bundle signature; there is no bundle.
const indexMessage = [String(index.schemaVersion), index.repositoryId, index.name,
  String(index.enabled), String(index.publishedAtMs), '',
  ...index.modules.map((module) => module.signature)].join('\n');
index.signature = sign(indexMessage);
fs.writeFileSync(existingIndexPath, `${JSON.stringify(index, null, 2)}\n`);
fs.writeFileSync(path.join(root, 'SHA256SUMS'),
  modules.map((module, i) => `${module.sha256}  ${catalogue.modules[i].file}`).join('\n') + '\n');
console.log(`Validated and signed ${modules.length} modules (publishedAtMs ${publishedAtMs})`);
