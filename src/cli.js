// Command implementations.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

import { parseArgs, str, bool, num, list, table, humanProgress, printJson, fmtBytes, fmtCount } from './args.js';
import { HubClient } from './hub.js';
import { HubError } from './http.js';
import { downloadFiles, selectFiles } from './download.js';
import { uploadFiles, deleteFiles } from './upload.js';
import { cacheSize, repoCacheDir, snapshotDir, readRef } from './cache.js';
import {
  cacheDir, endpoint as defaultEndpoint, readToken, readStoredTokens, writeStoredTokens,
  storedTokensPath, tokenPath, clearTokenFile, hfHome,
} from './paths.js';

export const VERSION = '0.1.0';

function clientFor(flags) {
  return new HubClient({
    endpoint: str(flags.endpoint) || defaultEndpoint(),
    token: str(flags.token) ?? str(flags['hf-token']),
  });
}

// ---------------------------------------------------------------- auth ----

export async function cmdAuth(argv) {
  const { _: args, flags } = parseArgs(argv);
  const sub = args[0];

  if (sub === 'login') return authLogin(args.slice(1), flags);
  if (sub === 'logout') return authLogout(args.slice(1), flags);
  if (sub === 'whoami') return authWhoami(args.slice(1), flags);
  if (sub === 'list' || sub === 'ls') return authList(flags);
  if (sub === 'switch') return authSwitch(args.slice(1), flags);

  if (!sub || sub === 'help') {
    console.log(`usage: hf auth <command>

commands:
  login [--token T] [--name NAME]   save a token (+ verify it)
  logout [--name NAME]              remove a saved token
  whoami                            show the account behind the active token
  list                              list saved token names
  switch <name>                     make a saved token active`);
    return 0;
  }
  throw new HubError(`unknown auth command: ${sub}`, { status: 2 });
}

async function authLogin(args, flags) {
  let token = str(flags.token) || args[0] || process.env.HF_TOKEN;
  const name = str(flags.name) || 'default';
  if (!token) {
    if (!process.stdin.isTTY) {
      throw new HubError('no token given: pass --token, or run interactively', { status: 2 });
    }
    process.stderr.write('Token: ');
    token = await readHidden();
    process.stderr.write('\n');
  }
  token = String(token).trim();
  if (!token) throw new HubError('empty token', { status: 2 });

  const c = new HubClient({ endpoint: str(flags.endpoint) || defaultEndpoint(), token });
  const who = await c.whoami();

  const stored = readStoredTokens();
  stored.tokens[name] = token;
  stored.active = name;
  writeStoredTokens(stored);
  // Keep the legacy token file in sync for tools that read it.
  fs.mkdirSync(path.dirname(tokenPath()), { recursive: true });
  fs.writeFileSync(tokenPath(), token + '\n', { mode: 0o600 });
  try { fs.chmodSync(tokenPath(), 0o600); } catch { /* best effort */ }

  if (bool(flags.json)) {
    printJson({ name, user: who.name || who.fullname || null, orgs: (who.orgs || []).map((o) => o.name) });
  } else {
    console.log(`signed in as ${who.name || '(unknown)'}${who.email ? ` <${who.email}>` : ''} [token saved as "${name}"]`);
  }
  return 0;
}

function readHidden() {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    const wasRaw = stdin.isRaw;
    if (stdin.setRawMode) stdin.setRawMode(true);
    stdin.resume();
    let buf = '';
    const onData = (ch) => {
      const s = ch.toString('utf8');
      if (s === '\u0003') { stdin.setRawMode?.(false); process.exit(130); }
      if (s === '\r' || s === '\n') {
        stdin.setRawMode?.(wasRaw ?? false);
        stdin.setRawMode?.(false);
        stdin.pause();
        stdin.off('data', onData);
        resolve(buf);
      } else if (s === '\u007f') {
        buf = buf.slice(0, -1);
      } else {
        buf += s;
      }
    };
    stdin.on('data', onData);
  });
}

