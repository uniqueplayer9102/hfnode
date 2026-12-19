// Integration tests against a local mock Hub server.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

import { HubClient } from '../src/hub.js';
import { downloadFiles } from '../src/download.js';
import { uploadFiles, preuploadModes, lfsBatchUpload } from '../src/upload.js';
import { fetchToCache, repoCacheDir, blobPath, snapshotDir, readRef } from '../src/cache.js';
import { startMock, tmpDir, withEnv, json } from './helpers.js';

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

const CONFIG = Buffer.from('{"hello":"world"}\n');
const WEIGHTS = Buffer.alloc(5000, 7); // big enough to be an LFS-ish object

test('HubClient: whoami, list, tree pagination, resolve url', async () => {
  let treeCalls = 0;
  const mock = await startMock({
    'GET /api/whoami-v2': (req, res) => json(res, {
      name: 'uni', fullname: 'Uni', email: 'u@example.com', type: 'user',
      orgs: [{ name: 'acme' }], canPay: true,
    }),
    'GET /api/models': (req, res) => json(res, [
      { id: 'a/b', downloads: 12345, likes: 7, lastModified: '2026-01-02T00:00:00Z' },
    ]),
    'GET /api/models/org/repo/tree/main': (req, res) => {
      treeCalls++;
      if (treeCalls === 1) {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          Link: `<http://127.0.0.1:1/api/models/org/repo/tree/main?cursor=PAGE2>; rel="next"`,
        });
        res.end(JSON.stringify([{ type: 'file', path: 'config.json', size: 12 }]));
      } else {
        json(res, [{ type: 'file', path: 'sub/weights.bin', size: 5000 }]);
      }
    },
  });
  try {
    const c = new HubClient({ endpoint: mock.url, token: 'tok' });
    const who = await c.whoami();
    assert.equal(who.name, 'uni');
    assert.deepEqual(who.orgs.map((o) => o.name), ['acme']);

    const models = await c.listRepos({ type: 'model', limit: 1 });
    assert.equal(models[0].id, 'a/b');
    assert.equal(mock.requests.at(-1).headers.authorization, 'Bearer tok');

    const entries = await c.listTree({ repoId: 'org/repo', revision: 'main' });
    assert.deepEqual(entries.map((e) => e.path), ['config.json', 'sub/weights.bin']);
    assert.equal(treeCalls, 2);

    assert.equal(
      c.resolveUrl({ repoId: 'org/repo', revision: 'main', path: 'sub/a b.bin' }),
      `${mock.url}/org/repo/resolve/main/sub/a%20b.bin`,
    );
    assert.equal(
      c.resolveUrl({ repoId: 'org/ds', type: 'dataset', path: 'x.json' }),
      `${mock.url}/datasets/org/ds/resolve/main/x.json`,
    );
  } finally {
    await mock.close();
  }
});

