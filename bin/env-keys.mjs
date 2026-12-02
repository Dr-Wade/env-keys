#!/usr/bin/env node
// One list of environment variables (env.keys.json, at the root of the repo it runs in), and every
// other copy checked against it or written from it. README.md says how to use it; this file is the
// mechanics, src/lib.mjs the pure half.
//
//   env-keys code                         the code reads nothing the list lacks, and the list holds
//                                         nothing the repo never mentions
//   env-keys check [--env <e>]            each Infisical environment holds exactly the keys the list
//                                         gives it (names only)
//   env-keys pull [--env local]           writes the list's pull files from Infisical, with your own
//                                         `infisical login` (or a machine identity)
//   env-keys dokploy --env <e> --app <id> [--service <s>] [--type compose] [--dry-run]
//                                         writes the app's Dokploy env as vault references
//   env-keys import --env <e> --app <id> [--service <s>] [--type compose] [--overwrite] [--dry-run]
//                                         copies the values an app holds in Dokploy today into
//                                         Infisical, once, before the first `dokploy`
//   env-keys keys --env <e> [--service <s>]
//                                         the names an environment (or one of its apps) holds
//
// No command prints a value. `check`, `dokploy`, `import` and `keys` print names; `pull` and
// `import` hand values from one store to another through a mode-600 file and print nothing of them.
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import {
    compareCode, compareStore, isCodePath, keysFor, loadKeyList, planDokploy, planImport, readsIn,
} from "../src/lib.mjs";

function fail(message) {
    console.error(message);
    process.exit(1);
}

const { positionals, values: opts } = parseArgs({
    allowPositionals: true,
    options: {
        env: { type: "string" },
        app: { type: "string" },
        service: { type: "string" },
        type: { type: "string", default: "application" },
        "dry-run": { type: "boolean" },
        overwrite: { type: "boolean" },
        help: { type: "boolean", short: "h" },
    },
});
const command = positionals[0];
const USAGE = "usage: env-keys <code|check|pull|dokploy|import|keys> [options] (README.md)";
if (opts.help || !command) {
    console.log(USAGE);
    process.exit(command ? 0 : 1);
}

const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
process.chdir(root);
let list;
try {
    list = loadKeyList(readFileSync("env.keys.json", "utf8"));
} catch (e) {
    fail(e.code === "ENOENT" ? `No env.keys.json at ${root}.` : e.message);
}

function envOption({ required = true } = {}) {
    const env = opts.env;
    if (!env && required) fail(`${command} needs --env (${list.environments.join(", ")}).`);
    if (env && !list.environments.includes(env)) fail(`${env} is not an environment of env.keys.json (${list.environments.join(", ")}).`);
    return env;
}

function serviceOption() {
    const service = opts.service;
    if (list.services && !service) fail(`${command} needs --service: env.keys.json gives keys per service (${list.services.join(", ")}).`);
    if (service && !list.services) fail("--service given, but env.keys.json declares no services.");
    if (service && !list.services.includes(service)) fail(`${service} is not a service of env.keys.json (${list.services.join(", ")}).`);
    return service;
}

// ── code ────────────────────────────────────────────────────────────────────────────────────
function code() {
    const files = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" }).split("\0").filter(Boolean);
    const reads = new Map();
    const mentioned = new Set();
    for (const path of files) {
        if (path === "env.keys.json" || /(^|\/)(pnpm-lock\.yaml|package-lock\.json|yarn\.lock)$/.test(path)) continue;
        if (/\.(md|png|jpe?g|gif|webp|ico|svg|pdf|woff2?|ttf|otf|lock|zip|p12|pfx)$/i.test(path)) continue;
        let text;
        try {
            text = readFileSync(path, "utf8");
        } catch {
            continue; // a submodule, or a file deleted in the working tree
        }
        for (const m of text.matchAll(/\b[A-Z][A-Z0-9_]{2,}\b/g)) mentioned.add(m[0]);
        if (isCodePath(list, path)) reads.set(path, readsIn(path, text));
    }
    const { unlisted, families, stale } = compareCode(list, reads, mentioned);
    for (const [name, path] of unlisted) console.error(`read but not in env.keys.json: ${name} (${path})`);
    for (const [prefix, path] of families) console.error(`name built from a prefix not in env.keys.json "families": ${prefix}… (${path})`);
    for (const name of stale) console.error(`in env.keys.json but nothing in the repo mentions it: ${name}`);
    if (unlisted.length || families.length || stale.length) {
        fail("\nAdd what the code reads to env.keys.json (\"keys\", or \"platform\" for what the platform sets), and remove what nothing reads.");
    }
    console.log(`env.keys.json covers what the code reads (${reads.size} files, ${Object.keys(list.keys).length} keys).`);
}

// ── Infisical ───────────────────────────────────────────────────────────────────────────────
const base = () => list.infisical.url.replace(/\/+$/, "");

