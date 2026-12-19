// HF-style local cache: blobs + snapshots with symlinks, plus resumable
// downloads. Layout mirrors huggingface_hub so the two can share a cache:
//   <cache>/models--org--name/{refs/main, blobs/<etag>, snapshots/<sha>/<path>}

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { cacheDir } from './paths.js';
import { HubError } from './http.js';

const TYPE_FOLDER = { model: 'models', dataset: 'datasets', space: 'spaces' };

export function repoFolderName(repoId, type = 'model') {
  const folder = TYPE_FOLDER[type] || 'models';
  return `${folder}--${repoId.replace(/\//g, '--')}`;
}

export function repoCacheDir(repoId, type = 'model', env = process.env) {
  return path.join(cacheDir(env), repoFolderName(repoId, type));
}

export function snapshotDir(repoId, commit, type = 'model', env = process.env) {
  return path.join(repoCacheDir(repoId, type, env), 'snapshots', commit);
}

export function blobPath(repoId, etag, type = 'model', env = process.env) {
  return path.join(repoCacheDir(repoId, type, env), 'blobs', etag);
}

export async function fileExists(p) {
  try {
    await fsp.stat(p);
    return true;
  } catch {
    return false;
  }
}

export async function fileSize(p) {
  try {
    const st = await fsp.stat(p);
    return st.size;
  } catch {
    return -1;
  }
}

export async function readRef(repoId, ref = 'main', type = 'model', env = process.env) {
  const p = path.join(repoCacheDir(repoId, type, env), 'refs', ref);
  try {
    return (await fsp.readFile(p, 'utf8')).trim() || null;
  } catch {
    return null;
  }
}

export async function writeRef(repoId, commit, ref = 'main', type = 'model', env = process.env) {
  const p = path.join(repoCacheDir(repoId, type, env), 'refs', ref);
  await fsp.mkdir(path.dirname(p), { recursive: true });
  await fsp.writeFile(p, commit + '\n');
}

export function sha256Stream(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const rs = fs.createReadStream(file);
    rs.on('error', reject);
    rs.on('data', (c) => hash.update(c));
    rs.on('end', () => resolve(hash.digest('hex')));
  });
}