async function authLogout(args, flags) {
  const name = str(flags.name) || args[0];
  const stored = readStoredTokens();
  if (name) {
    delete stored.tokens[name];
    if (stored.active === name) stored.active = Object.keys(stored.tokens)[0] || null;
    writeStoredTokens(stored);
    if (stored.active) {
      fs.writeFileSync(tokenPath(), stored.tokens[stored.active] + '\n', { mode: 0o600 });
    } else {
      clearTokenFile();
      fs.rmSync(path.join(os.homedir(), '.cache', 'huggingface', 'stored_tokens'), { recursive: true, force: true });
    }
    console.log(`removed token "${name}"`);
  } else {
    writeStoredTokens({ active: null, tokens: {} });
    clearTokenFile();
    console.log('signed out (all saved tokens removed)');
  }
  return 0;
}

async function authWhoami(args, flags) {
  const c = clientFor(flags);
  const who = await c.whoami();
  if (bool(flags.json)) { printJson(who); return 0; }
  console.log(`name:  ${who.name || ''}`);
  if (who.fullname) console.log(`full:  ${who.fullname}`);
  if (who.email) console.log(`email: ${who.email}`);
  console.log(`type:  ${who.type || 'user'}`);
  if (who.canPay !== undefined) console.log(`plan:  ${who.canPay ? 'pro' : 'free'}`);
  if (Array.isArray(who.orgs) && who.orgs.length) {
    console.log(`orgs:  ${who.orgs.map((o) => o.name).join(', ')}`);
  }
  return 0;
}

function authList(flags) {
  const stored = readStoredTokens();
  const names = Object.keys(stored.tokens);
  if (bool(flags.json)) { printJson(stored); return 0; }
  if (names.length === 0) {
    console.log('no saved tokens');
  } else {
    for (const n of names) console.log(`${n === stored.active ? '*' : ' '} ${n}`);
  }
  return 0;
}

function authSwitch(args, flags) {
  const name = args[0];
  const stored = readStoredTokens();
  if (!name || !stored.tokens[name]) throw new HubError(`no saved token named "${name || ''}"`, { status: 2 });
  stored.active = name;
  writeStoredTokens(stored);
  fs.writeFileSync(tokenPath(), stored.tokens[name] + '\n', { mode: 0o600 });
  console.log(`active token: ${name}`);
  return 0;
}

// --------------------------------------------------------------- repos ----

export async function cmdList(repoType, argv) {
  const { flags } = parseArgs(argv);
  const c = clientFor(flags);
  const rows = await c.listRepos({
    type: repoType,
    search: str(flags.search),
    author: str(flags.author),
    filter: list(flags.filter),
    sort: str(flags.sort),
    direction: str(flags.direction),
    limit: num(flags.limit, 20),
  });

  if (bool(flags.json)) { printJson(rows); return 0; }
  const head = repoType === 'model' ? 'MODEL' : repoType === 'dataset' ? 'DATASET' : 'SPACE';
  console.log(table(rows, [
    { title: head, max: 70, get: (r) => r.id || r.modelId || r.name },
    { title: 'DL', right: true, get: (r) => (r.downloads != null ? fmtCount(r.downloads) : '') },
    { title: 'LIKES', right: true, get: (r) => (r.likes != null ? String(r.likes) : '') },
    { title: 'UPDATED', get: (r) => (r.lastModified || r.createdAt || '').slice(0, 10) },
  ]));
  return 0;
}