async function machineToken() {
    if (process.env.INFISICAL_TOKEN) return process.env.INFISICAL_TOKEN;
    const { INFISICAL_CLIENT_ID: clientId, INFISICAL_CLIENT_SECRET: clientSecret } = process.env;
    if (!clientId || !clientSecret) return null;
    const res = await fetch(`${base()}/api/v1/auth/universal-auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ clientId, clientSecret }),
    });
    if (!res.ok) fail(`Infisical login refused (${res.status}).`);
    return (await res.json()).accessToken;
}

async function infisical(token, path, query) {
    const res = await fetch(`${base()}${path}?${new URLSearchParams(query)}`, {
        headers: { authorization: `Bearer ${token}` },
    });
    if (!res.ok) fail(`Infisical ${path} answered ${res.status}.`);
    return res.json();
}

function requireCli() {
    if (spawnSync("infisical", ["--version"]).error) {
        fail(`The Infisical CLI is not installed: https://infisical.com/docs/cli/overview, then \`infisical login --domain ${base()}\`.`);
    }
}

/** Runs the Infisical CLI against the list's project and folder, with a machine token if there is one. */
function cli(args, token, { capture = false } = {}) {
    const out = spawnSync("infisical", [
        ...args, "--path", list.infisical.path, "--projectId", list.infisical.projectId, "--domain", `${base()}/api`, "--silent",
    ], {
        encoding: "utf8",
        // Never inherit stdout: `secrets set` prints a table with the values in it.
        stdio: ["ignore", capture ? "pipe" : "ignore", "inherit"],
        env: token ? { ...process.env, INFISICAL_TOKEN: token } : process.env,
    });
    if (out.status !== 0) fail(`infisical ${args[0]} failed. Logged in? \`infisical login --domain ${base()}\``);
    return out.stdout;
}

/** The names an environment's folder holds, imports included, read through the CLI. */
function storeNames(env, token) {
    const json = cli(["export", "--env", env, "--format", "json"], token, { capture: true });
    return JSON.parse(json || "[]").map((s) => s.key ?? s.secretKey);
}

// ── check ───────────────────────────────────────────────────────────────────────────────────
async function check() {
    const token = await machineToken();
    if (!token) fail("check needs INFISICAL_CLIENT_ID and INFISICAL_CLIENT_SECRET (a viewer identity), or INFISICAL_TOKEN.");
    const env = envOption({ required: false });
    const envs = env ? [env] : list.environments;
    const { projectId, path } = list.infisical;
    let bad = false;
    for (const env of envs) {
        const data = await infisical(token, "/api/v3/secrets/raw", {
            workspaceId: projectId, environment: env, secretPath: path, include_imports: "true",
        });
        const present = [
            ...data.secrets.map((s) => s.secretKey),
            ...(data.imports ?? []).flatMap((i) => i.secrets.map((s) => s.secretKey)),
        ];
        const { missing, extra } = compareStore(list, env, present);
        const { folders } = await infisical(token, "/api/v1/folders", { workspaceId: projectId, environment: env, path });
        if (!missing.length && !extra.length && !folders.length) {
            console.log(`${env}: ${keysFor(list, env).length} keys, as listed.`);
            continue;
        }
        bad = true;
        if (missing.length) console.error(`${env}: missing in Infisical ${path}: ${missing.join(", ")}`);
        if (extra.length) console.error(`${env}: in Infisical ${path} but not given to ${env} by env.keys.json: ${extra.join(", ")}`);
        if (folders.length) console.error(`${env}: folders under ${path} nothing deploys: ${folders.map((f) => f.name).join(", ")}`);
    }
    if (bad) {
        fail("\nSet the missing values in Infisical, or delete the extra ones there; when the list is what's wrong, fix env.keys.json.");
    }
}

// ── pull ────────────────────────────────────────────────────────────────────────────────────
async function pull() {
    const env = opts.env ?? "local";
    if (!list.environments.includes(env) && !env.startsWith("sandbox")) {
        fail(`${env} is not an environment of env.keys.json (${list.environments.join(", ")}), nor a sandbox.`);
    }
    // A person pulls with their own `infisical login`; Atlas's preview with a machine identity.
    const token = await machineToken();
    requireCli();
    const out = cli(["export", "--env", env, "--format", "dotenv"], token, { capture: true });
    const header = `# Written by \`env-keys pull\` from Infisical ${env}:${list.infisical.path}. Change values there, then pull again.\n`;
    for (const file of list.pull.files) {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, header + out, { mode: 0o600 });
        chmodSync(file, 0o600);
    }
    const count = out.split("\n").filter((l) => l.includes("=")).length;
    console.log(`${list.pull.files.join(" and ")} written from ${env} (${count} variables).`);
}

