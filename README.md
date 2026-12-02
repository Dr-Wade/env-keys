> **Archived, 2026-12-02.** Superseded before any repo adopted it: a names list in every repo was
> a custom layer, so each app's config schema (validated at boot) is the list instead, and
> [`Dr-Wade/dokploy-deploy-action`](https://github.com/Dr-Wade/dokploy-deploy-action)'s Infisical
> inputs write Dokploy's env from the app's Infisical folder. Its `tools/dokploy-to-infisical.mjs`
> replaces `import` here, which has known defects (a failed write can leave a temp file of values;
> multi-line values are cut). Don't use this.

# env-keys

One list of a repo's environment variables, `env.keys.json`, and every other copy of them
checked against it or written from it:

| Copy | Kept honest by |
|---|---|
| What the code reads | `env-keys code`: a read of a name the list lacks, or a listed name nothing in the repo mentions, fails |
| The values, in an [Infisical](https://infisical.com) project | `env-keys check`: a key an environment is missing **and** a key the list doesn't give it both fail |
| The Dokploy env of each app | `env-keys dokploy`, from the deploy workflow: one `${{vault.<provider>./<folder>:KEY}}` reference per key, so Dokploy fetches the values at deploy time |
| GitHub Actions secrets | An Infisical sync (`ci:/<folder>` to the repository's secrets) |
| Your `.env` | `env-keys pull`, never edited by hand |

No command prints a value. The checks compare names; `pull` and `import` write files.

Zero dependencies, Node 22 or later. The Infisical CLI is needed for `pull` and `import` only.

## Install

In a Node repo, as a dev dependency pinned to a tag:

```sh
pnpm add -D github:Dr-Wade/env-keys#v1.0.2
```

```json
"scripts": {
  "env:code": "env-keys code",
  "env:check": "env-keys check",
  "env:pull": "env-keys pull"
}
```

Anywhere else: `npx --yes github:Dr-Wade/env-keys#v1.0.2 <command>`.

## env.keys.json

At the repository root. Names only, never a value.

```jsonc
{
  "environments": ["local", "staging", "production"],
  "infisical": { "url": "https://infisical.example.com", "projectId": "<uuid>", "path": "/my-repo" },
  "dokploy": { "provider": "infisical-acme-{env}" },   // left out when nothing deploys to Dokploy
  "code": ["api/src/", "web/src/", "scripts/*.sh", "docker-compose.yml"],  // where running code reads; default: everything
  "pull": { "files": [".env"] },                       // what `pull` writes; default .env
  "services": ["api", "worker", "web"],                // optional: one Dokploy app per service
  "keys": {
    "DATABASE_URL": { "in": ["local", "staging", "production"], "services": ["api", "worker"], "doc": "Postgres connection string." }
  },
  "platform": { "NODE_ENV": "set by the Dockerfile" }, // read, but set by the platform, not by us
  "families": { "TOKEN__": { "doc": "TOKEN__<org>, one per organisation" } }, // names built at run time
  "retired": []                                        // names the next deploy may drop from Dokploy
}
```

- **`in`** is every environment that must hold the key. `[]` is an optional key no environment
  sets. A key in `local` only is tooling (docker-compose, scripts) the deployed image never reads.
- **`services`**, once the list declares them, is required on every key: a default of "every app"
  is how a server secret ends up in the client container. `dokploy` and `import` then take
  `--service`; `check` and `pull` take every service's keys.
- **`code`** globs: `**` crosses directories, `*` stays in one, a trailing `/` takes everything
  under it. Specs, `test/`, `tests/`, `__tests__/`, `fixtures/` and `e2e/` never count.
- **Reads** found: `process.env.X`, `process.env["X"]`, `import.meta.env.X`, `env.X`, `env("X")`,
  `config.get("X")` / `getOrThrow`, `getenv("X")`, `os.environ["X"]` / `.get("X")`, `${X}` in a
  compose file, and `require_env X Y` in a shell script. Best effort by design: a name read
  another way still has to be listed for the store check and the deploy to carry it.

## Commands

```sh
env-keys code                                 # the code reads only what the list holds
env-keys check [--env <e>]                    # Infisical holds exactly what the list gives each environment
env-keys pull [--env local]                   # the pull files, from Infisical (`infisical login` first)
env-keys dokploy --env <e> --app <id> [--service <s>] [--type compose] [--dry-run]
env-keys import  --env <e> --app <id> [--service <s>] [--type compose] [--overwrite] [--dry-run]
env-keys keys --env <e> [--service <s>]       # the names, one per line
```

- **`check`** authenticates as a machine identity: `INFISICAL_CLIENT_ID` and
  `INFISICAL_CLIENT_SECRET` (universal auth), or `INFISICAL_TOKEN`.
- **`pull`** uses your own `infisical login`, or the same machine variables (a preview).
- **`dokploy`** needs `DOKPLOY_URL` and `DOKPLOY_TOKEN`. It replaces the app's env with the
  references and keeps its build settings. It refuses to drop a name the app has today unless the
  list retires it or gives it only to other environments or services; an optional key (`in: []`)
  counts as unknown. A missing variable fails at run time rather than at deploy time.
- **`import`** is the move from a hand-kept Dokploy env: it copies the literal values the app holds
  for the keys the list gives that environment into Infisical, through your own `infisical login`
  (a viewer identity cannot write). Keys Infisical already has are left alone unless
  `--overwrite`. It prints names only: what it copied, what was a reference, what the app lacks.

## Moving a repo onto it

1. Write `env.keys.json` from the code (`env-keys code` lists what's missing) and the current
   `.env.example`, then delete `.env.example`: the list replaces it.
2. In Infisical: the client's project, a folder per repo, the list's environments, and in `ci` the
   repo's CI secrets plus a viewer identity's `INFISICAL_CLIENT_ID` / `_SECRET` for `check`.
3. A Dokploy vault provider per environment, named as `dokploy.provider` says, Secret Path `/`
   (the references carry the absolute folder).
4. `env-keys import --env <e> --app <id> --dry-run`, then without `--dry-run`, for each deployed
   app; set what it reports absent by hand. `env-keys check` passes.
5. `env-keys dokploy --dry-run` for each app: only retired names may drop. Then let the deploy
   workflow write the references.

## Development

```sh
node --test "src/*.test.mjs"
```

`src/lib.mjs` is pure (names in, names out); `bin/env-keys.mjs` does the I/O. Release by tagging
`vX.Y.Z`; repos pin an exact tag and bump it on purpose.