export async function cmdRepo(argv) {
  const { _: args, flags } = parseArgs(argv);
  const sub = args[0];
  const repoId = args[1];
  if (!sub || sub === 'help') {
    console.log(`usage: hf repo <info|files> <repo-id> [--type model|dataset|space] [--revision main]`);
    return 0;
  }
  if (!repoId) throw new HubError('missing repo id', { status: 2 });
  const type = str(flags.type) || 'model';
  const revision = str(flags.revision) || 'main';
  const c = clientFor(flags);

  if (sub === 'info') {
    const info = await c.repoInfo({ repoId, type, revision });
    if (bool(flags.json)) { printJson(info); return 0; }
    console.log(`${info.id || repoId}`);
    if (info.pipeline_tag) console.log(`task:   ${info.pipeline_tag}`);
    if (info.library_name) console.log(`lib:    ${info.library_name}`);
    console.log(`sha:    ${info.sha || ''}`);
    console.log(`tags:   ${(info.tags || []).join(', ')}`);
    console.log(`likes:  ${info.likes ?? 0}   downloads: ${info.downloads ?? 0}`);
    if (info.private) console.log('private: true');
    return 0;
  }

  if (sub === 'files' || sub === 'ls') {
    const entries = await c.listTree({
      repoId, type, revision,
      recursive: flags.recursive === undefined ? true : bool(flags.recursive),
    });
    const files = entries.filter((e) => e.type === 'file');
    if (bool(flags.json)) { printJson(entries); return 0; }
    let total = 0;
    for (const e of files) {
      const size = e.size ?? e.lfs?.size ?? 0;
      total += size;
      console.log(`${String(fmtBytes(size)).padStart(10)}  ${e.path}`);
    }
    console.log(`\n${files.length} files, ${fmtBytes(total)}`);
    return 0;
  }
  throw new HubError(`unknown repo command: ${sub}`, { status: 2 });
}

// ------------------------------------------------------------ download ----

export async function cmdDownload(argv) {
  const { _: args, flags } = parseArgs(argv);
  const repoId = args[0];
  if (!repoId) throw new HubError('usage: hf download <repo-id> [files...]', { status: 2 });
  const type = str(flags.type) || 'model';
  const revision = str(flags.revision) || 'main';
  const c = clientFor(flags);

  const entries = await c.listTree({ repoId, type, revision, recursive: true });
  // Filter by positional file args, then --include/--exclude patterns.
  let selected = entries.filter((e) => e.type === 'file');
  const wanted = args.slice(1);
  if (wanted.length) {
    selected = selected.filter((e) => wanted.some((w) => {
      const clean = w.replace(/^\/+/, '').replace(/\/+$/, '');
      return e.path === clean || e.path.startsWith(clean + '/') || e.path.endsWith('/' + clean);
    }));
  }
  selected = selectFiles(selected, {
    include: list(flags.include),
    exclude: list(flags.exclude),
  });

  if (selected.length === 0) {
    throw new HubError(`no files matched in ${repoId}@${revision}`, { status: 1 });
  }

  const localDir = str(flags['local-dir']) || str(flags.output);
  const dryRun = bool(flags['dry-run']);
  const quiet = bool(flags.quiet) || bool(flags.q);
  const jobs = Math.max(1, num(flags.jobs, 4));
  const totalSize = selected.reduce((a, e) => a + (e.size ?? e.lfs?.size ?? 0), 0);

  if (dryRun) {
    for (const e of selected) console.log(`${String(fmtBytes(e.size ?? e.lfs?.size ?? 0)).padStart(10)}  ${e.path}`);
    console.log(`\nwould download ${selected.length} files, ${fmtBytes(totalSize)}`);
    return 0;
  }

  if (!quiet) {
    console.error(`downloading ${selected.length} file(s), ${fmtBytes(totalSize)} -> ${localDir || cacheDir()}`);
  }

  let lastPrint = 0;
  const results = await downloadFiles({
    client: c,
    repoId,
    type,
    revision,
    entries: selected,
    localDir,
    cache: !localDir,
    force: bool(flags.force),
    jobs,
    onFileProgress: quiet ? undefined : (p) => {
      const now = Date.now();
      if (now - lastPrint < 250) return;
      lastPrint = now;
      process.stderr.write(`\r${p.path.slice(0, 40).padEnd(40)} ${humanProgress(p)}   `);
    },
    onFileDone: quiet ? undefined : (p) => {
      process.stderr.write(`\r${p.original.slice(0, 40).padEnd(40)} ${p.skipped ? 'cached' : 'done  '}   \n`);
    },
  });

  if (bool(flags.json)) {
    printJson({ repoId, type, revision, files: results });
    return 0;
  }
  if (!quiet) {
    const downloaded = results.filter((r) => !r.skipped).length;
    console.error(`done: ${results.length} files (${downloaded} fetched, ${results.length - downloaded} cached)`);
  }
  if (localDir) {
    console.log(path.resolve(localDir));
  } else {
    const commit = results[0]?.path ? results[0].path.split(path.sep + 'snapshots' + path.sep)[1]?.split(path.sep)[0] : null;
    console.log(commit ? snapshotDir(repoId, commit, type) : cacheDir());
  }
  return 0;
}