test('download: local-dir fetch, cache, and resume from a partial file', async () => {
  const dir = tmpDir();
  const home = tmpDir();
  const files = { 'config.json': CONFIG, 'sub/weights.bin': WEIGHTS };
  const mock = await startMock({
    'GET /org/repo/resolve/main/config.json': (req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': CONFIG.length });
      res.end(CONFIG);
    },
    'GET /org/repo/resolve/main/sub/weights.bin': (req, res) => {
      const range = req.headers.range;
      if (range) {
        const start = Number(/bytes=(\d+)-/.exec(range)[1]);
        res.writeHead(206, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': WEIGHTS.length - start,
          'Content-Range': `bytes ${start}-${WEIGHTS.length - 1}/${WEIGHTS.length}`,
        });
        res.end(WEIGHTS.subarray(start));
      } else {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': WEIGHTS.length });
        res.end(WEIGHTS);
      }
    },
  });
  try {
    await withEnv({ HF_HUB_CACHE: home }, async () => {
      const c = new HubClient({ endpoint: mock.url, token: 'tok' });
      const entries = [
        { type: 'file', path: 'config.json', size: CONFIG.length, oid: sha256(CONFIG) },
        { type: 'file', path: 'sub/weights.bin', size: WEIGHTS.length, lfs: { oid: sha256(WEIGHTS), size: WEIGHTS.length } },
      ];
      // Seed a partial download to force a Range request.
      const partial = path.join(dir, 'sub', 'weights.bin.incomplete');
      await fsp.mkdir(path.dirname(partial), { recursive: true });
      await fsp.writeFile(partial, WEIGHTS.subarray(0, 1234));

      const results = await downloadFiles({
        client: c, repoId: 'org/repo', revision: 'main', entries, localDir: dir,
        force: false, jobs: 1,
      });
      assert.equal(results.length, 2);
      assert.ok(fs.existsSync(path.join(dir, 'config.json')));
      assert.deepEqual(fs.readFileSync(path.join(dir, 'sub', 'weights.bin')), WEIGHTS);
      assert.ok(mock.requests.some((r) => r.headers.range === 'bytes=1234-'), 'should resume with Range');

      // Second pass: everything already present -> no new download requests.
      const before = mock.requests.length;
      const again = await downloadFiles({
        client: c, repoId: 'org/repo', revision: 'main', entries, localDir: dir, jobs: 2,
      });
      assert.ok(again.every((r) => r.skipped));
      assert.equal(mock.requests.length, before, 'no refetch when sizes match');
    });
  } finally {
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('download: cache layout, blob hash verify, snapshot symlink, ref', async () => {
  const home = tmpDir();
  const commit = 'a'.repeat(40);
  let serveBody = CONFIG;
  const handler = (req, res) => {
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Content-Length': serveBody.length,
      'x-repo-commit': commit,
      etag: `"${sha256(serveBody)}"`,
    });
    res.end(serveBody);
  };
  const mock = await startMock({
    'GET /api/models/org/repo/revision/main': (req, res) => json(res, { sha: commit }),
    [`HEAD /org/repo/resolve/${commit}/config.json`]: handler,
    [`GET /org/repo/resolve/${commit}/config.json`]: handler,
  });
  try {
    await withEnv({ HF_HUB_CACHE: home }, async () => {
      const c = new HubClient({ endpoint: mock.url, token: 'tok' });
      const entries = [{ type: 'file', path: 'config.json', size: CONFIG.length, lfs: { oid: sha256(CONFIG), size: CONFIG.length } }];
      const results = await downloadFiles({ client: c, repoId: 'org/repo', revision: 'main', entries, jobs: 1 });
      assert.equal(results.length, 1);

      const blob = blobPath('org/repo', sha256(CONFIG));
      assert.ok(fs.existsSync(blob), 'blob stored by sha');
      assert.deepEqual(fs.readFileSync(blob), CONFIG);

      const snap = snapshotDir('org/repo', commit);
      const link = path.join(snap, 'config.json');
      assert.ok(fs.existsSync(link), 'snapshot entry exists');
      assert.equal(fs.realpathSync(link), fs.realpathSync(blob));
      assert.equal(await readRef('org/repo', 'main'), commit);

      // Same length, different bytes -> hash mismatch must throw, even with force.
      serveBody = Buffer.from(CONFIG.toString().replace('hello', 'HELLO'));
      await assert.rejects(
        () => downloadFiles({ client: c, repoId: 'org/repo', revision: 'main', entries, jobs: 1, force: true }),
        /corrupt|sha256/i,
      );
      assert.ok(!fs.existsSync(blob), 'corrupt blob removed');
    });
  } finally {
    await mock.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('upload: preupload modes, lfs batch, single PUT, ndjson commit', async () => {
  const dir = tmpDir();
  const local = path.join(dir, 'model.bin');
  fs.writeFileSync(local, WEIGHTS);
  const smallPath = path.join(dir, 'README.md');
  fs.writeFileSync(smallPath, '# hi\n');
  const oid = sha256(WEIGHTS);
  let putBody = null;
  let commitBody = null;
  const mock = await startMock({
    'POST /api/models/org/repo/preupload/main': (req, res, body) => {
      const payload = JSON.parse(body.toString());
      json(res, {
        files: payload.files.map((f) => ({
          path: f.path,
          uploadMode: f.path.endsWith('.bin') ? 'lfs' : 'regular',
          shouldIgnore: false,
          oid: null,
        })),
      });
    },
    'POST /org/repo.git/info/lfs/objects/batch': (req, res, body) => {
      const payload = JSON.parse(body.toString());
      assert.equal(payload.operation, 'upload');
      assert.equal(payload.hash_algo, 'sha256');
      assert.equal(payload.objects[0].oid, oid);
      assert.equal(req.headers.authorization, 'Bearer tok');
      json(res, {
        transfer: 'basic',
        objects: [{
          oid,
          size: WEIGHTS.length,
          actions: {
            upload: { href: `${mock.url}/lfs-put/1` },
            verify: { href: `${mock.url}/lfs-verify` },
          },
        }],
      });
    },
    'PUT /lfs-put/1': (req, res, body) => {
      putBody = body;
      res.writeHead(200, { etag: '"abc"' });
      res.end();
    },
    'POST /lfs-verify': (req, res, body) => {
      json(res, { ok: true });
    },
    'POST /api/models/org/repo/commit/main': (req, res, body) => {
      commitBody = body.toString();
      json(res, { commitUrl: `${mock.url}/org/repo/commit/deadbeef`, commitOid: 'deadbeef' });
    },
  });
  try {
    const c = new HubClient({ endpoint: mock.url, token: 'tok' });
    const res = await uploadFiles({
      client: c,
      repoId: 'org/repo',
      revision: 'main',
      files: [
        { local, path: 'model.bin' },
        { local: smallPath, path: 'README.md' },
      ],
      commitMessage: 'add stuff',
      commitDescription: 'from tests',
    });
    assert.equal(res.skipped, false);
    assert.equal(res.ops, 2);

    // LFS body uploaded verbatim.
    assert.deepEqual(putBody, WEIGHTS);

    // Commit is ndjson: one header + two file ops.
    const lines = commitBody.trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(lines.length, 3);
    assert.equal(lines[0].key, 'header');
    assert.equal(lines[0].value.summary, 'add stuff');
    assert.equal(lines[0].value.description, 'from tests');
    assert.equal(lines[1].key, 'lfsFile');
    assert.equal(lines[1].value.path, 'model.bin');
    assert.equal(lines[1].value.oid, oid);
    assert.equal(lines[1].value.size, WEIGHTS.length);
    assert.equal(lines[2].key, 'file');
    assert.equal(lines[2].value.encoding, 'base64');
    assert.equal(Buffer.from(lines[2].value.content, 'base64').toString(), '# hi\n');
  } finally {
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('upload: multipart LFS parts + completion payload', async () => {
  const dir = tmpDir();
  const file = path.join(dir, 'big.bin');
  const data = crypto.randomBytes(2500);
  fs.writeFileSync(file, data);
  const oid = sha256(data);
  const chunkSize = 1000;
  const parts = [];
  let completion = null;
  const mock = await startMock({
    'POST /api/models/org/repo/preupload/main': (req, res, body) => {
      const payload = JSON.parse(body.toString());
      json(res, { files: payload.files.map((f) => ({ path: f.path, uploadMode: 'lfs', shouldIgnore: false })) });
    },
    'POST /org/repo.git/info/lfs/objects/batch': (req, res) => {
      const header = { chunk_size: String(chunkSize) };
      for (let i = 0; i < 3; i++) header[String(i + 1)] = `${mock.url}/part/${i + 1}`;
      json(res, {
        transfer: 'multipart',
        objects: [{ oid, size: data.length, actions: { upload: { href: `${mock.url}/complete`, header } } }],
      });
    },
    'PUT /part/1': (req, res, body) => { parts[0] = body; res.writeHead(200, { etag: '"e1"' }); res.end(); },
    'PUT /part/2': (req, res, body) => { parts[1] = body; res.writeHead(200, { etag: '"e2"' }); res.end(); },
    'PUT /part/3': (req, res, body) => { parts[2] = body; res.writeHead(200, { etag: '"e3"' }); res.end(); },
    'POST /complete': (req, res, body) => { completion = JSON.parse(body.toString()); json(res, { ok: true }); },
    'POST /api/models/org/repo/commit/main': (req, res) => json(res, { commitOid: 'x' }),
  });
  try {
    const c = new HubClient({ endpoint: mock.url, token: 'tok' });
    await uploadFiles({
      client: c, repoId: 'org/repo', revision: 'main',
      files: [{ local: file, path: 'big.bin' }],
      commitMessage: 'big',
    });
    assert.equal(parts.length, 3);
    assert.deepEqual(parts[0], data.subarray(0, 1000));
    assert.deepEqual(parts[1], data.subarray(1000, 2000));
    assert.deepEqual(parts[2], data.subarray(2000));
    assert.equal(completion.oid, oid);
    assert.deepEqual(completion.parts, [
      { partNumber: 1, etag: '"e1"' },
      { partNumber: 2, etag: '"e2"' },
      { partNumber: 3, etag: '"e3"' },
    ]);
  } finally {
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('upload: already-present LFS object skips the PUT', async () => {
  const dir = tmpDir();
  const file = path.join(dir, 'a.bin');
  const data = Buffer.alloc(100, 3);
  fs.writeFileSync(file, data);
  let putCalls = 0;
  const mock = await startMock({
    'POST /api/models/org/repo/preupload/main': (req, res, body) => {
      const payload = JSON.parse(body.toString());
      json(res, { files: payload.files.map((f) => ({ path: f.path, uploadMode: 'lfs', shouldIgnore: false })) });
    },
    'POST /org/repo.git/info/lfs/objects/batch': (req, res) => {
      // No `actions` -> object already stored server-side.
      json(res, { transfer: 'basic', objects: [{ oid: sha256(data), size: data.length }] });
    },
    'PUT /never': (req, res) => { putCalls++; res.writeHead(200); res.end(); },
    'POST /api/models/org/repo/commit/main': (req, res) => json(res, { commitOid: 'y' }),
  });
  try {
    const c = new HubClient({ endpoint: mock.url, token: 'tok' });
    const r = await uploadFiles({
      client: c, repoId: 'org/repo', revision: 'main',
      files: [{ local: file, path: 'a.bin' }], commitMessage: 'noop',
    });
    assert.equal(r.ops, 1);
    assert.equal(putCalls, 0);
  } finally {
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('upload: ignored files are skipped, empty files go as regular', async () => {
  const dir = tmpDir();
  const ignored = path.join(dir, 'ignored.log');
  const empty = path.join(dir, 'empty.txt');
  fs.writeFileSync(ignored, 'x');
  fs.writeFileSync(empty, '');
  let commitOps = null;
  const mock = await startMock({
    'POST /api/models/org/repo/preupload/main': (req, res, body) => {
      const payload = JSON.parse(body.toString());
      json(res, {
        files: payload.files.map((f) => ({
          path: f.path,
          uploadMode: 'lfs', // server said lfs, but empty files must be regular
          shouldIgnore: f.path.endsWith('.log'),
        })),
      });
    },
    'POST /api/models/org/repo/commit/main': (req, res, body) => {
      commitOps = body.toString().trim().split('\n').map((l) => JSON.parse(l));
      json(res, { commitOid: 'z' });
    },
  });
  try {
    const c = new HubClient({ endpoint: mock.url, token: 'tok' });
    const r = await uploadFiles({
      client: c, repoId: 'org/repo', revision: 'main',
      files: [
        { local: ignored, path: 'ignored.log' },
        { local: empty, path: 'empty.txt' },
      ],
      commitMessage: 'skip test',
    });
    assert.equal(r.ops, 1, 'ignored file dropped');
    assert.equal(commitOps.length, 2, 'header + one file');
    assert.equal(commitOps[1].key, 'file', 'empty file must commit as regular');
    assert.equal(commitOps[1].value.path, 'empty.txt');
    assert.equal(commitOps[1].value.content, '');
  } finally {
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('http: retries 429 then succeeds, surfaces 404 message', async () => {
  let calls = 0;
  const mock = await startMock({
    'GET /api/models': (req, res) => {
      calls++;
      if (calls < 3) {
        res.writeHead(429, { 'Content-Type': 'application/json', 'retry-after': '0' });
        res.end(JSON.stringify({ error: 'slow down' }));
      } else {
        json(res, [{ id: 'ok/repo' }]);
      }
    },
    'GET /api/models/missing/revision/main': (req, res) => {
      json(res, { error: 'Repo not found' }, 404);
    },
  });
  try {
    const c = new HubClient({ endpoint: mock.url, token: 'tok' });
    const rows = await c.listRepos({ type: 'model' });
    assert.equal(rows[0].id, 'ok/repo');
    assert.equal(calls, 3);
    await assert.rejects(
      () => c.repoInfo({ repoId: 'missing' }),
      (err) => err.status === 404 && /Repo not found/.test(err.message),
    );
  } finally {
    await mock.close();
  }
});
