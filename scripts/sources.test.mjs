// main tracks what is published: the Flux source in sources/flux must be exactly the script
// inside the Flux package catalogue.json lists. Change the source and package it in one push
// (see README), or keep work in progress on a branch.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const root = path.resolve(import.meta.dirname, '..');
const catalogue = JSON.parse(fs.readFileSync(path.join(root, 'catalogue.json'), 'utf8'));

test('sources/flux/SynthetiqFlux.js is the index.js of the listed Flux package', () => {
  const entry = catalogue.modules.find((m) => m.moduleId === 'synthetiq-anime-direct');
  assert.ok(entry, 'catalogue lists Flux');
  const packaged = execFileSync('unzip', ['-p', path.join(root, entry.file), 'index.js'], { maxBuffer: 16 * 1024 * 1024 });
  const source = fs.readFileSync(path.join(root, 'sources', 'flux', 'SynthetiqFlux.js'));
  assert.ok(packaged.equals(source), `${entry.file} was not built from sources/flux/SynthetiqFlux.js`);
});

test('every listed package is tracked under modules/ and nothing else is listed twice', () => {
  const files = catalogue.modules.map((m) => m.file);
  assert.equal(new Set(files).size, files.length);
  for (const file of files) assert.ok(fs.existsSync(path.join(root, file)), file);
});