// -------------------------------------------------------------- upload ----

export async function cmdUpload(argv) {
  const { _: args, flags } = parseArgs(argv);
  const repoId = args[0];
  const local = args[1];
  if (!repoId || !local) {
    throw new HubError('usage: hf upload <repo-id> <local-file-or-dir> [path-in-repo]', { status: 2 });
  }
  const type = str(flags.type) || 'model';
  const revision = str(flags.revision) || 'main';
  const c = clientFor(flags);
  if (!c.token) throw new HubError('no token: run `hf auth login` first', { status: 2 });

  const targetPrefix = (args[2] || '').replace(/^\/+|\/+$/g, '');
  const files = [];
  const st = await fsp.stat(local);
  if (st.isDirectory()) {
    const walk = async (dir, rel) => {
      for (const e of await fsp.readdir(dir, { withFileTypes: true })) {
        if (e.name === '.git' || e.name === '.DS_Store') continue;
        const full = path.join(dir, e.name);
        const relPath = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) await walk(full, relPath);
        else if (e.isFile()) files.push({ local: full, path: relPath });
      }
    };
    await walk(local, targetPrefix);
  } else {
    const base = path.basename(local);
    let repoPath = targetPrefix || base;
    if (targetPrefix && targetPrefix.endsWith('/')) repoPath = targetPrefix + base;
    files.push({ local, path: repoPath });
  }

  const message = str(flags['commit-message']) || str(flags.message) || `Upload ${files.length} file(s) via hf-cli`;
  const description = str(flags['commit-description']) || '';
  let lastPrint = 0;
  const res = await uploadFiles({
    client: c,
    repoId,
    type,
    revision,
    files,
    commitMessage: message,
    commitDescription: description,
    createPr: bool(flags['create-pr']),
    onProgress: (p) => {
      const now = Date.now();
      if (now - lastPrint < 250) return;
      lastPrint = now;
      process.stderr.write(`\r${(p.path || '').slice(0, 40).padEnd(40)} ${humanProgress(p)}   `);
    },
  });
  if (!res.skipped) process.stderr.write('\n');
  if (bool(flags.json)) { printJson(res); return 0; }
  if (res.skipped) {
    console.log('nothing to upload (all files ignored)');
  } else {
    console.log(`uploaded ${files.length} file(s) to ${repoId}@${revision}`);
  }
  return 0;
}

export async function cmdDelete(argv) {
  const { _: args, flags } = parseArgs(argv);
  const repoId = args[0];
  const paths = args.slice(1);
  if (!repoId || paths.length === 0) {
    throw new HubError('usage: hf rm <repo-id> <path...> [--message ...]', { status: 2 });
  }
  const c = clientFor(flags);
  if (!c.token) throw new HubError('no token: run `hf auth login` first', { status: 2 });
  await deleteFiles({
    client: c,
    repoId,
    type: str(flags.type) || 'model',
    revision: str(flags.revision) || 'main',
    paths,
    commitMessage: str(flags.message) || str(flags['commit-message']) || `Delete ${paths.length} file(s)`,
    createPr: bool(flags['create-pr']),
  });
  console.log(`deleted ${paths.length} file(s) from ${repoId}`);
  return 0;
}

// --------------------------------------------------------------- cache ----

