// Pure unit tests: glob matching, args parsing, cache path layout, format.

import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';

import { parseArgs, bool, num, list } from '../src/args.js';
import { matchesPatterns, selectFiles } from '../src/download.js';
import { repoFolderName, gitBlobOid } from '../src/cache.js';
import { fmtBytes, expandHome, endpoint as defaultEndpoint } from '../src/paths.js';
import { unquote, nextCursor, encodePath } from '../src/hub.js';
import { tmpDir, withEnv } from './helpers.js';
import crypto from 'node:crypto';

test('parseArgs: positional, flag values, booleans, --key=value', () => {
  const a = parseArgs(['repo', '--limit', '5', '--json', '--search=bert', 'tail', '-n', '3']);
  assert.deepEqual(a._, ['repo', 'tail']);
  assert.equal(a.flags.limit, '5');
  assert.equal(a.flags.json, true);
  assert.equal(a.flags.search, 'bert');
  assert.equal(a.flags.n, '3');
});

test('parseArgs: boolean flag followed by another flag stays boolean', () => {
  const a = parseArgs(['download', 'x', '--force', '--quiet', 'file.bin']);
  assert.equal(a.flags.force, true);
  assert.equal(a.flags.quiet, true);
  assert.deepEqual(a._, ['download', 'x', 'file.bin']);
});

test('parseArgs: boolean flag followed by a value consumes it', () => {
  const a = parseArgs(['download', 'x', '--local-dir', '/tmp/out']);
  assert.equal(a.flags['local-dir'], '/tmp/out');
});

test('bool/num/list helpers', () => {
  assert.equal(bool(true), true);
  assert.equal(bool('0'), false);
  assert.equal(bool('false'), false);
  assert.equal(bool('no'), false);
  assert.equal(bool('1'), true);
  assert.equal(num(undefined, 4), 4);
  assert.equal(num('8', 4), 8);
  assert.equal(num(true, 4), 4);
  assert.deepEqual(list('a, b ,,c'), ['a', 'b', 'c']);
  assert.deepEqual(list(undefined), []);
});

test('glob: fnmatch semantics, * crosses path boundaries', () => {
  assert.ok(matchesPatterns('a/b/c.json', ['**/*.json']));
  assert.ok(!matchesPatterns('c.json', ['**/*.json']), 'fnmatch: **/ needs a directory');
  assert.ok(!matchesPatterns('a/b/c.txt', ['**/*.json']));
  assert.ok(matchesPatterns('a/b/c.json', ['a/*.json']), 'hf semantics: * crosses /');
  assert.ok(matchesPatterns('a/c.json', ['a/*.json']));
  assert.ok(matchesPatterns('c.json', ['*.json']));
});

test('glob: exclude beats include', () => {
  assert.ok(!matchesPatterns('a/b/c.json', ['**/*.json'], ['**/b/**']));
  assert.ok(matchesPatterns('a/x/c.json', ['**/*.json'], ['**/b/**']));
});

test('glob: empty include accepts everything', () => {
  assert.ok(matchesPatterns('anything', [], []));
  assert.ok(matchesPatterns('anything', undefined, undefined));
});

test('selectFiles: --files positional overrides patterns', () => {
  const entries = [
    { type: 'file', path: 'config.json', size: 1 },
    { type: 'file', path: 'sub/model.bin', size: 2 },
    { type: 'directory', path: 'sub' },
  ];
  const picked = selectFiles(entries, { files: ['config.json'] });
  assert.deepEqual(picked.map((e) => e.path), ['config.json']);
  const dirPicked = selectFiles(entries, { files: ['sub'] });
  assert.deepEqual(dirPicked.map((e) => e.path), ['sub/model.bin']);
});

test('repo folder + snapshot layout mirrors huggingface_hub', () => {
  const dir = tmpDir();
  try {
    return withEnv({ HF_HUB_CACHE: dir }, () => {
      assert.equal(repoFolderName('bert-base-uncased'), 'models--bert-base-uncased');
      assert.equal(repoFolderName('org/name', 'dataset'), 'datasets--org--name');
      assert.equal(repoFolderName('org/name', 'space'), 'spaces--org--name');
    });
  } finally {
    // tmpDir cleaned by OS tmp policy; explicit removal best-effort
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('fmtBytes formats nicely', () => {
  assert.equal(fmtBytes(0), '0 B');
  assert.equal(fmtBytes(999), '999 B');
  assert.equal(fmtBytes(1024), '1.0 KB');
  assert.equal(fmtBytes(1500), '1.5 KB');
  assert.equal(fmtBytes(1024 * 1024 * 3), '3.0 MB');
  assert.equal(fmtBytes(null), '?');
});

test('expandHome + endpoint defaults', () => {
  assert.ok(expandHome('~/x').startsWith('/'));
  assert.equal(expandHome('~/x').endsWith('/x'), true);
  return withEnv({ HF_ENDPOINT: undefined }, () => {
    assert.equal(defaultEndpoint(), 'https://huggingface.co');
  });
});

test('endpoint strips trailing slashes', () => {
  return withEnv({ HF_ENDPOINT: 'http://localhost:8080///' }, () => {
    assert.equal(defaultEndpoint(), 'http://localhost:8080');
  });
});

test('unquote / encodePath / nextCursor', () => {
  assert.equal(unquote('"abc123"'), 'abc123');
  assert.equal(unquote('W/"abc"'), 'abc');
  assert.equal(unquote(null), null);
  assert.equal(encodePath('a b/c#d'), 'a%20b/c%23d');
  assert.equal(nextCursor('<https://huggingface.co/api/models/x/tree/main?limit=1&cursor=abc>; rel="next"'), 'abc');
  assert.equal(nextCursor('<https://x/>; rel="prev"'), null);
  assert.equal(nextCursor(null), null);
});

test('gitBlobOid matches git hash-object', async () => {
  const dir = tmpDir();
  try {
    const f = path.join(dir, 'a.txt');
    fs.writeFileSync(f, 'hello\n');
    const expected = crypto.createHash('sha1')
      .update(Buffer.concat([Buffer.from(`blob ${fs.statSync(f).size}\0`), Buffer.from('hello\n')]))
      .digest('hex');
    assert.equal(await gitBlobOid(f), expected);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
