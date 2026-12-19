// Tiny argv parser + help text. No deps.

import { fmtBytes, fmtCount } from './paths.js';

export function parseArgs(argv) {
  const out = { _: [], flags: {}, data: {} };
  let i = 0;
  while (i < argv.length) {
    const a = argv[i];
    if (a === '--') { out._.push(...argv.slice(i + 1)); break; }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      let key, val;
      if (eq > 0) {
        key = a.slice(2, eq);
        val = a.slice(eq + 1);
      } else {
        key = a.slice(2);
        const next = argv[i + 1];
        const takesValue = VALUE_FLAGS.has(key) ||
          (!BOOL_FLAGS.has(key) && next !== undefined && !(next.startsWith('-') && next.length > 1));
        if (takesValue && next !== undefined) {
          val = next;
          i++;
        } else {
          val = true;
        }
      }
      out.flags[key] = val;
    } else if (a.startsWith('-') && a.length > 1) {
      const key = a.slice(1);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('-')) { out.flags[key] = next; i++; }
      else out.flags[key] = true;
    } else {
      out._.push(a);
    }
    i++;
  }
  return out;
}

// Flags that never take a value (so a following positional is not swallowed).
const BOOL_FLAGS = new Set([
  'json', 'dry-run', 'force', 'yes', 'recursive', 'no-cache', 'help', 'version',
  'private', 'quiet', 'q', 'create-pr', 'no-progress',
]);

// Flags that always take a value.
const VALUE_FLAGS = new Set([
  'limit', 'search', 'author', 'filter', 'sort', 'direction', 'type', 'revision',
  'token', 'name', 'endpoint', 'local-dir', 'output', 'include', 'exclude', 'jobs',
  'message', 'commit-message', 'commit-description', 'hf-token',
]);

export function str(v) {
  return typeof v === 'string' ? v : undefined;
}

export function bool(v) {
  if (v === undefined || v === false) return false;
  if (v === true) return true;
  return !['0', 'false', 'no', 'off'].includes(String(v).toLowerCase());
}

export function num(v, dflt) {
  if (v === undefined || v === true) return dflt;
  const n = Number(v);
  return Number.isFinite(n) ? n : dflt;
}

export function list(v) {
  if (v === undefined || v === true) return [];
  return String(v).split(',').map((s) => s.trim()).filter(Boolean);
}

// ---- output helpers ----------------------------------------------------

export function humanProgress({ received, total }) {
  if (total) {
    const pct = Math.max(0, Math.min(100, Math.floor((received / total) * 100)));
    const barLen = 24;
    const filled = Math.floor((pct / 100) * barLen);
    return `${'█'.repeat(filled)}${'░'.repeat(barLen - filled)} ${String(pct).padStart(3)}% ${fmtBytes(received)}/${fmtBytes(total)}`;
  }
  return fmtBytes(received);
}

export function table(rows, columns) {
  const widths = columns.map((c) => Math.min(c.max || 60, Math.max(c.title.length, ...rows.map((r) => String(c.get(r) ?? '').length))));
  const header = columns.map((c, i) => pad(c.title, widths[i], c.right)).join('  ');
  const lines = rows.map((r) => columns.map((c, i) => pad(String(c.get(r) ?? ''), widths[i], c.right)).join('  '));
  return [header, ...lines].join('\n');
}

function pad(s, w, right) {
  const t = s.length > w ? s.slice(0, Math.max(0, w - 1)) + '…' : s;
  return right ? t.padStart(w) : t.padEnd(w);
}

export function printJson(v) {
  process.stdout.write(JSON.stringify(v, null, 2) + '\n');
}

export function rowCount(rows) {
  return `${rows.length} ${rows.length === 1 ? 'repo' : 'repos'}`;
}

export { fmtBytes, fmtCount };
