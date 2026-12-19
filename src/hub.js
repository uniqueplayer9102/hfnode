// Hugging Face Hub API client (pure Node fetch). Covers whoami, repo listing,
// tree listing, file metadata, commit metadata.

import { request, requestJson, HubError } from './http.js';
import { endpoint as defaultEndpoint, readToken } from './paths.js';

export const REPO_TYPES = ['model', 'dataset', 'space'];

export function repoPrefix(repoType) {
  if (repoType === 'model' || !repoType) return 'models';
  if (repoType === 'dataset') return 'datasets';
  if (repoType === 'space') return 'spaces';
  throw new HubError(`unknown repo type: ${repoType}`);
}

export class HubClient {
  constructor({ endpoint, token } = {}) {
    this.endpoint = (endpoint || defaultEndpoint()).replace(/\/+$/, '');
    this.token = token === undefined ? readToken() : token;
  }

  headers(extra = {}) {
    return extra;
  }

  url(pathname, params) {
    const u = new URL(this.endpoint + pathname);
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        if (v === undefined || v === null || v === '') continue;
        u.searchParams.set(k, String(v));
      }
    }
    return u.toString();
  }

  json(pathname, opts = {}) {
    return requestJson(this.url(pathname, opts.params), { ...opts, token: this.token });
  }

  // ---- auth -------------------------------------------------------------

  async whoami() {
    const data = await this.json('/api/whoami-v2');
    if (!data) throw new HubError('empty whoami response');
    return data;
  }

  // ---- listing ----------------------------------------------------------

  listRepos({ type = 'model', search, author, filter, sort, direction, limit = 20, full = false, cursor } = {}) {
    const prefix = repoPrefix(type);
    const params = {
      limit,
      search: search || undefined,
      author: author || undefined,
      filter: Array.isArray(filter) ? filter.join(',') : filter,
      sort: sort || undefined,
      direction: direction || undefined,
      full: full ? 'true' : undefined,
      cursor: cursor || undefined,
    };
    return this.json(`/api/${prefix}`, { params });
  }

  repoInfo({ repoId, type = 'model', revision = 'main' } = {}) {
    const prefix = repoPrefix(type);
    return this.json(`/api/${prefix}/${repoId}/revision/${encodeURIComponent(revision)}`);
  }

  /** Full recursive file list, following `Link: <...>; rel="next"` pagination. */
  async listTree({ repoId, type = 'model', revision = 'main', path = '', recursive = true, expand = false, limit = 1000 } = {}) {
    const prefix = repoPrefix(type);
    const out = [];
    let cursor;
    let guard = 0;
    const maxPages = 500;
    do {
      if (++guard > maxPages) break;
      const url = this.url(
        `/api/${prefix}/${repoId}/tree/${encodeURIComponent(revision)}${path ? '/' + encodePath(path) : ''}`,
        {
          recursive: recursive ? 'true' : undefined,
          expand: expand ? 'true' : undefined,
          limit: recursive ? limit : limit,
          cursor: cursor || undefined,
        },
      );
      const res = await request(url, { token: this.token });
      const page = await res.json();
      if (Array.isArray(page)) out.push(...page);
      cursor = nextCursor(res.headers.get('link'));
    } while (cursor);
    return out;
  }

  /** List only file paths (non-recursive dirs are expanded by caller). */
  async listFiles({ repoId, type = 'model', revision = 'main', path = '' } = {}) {
    const entries = await this.listTree({ repoId, type, revision, path, recursive: true });
    return entries.filter((e) => e.type === 'file').map((e) => e.path);
  }

  async commits({ repoId, type = 'model', revision = 'main', limit = 20 } = {}) {
    const prefix = repoPrefix(type);
    return this.json(`/api/${prefix}/${repoId}/commits/${encodeURIComponent(revision)}`, {
      params: { limit },
    });
  }

  async pathsInfo({ repoId, type = 'model', revision = 'main', paths = [] } = {}) {
    const prefix = repoPrefix(type);
    return this.json(`/api/${prefix}/${repoId}/paths-info/${encodeURIComponent(revision)}`, {
      method: 'POST',
      params: { paths: undefined },
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths, expand: true }),
    });
  }

  /** HEAD a resolve URL: commit sha, etag (sha256 for LFS), expected size. */
  async fileMetadata({ repoId, type = 'model', revision = 'main', path, token } = {}) {
    const href = this.resolveUrl({ repoId, type, revision, path });
    const res = await fetch(href, {
      method: 'HEAD',
      redirect: 'follow',
      headers: {
        Authorization: `Bearer ${token ?? this.token}`,
        'User-Agent': 'hf-cli/0.1.0',
      },
    }).catch((err) => { throw new HubError(`network error: ${err.message}`, { url: href }); });
    if (!res.ok) {
      throw new HubError(`HTTP ${res.status} for ${path}`, { status: res.status, url: href });
    }
    const etagRaw = res.headers.get('etag');
    const linked = res.headers.get('x-linked-etag');
    const len = Number(res.headers.get('x-linked-size') || res.headers.get('content-length') || 0);
    return {
      path,
      url: res.url || href,
      commit: res.headers.get('x-repo-commit') || null,
      etag: unquote(linked || etagRaw),
      size: Number.isFinite(len) ? len : null,
    };
  }

  resolveUrl({ repoId, type = 'model', revision = 'main', path } = {}) {
    const prefix = type === 'model' ? '' : `${type}s/`;
    return `${this.endpoint}/${prefix}${repoId}/resolve/${encodeURIComponent(revision)}/${encodePath(path)}`;
  }

  rawDownloadUrl({ repoId, type = 'model', revision = 'main', path } = {}) {
    return this.resolveUrl({ repoId, type, revision, path });
  }

  // ---- uploads ----------------------------------------------------------

  preupload({ repoId, type = 'model', revision = 'main', files, createPr = false } = {}) {
    const prefix = repoPrefix(type);
    return this.json(`/api/${prefix}/${repoId}/preupload/${encodeURIComponent(revision)}`, {
      method: 'POST',
      params: createPr ? { create_pr: '1' } : undefined,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ files }),
    });
  }

  commit({ repoId, type = 'model', revision = 'main', ndjson, summary, description, parentCommit, createPr = false } = {}) {
    const prefix = repoPrefix(type);
    const header = { key: 'header', value: { summary, description: description || '' } };
    if (parentCommit) header.value.parentCommit = parentCommit;
    const lines = [JSON.stringify(header)];
    for (const op of ndjson) lines.push(JSON.stringify(op));
    return this.json(`/api/${prefix}/${repoId}/commit/${encodeURIComponent(revision)}`, {
      method: 'POST',
      params: createPr ? { create_pr: '1' } : undefined,
      headers: { 'Content-Type': 'application/x-ndjson' },
      body: lines.join('\n') + '\n',
    });
  }

  createRepo({ name, type = 'model', organization, private: priv = false, existOk = false, spaceSdk } = {}) {
    const body = { name, type: type === 'model' ? 'model' : type, private: Boolean(priv) };
    if (organization) body.organization = organization;
    if (type === 'space' && spaceSdk) body.space_sdk = spaceSdk;
    return this.json('/api/repos/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }).catch((err) => {
      if (existOk && /already exists|You already created/i.test(err.message)) return null;
      throw err;
    });
  }
}

export function encodePath(p) {
  return String(p).split('/').map(encodeURIComponent).join('/');
}

export function unquote(v) {
  if (!v) return null;
  return String(v).replace(/^W\//, '').replace(/^"|"$/g, '');
}

export function nextCursor(linkHeader) {
  if (!linkHeader) return null;
  for (const part of linkHeader.split(',')) {
    const m = part.match(/<([^>]+)>\s*;\s*rel="?next"?/i);
    if (m) {
      try {
        const u = new URL(m[1], 'https://huggingface.co');
        return u.searchParams.get('cursor');
      } catch {
        return null;
      }
    }
  }
  return null;
}
