'use strict';
// Offline check for Flux 1.0.3-beta.14 (no network). The Vidhawk /api/play response lists caption tracks.
// published beta.13 cached verifyCaption by language + label cut at the first "-" or "(", so "English - Signs & Songs"
// and "English" collided on en|english and only the first listed track was returned.
// Asserts:
//   - published beta.13 (bug): signs-first listing returns one track; the full English track is lost;
//   - beta.14: both tracks are returned, distinct URLs, full source labels intact, in either order;
//   - beta.14: the plain English track is the default, the signs track is not;
//   - beta.14: two tracks with the same label but different URLs are both kept; the same URL listed twice once;
//   - beta.14: a rejected (non-VTT) track does not hide the next one; a single plain English track is unchanged;
//   - dub and rescue-route results are identical to published beta.13.
// Usage: node sources/flux/tests/mock-test-beta14.js (frozen beta.13 and beta.14 copies in tests/fixtures/)
const path = require('path');
const assert = require('assert');
const { runModule } = require('../bridge');

const PUB13 = path.join(__dirname, 'fixtures', 'SynthetiqFlux-1.0.3-beta.13.js');
const BETA14 = path.join(__dirname, 'fixtures', 'SynthetiqFlux-1.0.3-beta.14.js');
const REF = 'sadirect:a999:e3';
const BASE = 'https://og.bakayaro.live/';
const TOKEN = ('Zm9vYmFyLWNhcHRpb24tdG9rZW4_' + 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_').repeat(4).slice(0, 220);
const CAPS = {
  signsFirst: [
    { src: 'https://cdn.media.test/signs.vtt', label: 'English - Signs & Songs', lang: 'en' },
    { src: 'https://cdn.media.test/full.vtt', label: 'English', lang: 'en' },
  ],
  fullFirst: [
    { src: 'https://cdn.media.test/full.vtt', label: 'English', lang: 'en' },
    { src: 'https://cdn.media.test/signs.vtt', label: 'English - Signs & Songs', lang: 'en' },
  ],
  sameLabel: [
    { src: 'https://cdn.media.test/a.vtt', label: 'English', lang: 'en' },
    { src: 'https://cdn.media.test/b.vtt', label: 'English', lang: 'en' },
    { src: 'https://cdn.media.test/a.vtt', label: 'English', lang: 'en' },
  ],
  parens: [
    { src: 'https://cdn.media.test/cc.vtt', label: 'English (CC)', lang: 'en' },
    { src: 'https://cdn.media.test/full.vtt', label: 'English', lang: 'en' },
    { src: 'https://cdn.media.test/es.vtt', label: 'Spanish - Latin America', lang: 'es' },
  ],
  badFirst: [
    { src: 'https://cdn.media.test/bad.vtt', label: 'English - Signs', lang: 'en' },
    { src: 'https://cdn.media.test/full.vtt', label: 'English', lang: 'en' },
  ],
  single: [{ src: 'https://cdn.media.test/full.vtt', label: 'English', lang: 'en' }],
};
const LAT = { anilist: 220, browse: 90, servers: 50, sources: 45, kmaster: 600, kvariant: 200, kseg: 80, play: 150, vmedia: 100 };
const MASTER = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1920x1080\nhi/index.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=1280x720\nmid/index.m3u8\n';
const KMASTER = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1920x1080\nhttps://og.bakayaro.live/v/index.m3u8\n';
const VARIANT = '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\nseg0.ts\n#EXTINF:4.0,\nseg1.ts\n';
const SEG = 'G' + '@'.repeat(400);
const VTT = 'WEBVTT\n\n1\n00:00:01.000 --> 00:00:02.000\na\n\n2\n00:00:03.000 --> 00:00:04.000\nb\n\n3\n00:00:05.000 --> 00:00:06.000\nc\n';

function mock(sc) {
  return (t0) => {
    const trace = []; let calls = 0; let closed = false;
    const reply = (ms, v) => new Promise((r) => setTimeout(() => r(closed ? { status: 0 } : v), ms));
    const ok = (body, extra) => Object.assign({ status: 200, ok: true, body, bodyBytes: body.length, bodyDropped: false, headers: {} }, extra || {});
    async function fetchv2(url) {
      if (closed || calls >= 40) return { status: 0 };
      calls += 1;
      const u = new URL(url); const p = u.pathname;
      let r;
      if (u.hostname === 'graphql.anilist.co') r = await reply(LAT.anilist, ok(JSON.stringify({ data: { Media: { title: { english: 'Show', romaji: 'Show' } } } })));
      else if (u.hostname === 'anikage.cc' && p.endsWith('/browse')) r = await reply(LAT.browse, ok(JSON.stringify({ data: [{ anilistId: 999, slug: 'slugA' }] })));
      else if (u.hostname === 'anikage.cc' && p.endsWith('/servers')) r = await reply(LAT.servers, ok(JSON.stringify({ slug: 'slugA', number: 3, servers: [{ id: 'koto', providerId: 'koto', subTypes: ['sub', 'dub'] }] })));
      else if (u.hostname === 'anikage.cc' && p.endsWith('/sources')) {
        const lang = u.searchParams.get('lang');
        const subs = lang === 'sub' ? [
          { file: TOKEN, label: 'English', kind: 'captions' },
          { file: THUMB, kind: 'thumbnails' },
          { file: SHORT, label: 'Spanish', kind: 'captions' },
        ] : [];
        r = await reply(LAT.sources, ok(JSON.stringify({ slug: 'slugA', number: 3, subType: lang, sources: [{ url: 'tok' + lang, isM3U8: true, type: lang }],
          subtitles: subs, intro: { start: 10, end: 90 }, outro: { start: 1300, end: 1390 } })));
      } else if (u.hostname === 'og.bakayaro.live') {
        if (/^\/tok/.test(p)) r = await reply(LAT.kmaster, ok(KMASTER));
        else if (p.endsWith('.m3u8')) r = await reply(LAT.kvariant, ok(VARIANT));
        else if (p === '/' + TOKEN) r = await reply(50, ok(VTT));
        else r = await reply(LAT.kseg, ok(SEG, { status: 206 }));
      } else if (u.hostname === 'vidhawk.buzz' && p === '/api/stream/resolve') {
        r = sc.vh === 'stall' ? await reply(6000, { status: 0 }) : await reply(sc.vh, ok(JSON.stringify({ ticket: 'T' + u.searchParams.get('server'), serverLabel: u.searchParams.get('server') })));
      } else if (u.hostname === 'vidhawk.buzz' && p === '/api/play') {
        r = await reply(LAT.play, ok(JSON.stringify({ tracks: [{ id: 'sub', src: 'https://cdn.media.test/s/master.m3u8' }, { id: 'dub', src: 'https://cdn.media.test/d/master.m3u8' }],
          captions: { sub: CAPS[sc.caps || 'single'] }, intro: { start: 12, end: 92 }, outro: { start: 1290, end: 1380 } })));
      } else if (u.hostname === 'cdn.media.test') {
        if (p.endsWith('master.m3u8')) r = await reply(LAT.vmedia, ok(MASTER));
        else if (p.endsWith('.m3u8')) r = await reply(LAT.vmedia, ok(VARIANT));
        else if (p.endsWith('/bad.vtt')) r = await reply(50, ok('<html>nope</html>'));
        else if (p.endsWith('.vtt')) r = await reply(50, ok(VTT));
        else r = await reply(LAT.vmedia, ok(SEG, { status: 206 }));
      } else r = { status: 0 };
      trace.push({ host: u.hostname, status: r.status });
      return r;
    }
    return { fetchv2, trace, reachable: () => true, close() { closed = true; }, get calls() { return calls; } };
  };
}

const rescueRow = (res) => ((res.result && res.result.servers) || []).find((s) => /^AniKage/.test(s.name || '') && s.lang === 'sub');

let failures = 0;
async function check(name, fn) {
  try { await fn(); console.log('PASS ' + name); } catch (e) { failures += 1; console.log('FAIL ' + name + '\n     ' + e.message); }
}
const same = (x, y) => assert.strictEqual(JSON.stringify(x), JSON.stringify(y));
const urls = (caps) => caps.map((c) => c.url.replace('https://cdn.media.test/', ''));
const labels = (caps) => caps.map((c) => c.label);
const pickSubs = (r) => (r.result.servers || []).find((s) => s.name === r.summary.source).subtitles;

(async () => {
  const run = (file, caps, audio) => runModule(file, REF, audio || 'sub', { mockBridge: mock({ vh: 150, caps }) });

  const b12 = await run(PUB13, 'signsFirst');
  await check('published beta.13 (the bug): signs-first listing returns one track, full English lost', () => {
    same(urls(pickSubs(b12)), ['signs.vtt']);
  });

  const a = await run(BETA14, 'signsFirst');
  await check('signs first: both tracks returned, distinct, full labels intact', () => {
    const caps = pickSubs(a);
    same(urls(caps), ['signs.vtt', 'full.vtt']);
    same(labels(caps), ['English - Signs & Songs', 'English']);
    same(caps.map((c) => c.sourceLabel), ['English - Signs & Songs', 'English']);
    assert.ok(caps.every((c) => c.language === 'en' && c.kind === 'subtitle'));
    assert.strictEqual(a.result.subtitles.length, 2, 'top-level subtitles carries both');
  });
  await check('signs first: only the plain English track is default', () => {
    same(pickSubs(a).map((c) => c.default), [false, true]);
  });

  const f = await run(BETA14, 'fullFirst');
  await check('full first: both tracks returned, in source order', () => {
    same(urls(pickSubs(f)), ['full.vtt', 'signs.vtt']);
    same(labels(pickSubs(f)), ['English', 'English - Signs & Songs']);
  });

  const sl = await run(BETA14, 'sameLabel');
  await check('same label, different URLs both kept; the same URL listed twice once', () => {
    same(urls(pickSubs(sl)), ['a.vtt', 'b.vtt']);
  });

  const pa = await run(BETA14, 'parens');
  await check('"(" and "-" qualifiers: all three tracks, full labels', () => {
    same(labels(pickSubs(pa)), ['English (CC)', 'English', 'Spanish - Latin America']);
    same(pickSubs(pa).map((c) => c.language), ['en', 'en', 'es']);
  });

  const bf = await run(BETA14, 'badFirst');
  await check('a rejected (non-VTT) track does not hide the next one', () => {
    same(urls(pickSubs(bf)), ['full.vtt']);
    same(labels(pickSubs(bf)), ['English']);
  });

  const s12 = await run(PUB13, 'single');
  const s13 = await run(BETA14, 'single');
  await check('single plain English track: result identical to published beta.13', () => {
    assert.strictEqual(JSON.stringify(s13.result), JSON.stringify(s12.result));
  });

  for (const vh of ['stall', 150, 1800]) {
    const x = await runModule(PUB13, REF, 'dub', { mockBridge: mock({ vh, caps: 'single' }) });
    const y = await runModule(BETA14, REF, 'dub', { mockBridge: mock({ vh, caps: 'single' }) });
    await check(`dub (direct ${vh}): result identical to published beta.13 [${y.summary.source}]`, () => {
      assert.ok(x.result, 'published beta.13 returned a result');
      assert.strictEqual(JSON.stringify(y.result), JSON.stringify(x.result));
    });
  }

  // Everything else behaves as published beta.13: Sub with captions off the cache path (no captions),
  // every direct-route state, Sub and Dub, byte-identical results.
  for (const vh of ['stall', 150, 1800]) {
    const x = await runModule(PUB13, REF, 'sub', { mockBridge: mock({ vh, caps: 'single' }) });
    const y = await runModule(BETA14, REF, 'sub', { mockBridge: mock({ vh, caps: 'single' }) });
    await check(`sub (direct ${vh}): result identical to published beta.13 [${y.summary.source}]`, () => {
      assert.ok(x.result, 'published beta.13 returned a result');
      assert.strictEqual(JSON.stringify(y.result), JSON.stringify(x.result));
    });
  }
  await check('source differs from published beta.13 only inside the caption block', () => {
    const fs = require('fs');
    const a = fs.readFileSync(PUB13, 'utf8').split('\n');
    const b = fs.readFileSync(BETA14, 'utf8').split('\n');
    const start = a.findIndex((l) => l.includes('var captionIndex = {};'));
    const end = a.findIndex((l) => l.includes('async function collectCaptions'));
    const tailA = a.slice(end - 1); const tailB = b.slice(b.findIndex((l) => l.includes('async function collectCaptions')) - 1);
    assert.ok(start > 0 && end > start);
    assert.strictEqual(a.slice(0, start).join('\n'), b.slice(0, start).join('\n'), 'identical before the caption block');
    assert.strictEqual(tailA.join('\n'), tailB.join('\n'), 'identical after the caption block');
  });

  console.log(failures ? `\n${failures} FAILED` : '\nall passed');
  process.exit(failures ? 1 : 0);
})();
