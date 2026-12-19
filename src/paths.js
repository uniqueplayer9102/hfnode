// Filesystem, env and config helpers. No third-party deps.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_ENDPOINT = 'https://huggingface.co';

export function home() {
  return os.homedir();
}

export function hfHome(env = process.env) {
  if (env.HF_HOME) return path.resolve(expandHome(env.HF_HOME));
  const xdg = env.XDG_CACHE_HOME || path.join(home(), '.cache');
  return path.join(xdg, 'huggingface');
}

export function cacheDir(env = process.env) {
  if (env.HF_HUB_CACHE) return path.resolve(expandHome(env.HF_HUB_CACHE));
  return path.join(hfHome(env), 'hub');
}

export function tokenPath(env = process.env) {
  if (env.HF_TOKEN_PATH) return path.resolve(expandHome(env.HF_TOKEN_PATH));
  return path.join(hfHome(env), 'token');
}

export function storedTokensPath(env = process.env) {
  return path.join(path.dirname(tokenPath(env)), 'stored_tokens');
}

export function expandHome(p) {
  if (!p) return p;
  if (p === '~') return home();
  if (p.startsWith('~/')) return path.join(home(), p.slice(2));
  return p;
}

export function endpoint(env = process.env) {
  return (env.HF_ENDPOINT || DEFAULT_ENDPOINT).replace(/\/+$/, '');
}

/** Read the cached token: env first, then stored active token, then legacy file. */
export function readToken(env = process.env) {
  if (env.HF_TOKEN) return env.HF_TOKEN.trim();
  const stored = readStoredTokens(env);
  if (stored.active && stored.tokens[stored.active]) return stored.tokens[stored.active];
  try {
    const raw = fs.readFileSync(tokenPath(env), 'utf8').trim();
    if (raw) return raw;
  } catch {
    // no token file
  }
  return null;
}

export function readStoredTokens(env = process.env) {
  const file = storedTokensPath(env);
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (data && typeof data === 'object' && data.tokens) {
      return { active: data.active || null, tokens: data.tokens };
    }
  } catch {
    // missing or corrupt -> empty
  }
  return { active: null, tokens: {} };
}

export function writeStoredTokens(data, env = process.env) {
  const file = storedTokensPath(env);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch { /* best effort */ }
}

export function clearTokenFile(env = process.env) {
  try { fs.unlinkSync(tokenPath(env)); } catch { /* already gone */ }
}

export function fmtBytes(n) {
  if (n === null || n === undefined) return '?';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = Number(n);
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(i === 0 ? 0 : v >= 100 ? 0 : 1)} ${units[i]}`;
}

export function fmtCount(n) {
  if (n === null || n === undefined) return '';
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return String(n);
}
