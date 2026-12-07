// After a push, checks anonymously that every packageUrl in repository.json serves exactly the
// signed bytes, the way an AniGo device will fetch it. Run by CI before the signed index is
// committed, so an index never points at a file the public cannot download.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const index = JSON.parse(fs.readFileSync(path.join(root, 'repository.json'), 'utf8'));
const catalogue = JSON.parse(fs.readFileSync(path.join(root, 'catalogue.json'), 'utf8'));
const LIMIT = 15 * 1024 * 1024;

async function download(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(30000), redirect: 'follow', cache: 'no-store' });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`HTTP ${response.status}`);
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.length;
    if (length > LIMIT) throw new Error('larger than 15 MB');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

for (const [i, module] of index.modules.entries()) {
  const local = fs.readFileSync(path.join(root, catalogue.modules[i].file));
  if (crypto.createHash('sha256').update(local).digest('hex') !== module.sha256) {
    throw new Error(`${catalogue.modules[i].file} differs from the signed index`);
  }
  let lastError;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      const bytes = await download(module.packageUrl);
      const digest = crypto.createHash('sha256').update(bytes).digest('hex');
      if (digest !== module.sha256) throw new Error('checksum mismatch');
      lastError = null;
      break;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 3000 * (attempt + 1)));
    }
  }
  // Hosts only in logs, never full URLs.
  if (lastError) throw new Error(`${module.moduleId} ${module.version}: public download failed (${lastError.message})`);
  console.log(`Public package verified: ${module.moduleId} ${module.version} (${new URL(module.packageUrl).host})`);
}
