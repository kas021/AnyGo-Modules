'use strict';
// Node replica of the app fetchv2 bridge (ScriptModuleHost.swift attempt(), ScriptHost.java request()).
// Contract: fetchv2(url, headers, method, body, options) -> Promise<{status, ok, body, bodyBytes, bodyDropped, headers}>
// or {status:0} on decline / transport failure. https/443 only, declared hosts + media grants learned
// from /api/play tracks[].src, 40 calls, 6 s idle timeout, no redirects, header allowlist,
// body cap min(4 MiB, max(512 KiB, maxBytesHint)). Trace never records query strings or token paths.
const https = require('https');
const zlib = require('zlib');
const vm = require('vm');
const fs = require('fs');

const LAB_HOSTS = ['vidhawk.buzz', 'anikage.cc', 'anicrowd.xyz', 'graphql.anilist.co', 'api.jikan.moe',
  'megaplay.buzz', 'og.bakayaro.live', 'play.echovideo.ru'];
const API_HOSTS = new Set(['vidhawk.buzz', 'anikage.cc', 'graphql.anilist.co', 'api.jikan.moe', 'anicrowd.xyz', 'megaplay.buzz']);
const HEADER_ALLOW = new Set(['accept', 'range', 'referer', 'origin', 'user-agent', 'content-type']);
const MAX_CALLS = 40;
const TIMEOUT_MS = 6000;

function safePath(u) {
  // Paths on API hosts carry ids/slugs only (queries dropped). Media/CDN paths may carry tokens:
  // keep only the file extension.
  if (API_HOSTS.has(u.hostname)) return u.pathname;
  const ext = (u.pathname.match(/\.([a-z0-9]{2,5})$/i) || [])[1];
  return '/<redacted>' + (ext ? '.' + ext : '');
}

function decode(buf) {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch (_) { return buf.toString('latin1'); }
}

function rawRequest(urlStr, headers, method, body, opts) {
  // Shared by the bridge and the native replica. Resolves {status, body, bytes, dropped, headers, ms, err}.
  const o = opts || {};
  const limit = o.limit || 512 * 1024;
  const timeout = o.timeout || TIMEOUT_MS;
  return new Promise((resolve) => {
    const started = Date.now();
    let done = false;
    const finish = (v) => { if (!done) { done = true; v.ms = Date.now() - started; resolve(v); } };
    let u;
    try { u = new URL(urlStr); } catch (_) { return finish({ status: 0, err: 'invalid' }); }
    const h = Object.assign({}, headers, { 'Accept-Encoding': 'gzip, deflate, br' });
    const req = https.request({ hostname: u.hostname, port: 443, path: u.pathname + u.search, method, headers: h, agent: o.agent });
    req.setTimeout(timeout, () => { req.destroy(new Error('timeout')); });
    req.on('error', (e) => finish({ status: 0, err: e.message === 'timeout' ? 'timeout' : 'transport' }));
    req.on('response', (res) => {
      const enc = String(res.headers['content-encoding'] || '').toLowerCase();
      let stream = res;
      if (enc === 'gzip') stream = res.pipe(zlib.createGunzip());
      else if (enc === 'deflate') stream = res.pipe(zlib.createInflate());
      else if (enc === 'br') stream = res.pipe(zlib.createBrotliDecompress());
      const chunks = []; let size = 0;
      stream.on('data', (c) => {
        if (done) return;
        if (size + c.length > limit) {
          finish({ status: res.statusCode, body: Buffer.alloc(0), bytes: limit, dropped: true, headers: res.headers });
          req.destroy();
          return;
        }
        chunks.push(c); size += c.length;
      });
      stream.on('end', () => finish({ status: res.statusCode, body: Buffer.concat(chunks), bytes: size, dropped: false, headers: res.headers }));
      stream.on('error', () => finish({ status: 0, err: 'decode' }));
    });
    if (body != null) req.write(body);
    req.end();
  });
}

