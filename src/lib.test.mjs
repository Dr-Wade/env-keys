// node --test "src/*.test.mjs" — no dependencies, so the checks run without an install.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
    compareCode, compareStore, dokployEnv, globToRegExp, isCodePath, keysFor, loadKeyList, parseEnvNames, planDokploy,
    planImport, readsIn,
} from "./lib.mjs";

const list = loadKeyList({
    environments: ["local", "staging", "production"],
    infisical: { url: "https://infisical.example.com", projectId: "p", path: "/shop" },
    dokploy: { provider: "infisical-acme-{env}" },
    keys: {
        DATABASE_URL: { in: ["local", "staging", "production"], doc: "db" },
        PROD_DB_HOST: { in: ["local"], doc: "host" },
        OIDC_SUBJECT_CLAIM: { in: [], doc: "claim" },
    },
    families: { PAYMENTS_TOKEN__: { doc: "per org" } },
    platform: { NODE_ENV: "set by the image" },
    retired: ["SMTP_HOST"],
});

test("the list refuses a key without a doc, an unknown environment, a key that is also platform or retired", () => {
    const bad = (keys, platform = {}, retired = []) => () => loadKeyList({ environments: ["local"], keys, platform, retired });
    assert.throws(bad({ A_B: { in: ["local"] } }), /A_B: "doc"/);
    assert.throws(bad({ A_B: { in: ["prod"], doc: "x" } }), /unknown environment prod/);
    assert.throws(bad({ A_B: { in: [], doc: "x" } }, { A_B: "y" }), /both a key and a platform/);
    assert.throws(bad({ A_B: { in: [], doc: "x" } }, {}, ["A_B"]), /both a key and retired/);
});

test("reads: the forms the code uses, and a name built from a prefix", () => {
    const { names, families } = readsIn("api/src/x.ts", [
        "process.env.DATABASE_URL", 'process.env["PORT"]', "import.meta.env.VITE_APP_API_URL",
        "env.RUSTFS_BUCKET", 'env("RELAY_PUBLIC_URL")', "config.getOrThrow<string>('BETTER_AUTH_SECRET')",
        "`PAYMENTS_TOKEN__${slug}`", "process.env.lowercase",
        'this.configService.get("AUTH_ISSUER")', 'ORDER.get("MAT")', 'cache.get("KEY_NAME")',
    ].join("\n"));
    assert.deepEqual([...names].sort(), ["AUTH_ISSUER", "BETTER_AUTH_SECRET", "DATABASE_URL", "PORT", "RELAY_PUBLIC_URL", "RUSTFS_BUCKET", "VITE_APP_API_URL"]);
    assert.deepEqual([...families], ["PAYMENTS_TOKEN__"]);
});

test("reads: shell scripts by require_env, docker-compose by ${VAR}", () => {
    assert.deepEqual([...readsIn("scripts/pull-prod.sh", "echo $HOME\nrequire_env PROD_DB_HOST DB_USER\n").names], ["PROD_DB_HOST", "DB_USER"]);
    assert.deepEqual([...readsIn("docker-compose.yml", "u: ${DB_USER}\np: ${DB_PORT:-5432}\n").names], ["DB_USER", "DB_PORT"]);
});

test("code: an unlisted read, an unknown family and a key nothing mentions fail; platform and families pass", () => {
    const reads = new Map([
        ["api/src/a.ts", { names: new Set(["DATABASE_URL", "NODE_ENV", "PAYMENTS_TOKEN__ACME", "NEW_ONE"]), families: new Set(["CARDS_TOKEN__"]) }],
    ]);
    const mentioned = new Set(["DATABASE_URL", "PROD_DB_HOST"]);
    assert.deepEqual(compareCode(list, reads, mentioned), {
        unlisted: [["NEW_ONE", "api/src/a.ts"]],
        families: [["CARDS_TOKEN__", "api/src/a.ts"]],
        stale: ["OIDC_SUBJECT_CLAIM"],
    });
});

test("store: missing and extra are both drift; a key given to no environment must not be set", () => {
    assert.deepEqual(compareStore(list, "local", ["DATABASE_URL", "PROD_DB_HOST"]), { missing: [], extra: [] });
    assert.deepEqual(compareStore(list, "production", ["PROD_DB_HOST", "OIDC_SUBJECT_CLAIM"]), {
        missing: ["DATABASE_URL"], extra: ["OIDC_SUBJECT_CLAIM", "PROD_DB_HOST"],
    });
});

test("parseEnvNames returns names only, through comments, export and quotes", () => {
    assert.deepEqual(parseEnvNames('# c\nexport A=1\nB="x=y"\n\nnot a line\nC=\n'), ["A", "B", "C"]);
});

test("dokploy: one vault reference per key of the environment, in the folder", () => {
    assert.equal(dokployEnv(list, "production"), "DATABASE_URL=${{vault.infisical-acme-production./shop:DATABASE_URL}}\n");
});

test("dokploy plan: refuses to drop an unknown name or an optional key; retired names and keys kept from the environment drop", () => {
    const current = "DATABASE_URL=postgres://x\nSMTP_HOST=mail\nLEFTOVER=1\nPROD_DB_HOST=db\nOIDC_SUBJECT_CLAIM=sub\n";
    const plan = planDokploy(list, "production", current);
    assert.deepEqual(plan.removed, ["LEFTOVER", "OIDC_SUBJECT_CLAIM", "PROD_DB_HOST", "SMTP_HOST"]);
    assert.deepEqual(plan.blocked, ["LEFTOVER", "OIDC_SUBJECT_CLAIM"], "an optional key set by hand is not dropped silently");
    assert.equal(plan.unchanged, false);
    const again = planDokploy(list, "production", plan.next);
    assert.deepEqual([again.unchanged, again.added, again.removed], [true, [], []]);
});

