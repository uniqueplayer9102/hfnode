// Uploads: preupload mode detection, LFS batch upload (single + multipart),
// regular-file commits. Mirrors the Hub commit protocol.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';

import { request, requestJson, HubError } from './http.js';
import { repoPrefix } from './hub.js';

const LFS_HEADERS = {
  Accept: 'application/vnd.git-lfs+json',
  'Content-Type': 'application/vnd.git-lfs+json',
};

export function lfsBatchUrl(endpoint, repoId, type = 'model') {
  const p = type === 'model' ? '' : `${type}s/`;
  return `${endpoint}/${p}${repoId}.git/info/lfs/objects/batch`;
}

export async function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const rs = fs.createReadStream(file);
    rs.on('error', reject);
    rs.on('data', (c) => h.update(c));
    rs.on('end', () => resolve(h.digest('hex')));
  });
}

export async function sampleBase64(file, bytes = 512) {
  const fh = await fsp.open(file, 'r');
  try {
    const buf = Buffer.alloc(bytes);
    const { bytesRead } = await fh.read(buf, 0, bytes, 0);
    return buf.subarray(0, bytesRead).toString('base64');
  } finally {
    await fh.close();
  }
}

/**
 * Decide LFS vs regular per file via the preupload endpoint.
 * files: [{path (in repo), file (local), size}]
 * Returns Map path -> { uploadMode, shouldIgnore, oid }
 */
export async function preuploadModes({ client, repoId, type = 'model', revision = 'main', files, createPr = false }) {
  const modes = new Map();
  const chunkSize = 256;
  for (let i = 0; i < files.length; i += chunkSize) {
    const chunk = files.slice(i, i + chunkSize);
    const payload = [];
    for (const f of chunk) {
      payload.push({
        path: f.path,
        size: f.size,
        sample: await sampleBase64(f.local ?? f.file),
      });
    }
    const resp = await client.preupload({
      repoId,
      type,
      revision,
      files: payload,
      createPr,
    });
    if (!resp || !Array.isArray(resp.files)) {
      throw new HubError('malformed preupload response');
    }
    for (const info of resp.files) {
      modes.set(info.path, {
        uploadMode: info.uploadMode === 'lfs' ? 'lfs' : 'regular',
        shouldIgnore: Boolean(info.shouldIgnore),
        oid: info.oid || null,
      });
    }
  }
  // Empty files cannot be LFS (S3 rejects them).
  for (const f of files) {
    if (f.size === 0) {
      const m = modes.get(f.path) || {};
      modes.set(f.path, { ...m, uploadMode: 'regular' });
    }
  }
  return modes;
}

/**
 * Ask the LFS batch endpoint for upload actions for one object.
 * Returns the object entry: { oid, size, actions?: { upload, verify } }.
 */
export async function lfsBatchUpload({ endpoint, repoId, type = 'model', revision, token, oid, size }) {
  const body = {
    operation: 'upload',
    transfers: ['basic', 'multipart'],
    objects: [{ oid, size }],
    hash_algo: 'sha256',
  };
  if (revision) body.ref = { name: revision };
  const data = await requestJson(lfsBatchUrl(endpoint, repoId, type), {
    method: 'POST',
    headers: { ...LFS_HEADERS },
    body: JSON.stringify(body),
    token,
  });
  if (!data || !Array.isArray(data.objects) || data.objects.length === 0) {
    throw new HubError('malformed lfs batch response');
  }
  const obj = data.objects[0];
  if (obj.error) {
    throw new HubError(`lfs batch error: ${obj.error.message || JSON.stringify(obj.error)}`, {
      status: obj.error.code || 0,
    });
  }
  return obj;
}

/**
 * Upload a local file to LFS. Handles both basic (single PUT) and multipart.
 * Returns { files: [], status: 'uploaded' | 'already-present' }.
 */
export async function lfsUploadFile({ endpoint, repoId, type = 'model', revision, token, file, oid, size, onProgress }) {
  const obj = await lfsBatchUpload({ endpoint, repoId, type, revision, token, oid, size });
  const actions = obj.actions;
  if (!actions) return { status: 'already-present' };
  const upload = actions.upload;
  if (!upload || !upload.href) throw new HubError('lfs batch: missing upload action');
  const header = upload.header || {};

  const chunkSizeRaw = header.chunk_size || header.chunkSize;
  if (chunkSizeRaw) {
    await lfsMultipartUpload({ file, size, oid, upload, header, chunkSize: Number(chunkSizeRaw), onProgress });
  } else {
    await lfsSingleUpload({ file, size, upload, onProgress });
  }

  if (actions.verify && actions.verify.href) {
    await requestJson(actions.verify.href, {
      method: 'POST',
      headers: { ...LFS_HEADERS },
      body: JSON.stringify({ oid, size }),
      token,
    });
  }
  return { status: 'uploaded' };
}