export async function cmdCache(argv) {
  const { _: args, flags } = parseArgs(argv);
  const sub = args[0] || 'list';
  const root = cacheDir();

  if (sub === 'internal') {
    console.log(root);
    return 0;
  }

  if (sub === 'dir' || sub === 'path') {
    console.log(root);
    return 0;
  }

  if (sub === 'list' || sub === 'ls') {
    let names = [];
    try { names = await fsp.readdir(root); } catch { /* empty */ }
    const repos = [];
    for (const name of names) {
      if (name === '.locks' || name.startsWith('.')) continue;
      const dir = path.join(root, name);
      const { total, files } = await cacheSize(dir);
      const revs = [];
      try {
        for (const r of await fsp.readdir(path.join(dir, 'refs'))) {
          revs.push(`${r}=${(await fsp.readFile(path.join(dir, 'refs', r), 'utf8')).trim().slice(0, 12)}`);
        }
      } catch { /* no refs */ }
      let snaps = 0;
      try { snaps = (await fsp.readdir(path.join(dir, 'snapshots'))).length; } catch { /* none */ }
      repos.push({ name, size: total, files, snapshots: snaps, refs: revs.join(', ') });
    }
    if (bool(flags.json)) { printJson(repos); return 0; }
    if (repos.length === 0) {
      console.log(`cache is empty (${root})`);
      return 0;
    }
    console.log(table(repos, [
      { title: 'REPO', max: 60, get: (r) => r.name },
      { title: 'FILES', right: true, get: (r) => String(r.files) },
      { title: 'SIZE', right: true, get: (r) => fmtBytes(r.size) },
      { title: 'SNAPSHOTS', right: true, get: (r) => String(r.snapshots) },
      { title: 'REF', get: (r) => r.refs },
    ]));
    const total = repos.reduce((a, r) => a + r.size, 0);
    console.log(`\n${repos.length} repos, ${fmtBytes(total)} total, at ${root}`);
    return 0;
  }

  if (sub === 'stats' || sub === 'du') {
    const { total, files } = await cacheSize(root);
    if (bool(flags.json)) { printJson({ root, total, files }); return 0; }
    console.log(`${fmtBytes(total)} in ${files} files`);
    console.log(root);
    return 0;
  }

  if (sub === 'clear' || sub === 'rm') {
    const name = args[1];
    const target = name ? path.join(root, name) : root;
    if (!target.startsWith(root)) throw new HubError('refusing to delete outside the cache', { status: 2 });
    if (!bool(flags.yes) && process.stdin.isTTY) {
      process.stderr.write(`delete ${target} ? [y/N] `);
      const ans = await readLine();
      if (!/^y(es)?$/i.test(ans.trim())) return 1;
    }
    await fsp.rm(target, { recursive: true, force: true });
    console.log(`removed ${target}`);
    return 0;
  }

  if (!sub || sub === 'help') {
    console.log(`usage: hf cache <list|stats|clear> [repo-folder]`);
    return 0;
  }
  throw new HubError(`unknown cache command: ${sub}`, { status: 2 });
}

function readLine() {
  return new Promise((resolve) => {
    process.stdin.resume();
    process.stdin.once('data', (d) => { process.stdin.pause(); resolve(d.toString()); });
  });
}

// ------------------------------------------------------------ misc -------

export async function cmdWhoami(argv) {
  const { flags } = parseArgs(argv);
  return authWhoami([], flags);
}

export function cmdHelp() {
  console.log(`hf — Hugging Face Hub CLI (pure Node.js)

usage: hf <command> [options]

auth
  hf auth login [--token T] [--name NAME]   save + verify a token
  hf auth whoami [--json]                   who is the active token
  hf auth list | switch <name> | logout

repos
  hf models list [--search Q] [--author A] [--limit N] [--sort S]
  hf datasets list ...
  hf spaces list ...
  hf repo info <id> [--type model|dataset|space] [--revision main] [--json]
  hf repo files <id> [--recursive] [--json]

files
  hf download <id> [files...]
      [--local-dir DIR] [--include GLOB] [--exclude GLOB]
      [--revision REV] [--type T] [--jobs N] [--force] [--dry-run] [--json] [--quiet]
  hf upload <id> <local-path> [path-in-repo]
      [--commit-message MSG] [--commit-description D]
      [--revision REV] [--type T] [--create-pr] [--json]
  hf rm <id> <path...> [--message MSG]

cache
  hf cache list | stats | clear [name] | dir

env: HF_TOKEN, HF_ENDPOINT, HF_HOME, HF_HUB_CACHE, HF_TOKEN_PATH

no python anywhere — one fetch() and some streams.`);
  return 0;
}

export function cmdVersion() {
  console.log(`hf-cli ${VERSION} (node ${process.versions.node})`);
  return 0;
}