test("the list needs the Infisical project, and a provider with {env} when it has a dokploy block", () => {
    const base = { environments: ["local"], keys: {} };
    assert.throws(() => loadKeyList(base), /infisical\.url: required/);
    assert.throws(
        () => loadKeyList({ ...base, infisical: list.infisical, dokploy: { provider: "infisical-acme" } }),
        /dokploy\.provider: a provider name with \{env\}/,
    );
});

test("globs: ** across directories (none included), * within one, a trailing / for everything under it", () => {
    assert.ok(globToRegExp("api/src/").test("api/src/a/b.ts"));
    assert.ok(globToRegExp("**/*.ts").test("x.ts"));
    assert.ok(globToRegExp("**/*.ts").test("a/b/x.ts"));
    assert.ok(!globToRegExp("scripts/*.sh").test("scripts/lib/x.sh"));
    assert.ok(globToRegExp("docker-compose.*").test("docker-compose.yml"));
    assert.ok(globToRegExp("?.sh").test("a.sh") && !globToRegExp("?.sh").test("ab.sh"));
    assert.ok(!globToRegExp("a.b").test("axb"));
});

test("code paths: the list's globs, never a spec, a test folder or e2e", () => {
    const l = { ...list, code: ["api/src/", "scripts/*.sh"] };
    assert.ok(isCodePath(l, "api/src/main.ts"));
    assert.ok(!isCodePath(l, "api/src/main.spec.ts"));
    assert.ok(!isCodePath(l, "api/src/__tests__/x.ts"));
    assert.ok(!isCodePath(l, "web/src/main.ts"));
    assert.ok(isCodePath(list, "anything/at/all.ts"), "everything is code when the list names no globs");
});

test("reads: Python and PHP forms, and a Dokploy compose file", () => {
    assert.deepEqual([...readsIn("f/app.py", 'os.environ["A_KEY"]\nos.environ.get("B_KEY")\n').names].sort(), ["A_KEY", "B_KEY"]);
    assert.deepEqual([...readsIn("x.php", "getenv('C_KEY')").names], ["C_KEY"]);
    assert.deepEqual([...readsIn("sandbox/compose.yaml", "k: ${SINK_API_KEY:?set it}").names], ["SINK_API_KEY"]);
});

const svc = loadKeyList({
    environments: ["local", "production"],
    infisical: { url: "https://infisical.example.com", projectId: "p", path: "tim" },
    dokploy: { provider: "infisical-x-{env}" },
    services: ["api", "worker", "client"],
    keys: {
        DATABASE_URL: { in: ["local", "production"], services: ["api", "worker"], doc: "db" },
        SENTRY_DSN_FRONTEND: { in: ["production"], services: ["client"], doc: "dsn" },
        LOCAL_ONLY: { in: ["local"], services: [], doc: "tooling" },
    },
});

test("services: every key names its apps, and each app's Dokploy env holds only its keys", () => {
    const bad = (keys, services) => () => loadKeyList({ environments: ["local"], infisical: list.infisical, keys, services });
    assert.throws(bad({ A_B: { in: [], doc: "x" } }, ["api"]), /A_B: "services" names the apps/);
    assert.throws(bad({ A_B: { in: [], doc: "x", services: ["web"] } }, ["api"]), /unknown service web/);
    assert.throws(bad({ A_B: { in: [], doc: "x", services: ["api"] } }), /the list declares none/);
    assert.deepEqual(keysFor(svc, "production", "worker"), ["DATABASE_URL"]);
    assert.deepEqual(keysFor(svc, "local"), ["DATABASE_URL", "LOCAL_ONLY"], "the store check takes every service");
    assert.equal(dokployEnv(svc, "production", "client"), "SENTRY_DSN_FRONTEND=${{vault.infisical-x-production./tim:SENTRY_DSN_FRONTEND}}\n");
    // A key of another service drops from this app without being refused: the list says where it goes.
    const plan = planDokploy(svc, "production", "DATABASE_URL=x\nSENTRY_DSN_FRONTEND=y\n", "client");
    assert.deepEqual([plan.removed, plan.blocked], [["DATABASE_URL"], []]);
});

test("import: literal values of listed keys only; references, keys the store has and unlisted names stay", () => {
    const current = [
        'DATABASE_URL="postgres://u:p@h/db?x=1"',
        "PROD_DB_HOST=db",
        "OIDC_SUBJECT_CLAIM=${{vault.infisical-acme-production./shop:OIDC_SUBJECT_CLAIM}}",
        "LEFTOVER=1",
    ].join("\n");
    const l = loadKeyList({ ...list, keys: { ...list.keys, OIDC_SUBJECT_CLAIM: { in: ["production"], doc: "c" }, MISSING_KEY: { in: ["production"], doc: "m" } } });
    const plan = planImport(l, "production", current, []);
    assert.deepEqual(plan.take, ["DATABASE_URL"]);
    assert.deepEqual(plan.lines, ['DATABASE_URL="postgres://u:p@h/db?x=1"'], "the line goes on as written, quotes and all");
    assert.deepEqual(plan.references, ["OIDC_SUBJECT_CLAIM"]);
    assert.deepEqual(plan.absent, ["MISSING_KEY"]);
    assert.deepEqual(plan.notListed, ["LEFTOVER", "PROD_DB_HOST"], "PROD_DB_HOST is a key, but not production's");
    assert.deepEqual(planImport(l, "production", current, ["DATABASE_URL"]).present, ["DATABASE_URL"]);
    assert.deepEqual(planImport(l, "production", current, ["DATABASE_URL"], { overwrite: true }).take, ["DATABASE_URL"]);
});