function makeBridge(hosts, opts) {
  const o = opts || {};
  const t0 = o.t0 || Date.now();
  const trace = [];
  const grants = new Set();
  const agent = new https.Agent({ keepAlive: true, maxSockets: 8 }); // one ephemeral session per attempt
  let calls = 0;
  let closed = false;
  const pending = new Set();
  function permitted(u) { return u.protocol === 'https:' && !u.username && !u.password && (u.port === '' || u.port === '443') && hosts.has(u.hostname); }
  function granted(u) { return u.protocol === 'https:' && !u.username && (u.port === '' || u.port === '443') && grants.has(u.hostname); }
  function learn(bodyText) {
    try {
      const j = JSON.parse(bodyText);
      (Array.isArray(j.tracks) ? j.tracks : []).slice(0, 32).forEach((t) => {
        try { const x = new URL(t.src); if (x.protocol === 'https:' && grants.size < 32) grants.add(x.hostname); } catch (_) {}
      });
    } catch (_) {}
  }
  async function fetchv2(url, headers, method, body, options) {
    method = String(method || 'GET').toUpperCase();
    let u; try { u = new URL(String(url)); } catch (_) { return { status: 0 }; }
    const hasBody = body !== null && body !== undefined;
    const admit = (permitted(u) && ['GET', 'HEAD', 'POST'].includes(method)) || (granted(u) && ['GET', 'HEAD'].includes(method) && !hasBody);
    if (closed || calls >= MAX_CALLS || !admit) {
      trace.push({ at: Date.now() - t0, host: u.hostname, path: safePath(u), method, status: 'declined', bytes: 0, ms: 0 });
      return { status: 0 };
    }
    calls += 1;
    const hs = {};
    Object.keys(headers || {}).forEach((k) => { if (HEADER_ALLOW.has(k.toLowerCase()) && headers[k] != null) hs[k] = String(headers[k]); });
    const hint = (options && Number(options.maxBytesHint)) || 0;
    const limit = Math.min(4 * 1024 * 1024, Math.max(512 * 1024, hint));
    const at = Date.now() - t0;
    const pend = { at, host: u.hostname, path: safePath(u), method };
    pending.add(pend);
    const r = await rawRequest(u.toString(), hs, method, hasBody ? String(body) : null, { limit, agent });
    pending.delete(pend);
    if (closed) return { status: 0 };
    const row = { at, host: u.hostname, path: safePath(u), method, status: r.status || (r.err || 0), bytes: r.bytes || 0, ms: r.ms };
    if (r.dropped) row.dropped = true;
    trace.push(row);
    if (closed || !r.status) return { status: 0 };
    const text = r.dropped ? '' : decode(r.body);
    if (permitted(u) && o.grantPath && u.pathname === o.grantPath && r.status === 200 && !r.dropped) learn(text);
    return { status: r.status, ok: r.status >= 200 && r.status < 300, body: text, bodyBytes: r.bytes, bodyDropped: !!r.dropped, headers: r.headers };
  }
  return {
    fetchv2, trace, grants, agent,
    reachable(url) { try { const u = new URL(url); return permitted(u) || granted(u); } catch (_) { return false; } },
    close() {
      closed = true;
      pending.forEach((p) => trace.push(Object.assign({}, p, { status: 'in-flight', bytes: 0, ms: Date.now() - t0 - p.at })));
      agent.destroy();
    },
    get calls() { return calls; },
  };
}

// One attempt the way the apps do it: fresh context, the module source evaluated, then
// extractStreamUrl(ref, mode), 24 s deadline.
async function runModule(file, ref, mode, opts) {
  const o = opts || {};
  const source = fs.readFileSync(file, 'utf8');
  const t0 = Date.now();
  const bridge = o.mockBridge ? o.mockBridge(t0) : makeBridge(new Set(LAB_HOSTS), { t0, grantPath: '/api/play' });
  const logs = [];
  const timers = new Set();
  const ctx = {
    console: { log: (m) => logs.push({ at: Date.now() - t0, m: String(m).slice(0, 200) }) },
    fetchv2: bridge.fetchv2,
    setTimeout: (f, ms) => { const id = setTimeout(() => { timers.delete(id); f(); }, Math.min(25000, Math.max(0, Number(ms) || 0))); timers.add(id); return id; },
    clearTimeout: o.noopClearTimeout ? () => {} : (id) => { clearTimeout(id); timers.delete(id); },
  };
  vm.createContext(ctx);
  vm.runInContext(source, ctx, { filename: file });
  let result = null; let error = null;
  const deadline = new Promise((r) => { const id = setTimeout(() => r('deadline'), 24000); timers.add(id); });
  const out = await Promise.race([ctx.extractStreamUrl(ref, mode).then((v) => ({ v }), (e) => ({ e })), deadline]);
  const ms = Date.now() - t0;
  if (out === 'deadline') error = 'deadline';
  else if (out.e) error = String(out.e && out.e.message || out.e);
  else result = out.v;
  // Host pick: first server row with lang == mode and a reachable url.
  const servers = (result && result.servers) || [];
  const row = servers.find((s) => s && s.lang === mode && s.url && bridge.reachable(s.url)) || null;
  const summary = {
    ok: !!row,
    source: row ? row.name : null,
    mediaHost: row ? new URL(row.url).hostname : null,
    servers: servers.length,
    subtitles: row ? (row.subtitles || []).length : 0,
    enCaption: row ? (row.subtitles || []).some((c) => /^en/.test(String(c.language || c.lang || '').toLowerCase())) : false,
    intro: row && row.intro ? row.intro : null,
    outro: row && row.outro ? row.outro : null,
    qualities: row ? (row.qualities || []).length : 0,
    notice: result && result.notice ? result.notice : (result && result.error ? result.error.message : null),
    keys: result ? Object.keys(result).sort().join(',') : '',
  };
  const requestsAtResolve = bridge.trace.filter((t) => t.at <= ms).length;
  // let stragglers land briefly for the trace (bounded), then tear down like the hosts do
  await new Promise((r) => setTimeout(r, o.settleMs == null ? 0 : o.settleMs));
  bridge.close();
  timers.forEach((id) => clearTimeout(id));
  return { ms, error, summary, result, requests: bridge.calls, requestsAtResolve, trace: bridge.trace.slice(), logs };
}

module.exports = { rawRequest, makeBridge, runModule, safePath, LAB_HOSTS };
