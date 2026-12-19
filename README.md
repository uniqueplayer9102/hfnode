# hf-cli

A Hugging Face Hub CLI written in plain Node.js. No Python, no dependencies — just `fetch`, `fs` and streams. It speaks the real Hub API, so it works with huggingface.co or anything else that implements the same endpoints.

```
npm install -g .     # or just: node bin/hf.js
hf --help
```

Requires Node 18 or newer (developed on 26).

## What it does

- `hf auth login / whoami / list / switch / logout` — tokens go into `~/.cache/huggingface/stored_tokens`, the active one also goes to `.../token`, the same place `huggingface_hub` looks.
- `hf models list`, `hf datasets list`, `hf spaces list` — search, author filter, sort, limit, `--json`.
- `hf repo info <id>`, `hf repo files <id>` — metadata and a recursive file tree with sizes.
- `hf download <id> [files...]` — resumable downloads, glob filters, parallel jobs, into a local dir or the standard HF cache.
- `hf upload <id> <path>` — file or directory, with the preupload → LFS batch → PUT → commit dance, single and multipart, plus regular (non-LFS) files in the same commit.
- `hf rm <id> <path...>` — delete files via a commit.
- `hf cache list / stats / clear / dir` — inspect and prune the local cache.

## Examples

```sh
hf auth login --token hf_xxx
hf whoami
hf models list --search qwen --sort downloads --limit 10
hf repo files hf-internal-testing/tiny-random-BertModel --json
hf download hf-internal-testing/tiny-random-BertModel --include "*.json"
hf download org/model --local-dir ./weights --exclude "*.safetensors"
hf upload org/scratch ./out --commit-message "nightly build"
hf cache list
```

## Cache layout

Downloaded files land in the same shape `huggingface_hub` uses, so the two can share a cache directory:

```
$HF_HUB_CACHE/models--org--name/
  refs/main                       # last seen commit sha
  blobs/<sha256-or-git-oid>       # the actual bytes
  snapshots/<commit>/<path>       # symlinks into blobs
```

A blob is only reused when its size matches the tree entry, and it's checked against the tree's `lfs.oid` (sha256) for LFS files or the git blob oid for regular files. Xet-hosted files are keyed by `lfs.oid` rather than the resolve-URL etag, because the etag on those is the Xet hash.

Resume works both ways: partial files in `--local-dir` are picked up with a `Range` request, and interrupted cache downloads are retried from where they stopped.

## Upload protocol

1. `POST /api/{models|datasets|spaces}/{id}/preupload/{rev}` with up to 256 files (path, size, base64 of the first 512 bytes) → the Hub says `lfs` or `regular` per file, and whether the file is gitignored.
2. For `lfs`: `POST /{id}.git/info/lfs/objects/batch` with the sha256 and size. The response gives upload actions:
   - single-part: one PUT to the `href`,
   - multipart: PUT each part URL from the `header`, then POST the part list to the `href`,
   - no `actions`: the object is already on the Hub, skip the upload.
   - an optional `verify` action is called after the upload.
3. `POST /api/{...}/{id}/commit/{rev}` as `application/x-ndjson`: one `header` line plus one `file` / `lfsFile` / `deletedFile` line per change.

Empty files are always committed as regular files — S3 rejects zero-byte LFS objects.

## Environment

| Variable | Effect |
| --- | --- |
| `HF_TOKEN` | token, overrides the saved one |
| `HF_ENDPOINT` | Hub base URL (default `https://huggingface.co`) |
| `HF_HOME` | base dir (default `~/.cache/huggingface`) |
| `HF_HUB_CACHE` | cache dir (default `$HF_HOME/hub`) |
| `HF_TOKEN_PATH` | where the active token file lives |

## Tests

```sh
npm test
```

22 tests: 14 unit (arg parsing, fnmatch-style globs, cache folder names, git blob oid, formatting) and 8 integration tests against a local mock Hub server that check pagination, Range resume, hash verification, the upload sequence, multipart parts and the ndjson commit body.

`hf auth login` is the one thing not covered by tests — it needs a real token to verify against the Hub.

## Known limits

- Xet upload mode isn't requested; large files go through the LFS path.
- No `upload` of binary data from stdin.
- `hf download` fetches the full tree listing first. On repos with tens of thousands of files that's a couple of paginated requests, not a problem in practice but worth knowing.
