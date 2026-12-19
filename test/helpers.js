// Shared test helpers: spin up a tiny mock Hub on 127.0.0.1.

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function tmpDir(prefix = 'hf-cli-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function withEnv(vars, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });
}

/**
 * Start a mock server.
 * routes: { 'GET /path': (req, res, body, ctx) => void }
 * Any unmatched path 404s with a hub-style error body.
 */
export async function startMock(routes = {}) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    const entry = { method: req.method, path: u.pathname, search: u.search, headers: req.headers, body };
    requests.push(entry);

    const key = `${req.method} ${u.pathname}`;
    let handler = routes[key];
    if (!handler) {
      // try a prefix match with ':'
      for (const [rk, rv] of Object.entries(routes)) {
        const [m, p] = rk.split(' ');
        if (m !== req.method) continue;
        const parts = p.split('/');
        const want = u.pathname.split('/');
        if (parts.length !== want.length) continue;
        if (parts.every((s, i) => s.startsWith(':') || s === want[i])) { handler = rv; break; }
      }
    }
    if (!handler) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
      return;
    }
    try {
      const out = await handler(req, res, body, { entry, requests });
      if (out === undefined && !res.writableEnded) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{}');
      } else if (typeof out !== 'undefined' && !res.writableEnded) {
        if (typeof out === 'string') { res.writeHead(200); res.end(out); }
        else { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(out)); }
      }
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: String(err?.message || err) }));
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((r) => server.close(r)),
  };
}

export function json(res, obj, status = 200, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify(obj));
}