/** Resume-capable download into a destination path. Rethrows HubError. */
export async function downloadToFile({ url, dest, token, size, onProgress, signal }) {
  await fsp.mkdir(path.dirname(dest), { recursive: true });

  let existing = await fileSize(dest);
  if (size != null && existing === size) return { resumed: false, skipped: true, bytes: existing };
  if (size != null && existing > size) {
    await fsp.rm(dest, { force: true });
    existing = -1;
  }

  const headers = { 'User-Agent': 'hf-cli/0.1.0' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (existing > 0) headers.Range = `bytes=${existing}-`;

  const res = await fetch(url, { headers, redirect: 'follow', signal }).catch((err) => {
    throw new HubError(`network error: ${err.message}`, { url });
  });

  if (res.status === 416) return { resumed: false, skipped: true, bytes: existing };
  if (!res.ok && res.status !== 206) {
    const text = await res.text().catch(() => '');
    throw new HubError(`HTTP ${res.status}${text ? ': ' + text.slice(0, 200) : ''}`, {
      status: res.status,
      url,
    });
  }

  const resumed = res.status === 206 && existing > 0;
  let received = resumed ? existing : 0;
  if (!resumed && existing > 0) await fsp.rm(dest, { force: true });

  const out = fs.createWriteStream(dest, { flags: resumed ? 'a' : 'w' });
  let lastTick = 0;
  const total = size ?? (Number(res.headers.get('content-length')) || null) ;
  const totalWithResume = total != null ? total : null;

  if (res.body) {
    const body = Readable.fromWeb(res.body);
    body.on('data', (chunk) => {
      received += chunk.length;
      const now = Date.now();
      if (onProgress && now - lastTick > 120) {
        lastTick = now;
        onProgress({ received, total: totalWithResume });
      }
    });
    await pipeline(body, out);
  } else {
    out.end();
  }
  if (onProgress) onProgress({ received, total: totalWithResume });

  if (size != null && received !== size) {
    throw new HubError(`size mismatch for ${dest}: expected ${size}, got ${received}`);
  }
  return { resumed, skipped: false, bytes: received };
}

/**
 * Fetch one file into the HF cache and link it into the snapshot.
 * Returns { path (snapshot path), blob, etag, size, commit, cached }.
 */
export async function fetchToCache({ client, repoId, type = 'model', revision = 'main', refName = revision, path: filePath, lfsOid = null, entrySize = null, force = false, onProgress, signal }) {
  const meta = await client.fileMetadata({ repoId, type, revision, path: filePath });
  const etag = meta.etag || null;
  const commit = meta.commit || null;

  if (!etag && !lfsOid) throw new HubError(`no etag for ${filePath}; cannot cache safely`);

  // For LFS/Xet files the tree entry's lfs.oid is the sha256 of the content.
  // The resolve etag can be the Xet hash instead, so prefer the tree oid.
  const blobId = lfsOid || etag;
  const size = entrySize ?? meta.size;
  const dir = repoCacheDir(repoId, type);
  const blob = blobPath(repoId, blobId, type);
  const snap = path.join(dir, 'snapshots', commit || revision, ...filePath.split('/'));

  let cached = false;
  const have = await fileSize(blob);
  if (!force && have >= 0 && (size == null || have === size)) {
    cached = true;
  } else {
    await fsp.mkdir(path.dirname(blob), { recursive: true });
    const tmp = `${blob}.incomplete`;
    if (!force && have > 0) {
      await downloadToFile({ url: client.resolveUrl({ repoId, type, revision, path: filePath }), dest: blob, token: client.token, size, onProgress, signal });
    } else if (!force && have === 0 && await fileExists(blob)) {
      cached = true;
    } else {
      await downloadToFile({ url: client.resolveUrl({ repoId, type, revision, path: filePath }), dest: tmp, token: client.token, size, onProgress, signal });
      await fsp.rename(tmp, blob);
    }
  }

  // Verify the content hash when we have an authoritative one: LFS sha256,
  // or a 40-hex git blob oid for a regular file.
  if (lfsOid) {
    const actual = await sha256Stream(blob);
    if (actual !== lfsOid) {
      await fsp.rm(blob, { force: true });
      throw new HubError(`corrupt download: sha256 ${actual} != ${lfsOid} for ${filePath}`);
    }
  } else if (etag && /^[0-9a-f]{40}$/.test(etag)) {
    const actual = await gitBlobOid(blob);
    if (actual !== etag) {
      await fsp.rm(blob, { force: true });
      throw new HubError(`corrupt download: git oid ${actual} != ${etag} for ${filePath}`);
    }
  }

  await fsp.mkdir(path.dirname(snap), { recursive: true });
  const rel = path.relative(path.dirname(snap), blob);
  try { await fsp.rm(snap, { force: true }); } catch { /* fine */ }
  try {
    await fsp.symlink(rel, snap);
  } catch (err) {
    if (err.code !== 'EEXIST') {
      // Filesystems without symlinks: copy instead.
      await fsp.copyFile(blob, snap);
    }
  }

  if (commit) await writeRef(repoId, commit, refName || 'main', type);

  return { path: snap, blob, etag: lfsOid || etag, size, commit, cached };
}

/** git blob hash of a file: sha1("blob <size>\0" + content). */
export function gitBlobOid(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha1');
    hash.update(`blob ${fs.statSync(file).size}\0`);
    const rs = fs.createReadStream(file);
    rs.on('error', reject);
    rs.on('data', (c) => hash.update(c));
    rs.on('end', () => resolve(hash.digest('hex')));
  });
}

export async function cacheSize(dir) {
  let total = 0;
  let files = 0;
  async function walk(d) {
    let entries;
    try {
      entries = await fsp.readdir(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) await walk(p);
      else {
        try {
          const st = await fsp.stat(p);
          total += st.size;
          files++;
        } catch { /* raced */ }
      }
    }
  }
  await walk(dir);
  return { total, files };
}
