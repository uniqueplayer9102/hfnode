#!/usr/bin/env node
// hf — Hugging Face Hub CLI, pure Node.js.

import { cmdAuth, cmdList, cmdRepo, cmdDownload, cmdUpload, cmdDelete, cmdCache, cmdHelp, cmdVersion } from '../src/cli.js';
import { HubError } from '../src/http.js';

const argv = process.argv.slice(2);

function usage() {
  return 'hf <command> — try `hf --help`';
}

async function main() {
  const cmd = argv[0];
  const rest = argv.slice(1);

  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') return cmdHelp();
  if (cmd === 'version' || cmd === '--version' || cmd === '-V') return cmdVersion();

  switch (cmd) {
    case 'auth':
    case 'login':
      return cmdAuth(cmd === 'login' ? ['login', ...rest] : rest);
    case 'whoami':
      return cmdAuth(['whoami', ...rest]);
    case 'logout':
      return cmdAuth(['logout', ...rest]);
    case 'models':
    case 'model':
      return cmdList('model', rest);
    case 'datasets':
    case 'dataset':
      return cmdList('dataset', rest);
    case 'spaces':
    case 'space':
      return cmdList('space', rest);
    case 'ls':
    case 'list': {
      const type = rest[0] && ['models', 'datasets', 'spaces', 'model', 'dataset', 'space'].includes(rest[0])
        ? rest.shift()
        : 'models';
      return cmdList(String(type).replace(/s$/, ''), rest);
    }
    case 'repo':
    case 'info':
      return cmdRepo(cmd === 'info' ? ['info', ...rest] : rest);
    case 'download':
    case 'dl':
      return cmdDownload(rest);
    case 'upload':
    case 'up':
      return cmdUpload(rest);
    case 'rm':
    case 'delete':
      return cmdDelete(rest);
    case 'cache':
      return cmdCache(rest);
    default:
      process.stderr.write(`hf: unknown command "${cmd}"\n${usage()}\n`);
      return 2;
  }
}

main().then((code) => {
  process.exitCode = code || 0;
}).catch((err) => {
  if (err instanceof HubError) {
    process.stderr.write(`hf: ${err.message}\n`);
    process.exitCode = err.status === 2 ? 2 : 1;
  } else {
    process.stderr.write(`hf: ${err?.stack || err}\n`);
    process.exitCode = 1;
  }
});