// ── Dokploy ─────────────────────────────────────────────────────────────────────────────────
function dokployApi() {
    const { DOKPLOY_URL: url, DOKPLOY_TOKEN: token } = process.env;
    if (!url || !token) fail(`${command} needs DOKPLOY_URL and DOKPLOY_TOKEN.`);
    const type = opts.type;
    if (!["application", "compose"].includes(type)) fail("--type is application or compose.");
    if (!opts.app) fail(`${command} needs --app (the Dokploy ${type} id).`);
    const idField = type === "compose" ? "composeId" : "applicationId";
    const call = (path, init = {}) => fetch(`${url.replace(/\/+$/, "")}/api/${path}`, {
        ...init, headers: { "x-api-key": token, "content-type": "application/json", ...init.headers },
    });
    return {
        async one() {
            const res = await call(`${type}.one?${new URLSearchParams({ [idField]: opts.app })}`);
            if (!res.ok) fail(`Dokploy ${type}.one answered ${res.status}.`);
            return res.json();
        },
        async save(current, env) {
            // saveEnvironment replaces every field it takes, so the build settings go back as they were.
            const body = type === "compose"
                ? { composeId: opts.app, env, createEnvFile: current.createEnvFile ?? true }
                : {
                    applicationId: opts.app, env,
                    buildArgs: current.buildArgs ?? null,
                    buildSecrets: current.buildSecrets ?? null,
                    createEnvFile: current.createEnvFile ?? true,
                };
            const res = await call(`${type}.saveEnvironment`, { method: "POST", body: JSON.stringify(body) });
            if (!res.ok) fail(`Dokploy ${type}.saveEnvironment answered ${res.status}.`);
        },
    };
}

async function dokploy() {
    if (!list.dokploy) fail("env.keys.json has no \"dokploy\" block: nothing deploys to Dokploy.");
    const env = envOption();
    const service = serviceOption();
    const api = dokployApi();
    const current = await api.one();
    const plan = planDokploy(list, env, current.env, service);
    const where = service ? `${env}/${service}` : env;
    if (plan.added.length) console.log(`added: ${plan.added.join(", ")}`);
    if (plan.removed.length) console.log(`removed: ${plan.removed.join(", ")}`);
    if (plan.blocked.length) {
        const one = plan.blocked.length === 1;
        fail(`Refusing: the app has ${plan.blocked.join(", ")} today and env.keys.json would drop ${one ? "it" : "them"}. ` +
            `Give ${one ? "it" : "them"} to ${env} in the list ("in"), or add the name${one ? "" : "s"} to "retired" once nothing reads ${one ? "it" : "them"}.`);
    }
    const count = keysFor(list, env, service).length;
    if (plan.unchanged) {
        console.log(`${where}: Dokploy env already matches env.keys.json (${count} references).`);
        return;
    }
    if (opts["dry-run"]) {
        console.log(`${where}: would write ${count} references (dry run).`);
        return;
    }
    await api.save(current, plan.next);
    console.log(`${where}: Dokploy env written, ${count} references.`);
}

// ── import ──────────────────────────────────────────────────────────────────────────────────
async function importFromDokploy() {
    if (!list.dokploy) fail("env.keys.json has no \"dokploy\" block: there is no Dokploy env to import.");
    const env = envOption();
    const service = serviceOption();
    requireCli();
    // A person imports with their own `infisical login`: a viewer identity cannot write.
    const current = await dokployApi().one();
    const plan = planImport(list, env, current.env, storeNames(env, null), { service, overwrite: opts.overwrite });
    const where = service ? `${env}/${service}` : env;
    if (plan.present.length) console.log(`already in Infisical, left alone (--overwrite replaces): ${plan.present.join(", ")}`);
    if (plan.references.length) console.log(`references in Dokploy, not values: ${plan.references.join(", ")}`);
    if (plan.absent.length) console.log(`not in this Dokploy app, set them in Infisical: ${plan.absent.join(", ")}`);
    if (plan.notListed.length) console.log(`in Dokploy but not given to ${where} by env.keys.json, not copied: ${plan.notListed.join(", ")}`);
    if (!plan.take.length) {
        console.log(`${where}: nothing to import.`);
        return;
    }
    if (opts["dry-run"]) {
        console.log(`${where}: would import ${plan.take.join(", ")} (dry run).`);
        return;
    }
    const dir = mkdtempSync(join(tmpdir(), "env-keys-"));
    const file = join(dir, "import.env");
    try {
        writeFileSync(file, plan.lines.join("\n") + "\n", { mode: 0o600 });
        cli(["secrets", "set", "--env", env, "--file", file], null);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
    console.log(`${where}: imported ${plan.take.join(", ")} into Infisical ${env}:${list.infisical.path}.`);
}

// ── keys ────────────────────────────────────────────────────────────────────────────────────
function keys() {
    const env = envOption();
    for (const k of keysFor(list, env, opts.service ? serviceOption() : undefined)) console.log(k);
}

const commands = { code, check, pull, dokploy, import: importFromDokploy, keys };
if (!commands[command]) fail(USAGE);
await commands[command]();