async function lfsSingleUpload({ file, size, upload, onProgress }) {
  const headers = { ...(upload.header || {}), 'Content-Type': 'application/octet-stream' };
  const body = fs.createReadStream(file);
  let sent = 0;
  body.on('data', (c) => {
    sent += c.length;
    if (onProgress) onProgress({ sent, total: size });
  });
  const res = await fetch(upload.href, {
    method: 'PUT',
    headers,
    body: streamToBody(body),
    duplex: 'half',
  }).catch((err) => { throw new HubError(`upload network error: ${err.message}`); });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new HubError(`upload failed: HTTP ${res.status} ${text.slice(0, 200)}`, { status: res.status });
  }
}

function streamToBody(stream) {
  // Node 18+ supports ReadableStream bodies via web streams.
  return streamToWeb(stream);
}

function streamToWeb(nodeStream) {
  return Readable.toWeb(nodeStream);
}

async function lfsMultipartUpload({ file, size, oid, upload, header, chunkSize, onProgress }) {
  const partUrls = Object.entries(header)
    .filter(([k]) => /^\d+$/.test(k))
    .map(([k, v]) => [Number(k), v])
    .sort((a, b) => a[0] - b[0])
    .map(([, v]) => v);
  const expected = Math.ceil(size / chunkSize);
  if (partUrls.length !== expected) {
    throw new HubError(`lfs batch: expected ${expected} parts, got ${partUrls.length}`);
  }

  const fh = await fsp.open(file, 'r');
  const parts = [];
  let sent = 0;
  try {
    const buf = Buffer.alloc(chunkSize);
    for (let i = 0; i < partUrls.length; i++) {
      const start = i * chunkSize;
      const len = Math.min(chunkSize, size - start);
      const { bytesRead } = await fh.read(buf, 0, len, start);
      const chunk = buf.subarray(0, bytesRead);
      const res = await fetch(partUrls[i], { method: 'PUT', body: chunk });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new HubError(`multipart part ${i + 1} failed: HTTP ${res.status} ${text.slice(0, 200)}`, { status: res.status });
      }
      const etag = res.headers.get('etag');
      if (!etag) throw new HubError(`multipart part ${i + 1}: no etag in response`);
      parts.push({ partNumber: i + 1, etag });
      sent += bytesRead;
      if (onProgress) onProgress({ sent, total: size });
    }
  } finally {
    await fh.close();
  }

  // Completion POST to the upload href.
  const res = await fetch(upload.href, {
    method: 'POST',
    headers: { ...LFS_HEADERS },
    body: JSON.stringify({ oid, parts }),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new HubError(`multipart completion failed: HTTP ${res.status} ${text.slice(0, 200)}`, { status: res.status });
  }
}

/** Upload many files then commit them in one commit. */
export async function uploadFiles({
  client,
  repoId,
  type = 'model',
  revision = 'main',
  files, // [{ local, path (in repo) }]
  commitMessage,
  commitDescription,
  createPr = false,
  onProgress,
}) {
  const endpoint = client.endpoint;
  const token = client.token;
  const staged = [];
  for (const f of files) {
    const st = await fsp.stat(f.local);
    if (!st.isFile()) throw new HubError(`not a file: ${f.local}`);
    staged.push({ local: f.local, path: f.path.replace(/^\/+/, ''), size: st.size });
  }

  const modes = await preuploadModes({ client, repoId, type, revision, files: staged, createPr });

  const ops = [];
  for (const f of staged) {
    const mode = modes.get(f.path) || { uploadMode: 'regular', shouldIgnore: false };
    if (mode.shouldIgnore) continue;

    if (mode.uploadMode === 'lfs') {
      const oid = await sha256File(f.local);
      await lfsUploadFile({
        endpoint,
        repoId,
        type,
        revision,
        token,
        file: f.local,
        oid,
        size: f.size,
        onProgress: onProgress ? (p) => onProgress({ ...p, path: f.path, phase: 'upload' }) : undefined,
      });
      ops.push({ key: 'lfsFile', value: { path: f.path, algo: 'sha256', oid, size: f.size } });
    } else {
      const content = await fsp.readFile(f.local);
      ops.push({
        key: 'file',
        value: { path: f.path, encoding: 'base64', content: content.toString('base64') },
      });
    }
  }

  if (ops.length === 0) return { skipped: true, ops: 0 };

  const result = await client.commit({
    repoId,
    type,
    revision,
    ndjson: ops,
    summary: commitMessage,
    description: commitDescription,
    parentCommit: null,
    createPr,
  });
  return { skipped: false, ops: ops.length, result };
}

/** Delete files from a repo via a commit. */
export async function deleteFiles({ client, repoId, type = 'model', revision = 'main', paths, commitMessage, createPr = false }) {
  const ops = paths.map((p) => ({ key: 'deletedFile', value: { path: p } }));
  return client.commit({
    repoId,
    type,
    revision,
    ndjson: ops,
    summary: commitMessage,
    description: '',
    createPr,
  });
}

export { repoPrefix };
