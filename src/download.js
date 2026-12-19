// Download orchestration: resolve file lists, cache or straight-to-dir,
// resumable, with bounded concurrency.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

import { HubError } from './http.js';
import { fetchToCache, downloadToFile, repoCacheDir, readRef, snapshotDir } from './cache.js';
import { fmtBytes } from './paths.js';

// Matching follows huggingface_hub / Python fnmatch semantics: case-sensitive,
// and `*` crosses path boundaries (`data/*.json` matches `data/sub/x.json`).
export function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') { re += '.*'; }
    else if (c === '?') { re += '.'; }
    else if ('\\^$.|+()[]{}'.includes(c)) { re += '\\' + c; }
    else { re += c; }
  }
  return new RegExp('^' + re + '$');
}

export function matchesPatterns(filePath, include, exclude) {
  const globs = (list) => (list || []).filter(Boolean);
  const inc = globs(include);
  const exc = globs(exclude);
  if (exc.some((g) => globToRegExp(g).test(filePath))) return false;
  if (inc.length === 0) return true;
  return inc.some((g) => globToRegExp(g).test(filePath));
}

export function selectFiles(entries, { files = [], include, exclude } = {}) {
  const all = entries.filter((e) => e.type === 'file');
  if (files.length > 0) {
    const want = new Set(files.map((f) => f.replace(/^\/+/, '')));
    return all.filter((e) => want.has(e.path) || files.some((f) => e.path === f || e.path.startsWith(f.replace(/\/+$/, '') + '/')));
  }
  return all.filter((e) => matchesPatterns(e.path, include, exclude));
}

async function runPool(items, concurrency, worker) {
  const results = new Array(items.length);
  let next = 0;
  let failure = null;
  const lanes = new Array(Math.max(1, Math.min(concurrency, items.length))).fill(0).map(async () => {
    while (!failure) {
      const i = next++;
      if (i >= items.length) return;
      try {
        results[i] = await worker(items[i], i);
      } catch (err) {
        failure = failure || err;
        return;
      }
    }
  });
  await Promise.all(lanes);
  if (failure) throw failure;
  return results;
}

/**
 * Download files.
 * modes:
 *  - toLocalDir set: plain files under localDir (resumable .tmp -> rename)
 *  - otherwise: HF cache layout
 */
export async function downloadFiles({
  client,
  repoId,
  type = 'model',
  revision = 'main',
  entries,
  localDir,
  cache = true,
  force = false,
  jobs = 4,
  dryRun = false,
  onFileStart,
  onFileProgress,
  onFileDone,
}) {
  // Resolve the revision commit sha once so snapshot dirs are stable.
  let commit = revision;
  if (cache && !localDir) {
    commit = await resolveCommit(client, repoId, type, revision);
  }

  const results = [];
  if (dryRun) {
    for (const e of entries) results.push({ path: e.path, size: e.size ?? e.lfs?.size ?? null, skipped: true });
    return results;
  }

  let completed = 0;
  await runPool(entries, jobs, async (entry) => {
    const size = entry.size ?? entry.lfs?.size ?? null;
    const label = entry.path;
    if (onFileStart) onFileStart({ path: label, size, index: completed });
    try {
      let out;
      if (localDir) {
        const dest = path.join(localDir, ...entry.path.split('/'));
        const url = client.resolveUrl({ repoId, type, revision, path: entry.path });
        if (!force && await upToDate(dest, size, entry)) {
          out = { path: dest, skipped: true, size };
        } else {
          const tmp = `${dest}.incomplete`;
          await downloadToFile({
            url,
            dest: tmp,
            token: client.token,
            size,
            onProgress: onFileProgress ? (p) => onFileProgress({ ...p, path: label }) : undefined,
          });
          await fsp.mkdir(path.dirname(dest), { recursive: true });
          await fsp.rename(tmp, dest);
          out = { path: dest, skipped: false, size };
        }
      } else {
        const cached = await fetchToCache({
          client,
          repoId,
          type,
          revision: commit,
          refName: revision,
          path: entry.path,
          lfsOid: entry.lfs?.oid || null,
          entrySize: entry.lfs?.size ?? entry.size ?? null,
          force,
          onProgress: onFileProgress ? (p) => onFileProgress({ ...p, path: label }) : undefined,
        });
        out = { path: cached.path, skipped: cached.cached, size: cached.size };
      }
      results.push(out);
      completed++;
      if (onFileDone) onFileDone({ ...out, original: label, index: completed });
      return out;
    } catch (err) {
      if (err instanceof HubError) throw err;
      throw new HubError(`${label}: ${err.message}`);
    }
  });

  return results;
}

async function upToDate(dest, size, entry) {
  try {
    const st = await fsp.stat(dest);
    if (size != null && st.size !== size) return false;
    return true;
  } catch {
    return false;
  }
}

export async function resolveCommit(client, repoId, type, revision) {
  const info = await client.repoInfo({ repoId, type, revision }).catch(() => null);
  if (info && info.sha) return info.sha;
  return revision;
}

/** List cached snapshot entries for a repo (for `hf cache`). */
export async function cachedSnapshots(repoId, type = 'model') {
  const base = repoCacheDir(repoId, type);
  const snapRoot = path.join(base, 'snapshots');
  let names = [];
  try {
    names = await fsp.readdir(snapRoot);
  } catch {
    return { base, refs: {}, snapshots: [] };
  }
  const refs = {};
  try {
    for (const r of await fsp.readdir(path.join(base, 'refs'))) {
      refs[r] = (await fsp.readFile(path.join(base, 'refs', r), 'utf8')).trim();
    }
  } catch { /* no refs */ }
  return { base, refs, snapshots: names };
}
