// Thin fetch wrapper: auth headers, backoff on 429/5xx, uniform HubError.

import { readToken } from './paths.js';

export class HubError extends Error {
  constructor(message, { status = 0, body = '', url = '' } = {}) {
    super(message);
    this.name = 'HubError';
    this.status = status;
    this.body = body;
    this.url = url;
  }
}

const RETRY_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

export function userAgent(version = '0.1.0') {
  return `hf-cli/${version} (node/${process.versions.node})`;
}

export function authHeaders(token) {
  const t = token === undefined ? readToken() : token;
  const headers = { 'User-Agent': userAgent() };
  if (t) headers.Authorization = `Bearer ${t}`;
  return headers;
}

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function retryAfterMs(res) {
  const raw = res.headers.get('retry-after');
  if (!raw) return null;
  const secs = Number(raw);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const when = Date.parse(raw);
  return Number.isFinite(when) ? Math.max(0, when - Date.now()) : null;
}

/**
 * request(url, {method, headers, body, token, retries})
 * Returns the Response. Throws HubError on non-2xx after retries.
 */
export async function request(url, opts = {}) {
  const {
    method = 'GET',
    headers = {},
    body,
    token,
    retries = 4,
    raw = false,
    signal,
  } = opts;

  const base = authHeaders(token);
  let lastErr;

  for (let attempt = 0; attempt <= retries; attempt++) {
    let res;
    try {
      res = await fetch(url, {
        method,
        headers: { ...base, ...headers },
        body,
        redirect: 'follow',
        signal,
      });
    } catch (err) {
      lastErr = err;
      if (attempt < retries) {
        await sleep(backoff(attempt));
        continue;
      }
      throw new HubError(`network error: ${err.message}`, { url });
    }

    if (res.ok) return res;

    const text = await res.text().catch(() => '');
    const detail = parseErrorBody(text);
    if (RETRY_STATUS.has(res.status) && attempt < retries) {
      const wait = retryAfterMs(res) ?? backoff(attempt);
      await sleep(Math.min(wait, 30_000));
      continue;
    }

    const hint = res.status === 401 || res.status === 403
      ? ' (run `hf auth login` or set HF_TOKEN)'
      : '';
    throw new HubError(
      `HTTP ${res.status}${detail ? `: ${detail}` : ''}${hint}`,
      { status: res.status, body: text.slice(0, 2000), url },
    );
  }

  throw new HubError(`request failed: ${lastErr?.message}`, { url });
}

function backoff(attempt) {
  return Math.min(500 * 2 ** attempt, 8000);
}

function parseErrorBody(text) {
  if (!text) return '';
  try {
    const j = JSON.parse(text);
    if (j.error) return typeof j.error === 'string' ? j.error : JSON.stringify(j.error);
    if (j.message) return String(j.message);
  } catch {
    // plain text
  }
  return text.replace(/\s+/g, ' ').trim().slice(0, 300);
}

export async function requestJson(url, opts = {}) {
  const res = await request(url, opts);
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new HubError(`malformed json from ${url}: ${err.message}`, { url });
  }
}
