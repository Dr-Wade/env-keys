// The pure half of env-keys: reading env.keys.json, finding the variables the code reads, comparing
// a store's names with the list, and writing the Dokploy env. No network, no process.env, nothing
// that prints. Every function here takes and returns names, except parseEnvLines and planImport,
// which carry a Dokploy env's lines through to the file `import` hands the Infisical CLI.

export const KEY = /^[A-Z][A-Z0-9_]*$/;

/** Validates env.keys.json and returns it with defaults filled in. Throws on every problem at once. */
export function loadKeyList(json) {
    const list = typeof json === "string" ? JSON.parse(json) : json;
    const problems = [];
    const envs = list.environments ?? [];
    if (!Array.isArray(envs) || envs.length === 0) problems.push("environments: a non-empty list");
    const services = list.services;
    if (services !== undefined && (!Array.isArray(services) || services.length === 0)) {
        problems.push("services: a non-empty list, or left out when one app takes every key");
    }
    for (const [name, spec] of Object.entries(list.keys ?? {})) {
        if (!KEY.test(name)) problems.push(`${name}: not an env var name`);
        if (!Array.isArray(spec.in)) problems.push(`${name}: "in" must be a list of environments`);
        for (const env of spec.in ?? []) if (!envs.includes(env)) problems.push(`${name}: unknown environment ${env}`);
        if (typeof spec.doc !== "string" || !spec.doc.trim()) problems.push(`${name}: "doc" says what it is`);
        if (services) {
            // With services, every key names the apps that get it: a default of "all of them" is how
            // a server secret ends up in the client container.
            if (!Array.isArray(spec.services)) problems.push(`${name}: "services" names the apps that get it (the list declares services)`);
            for (const s of spec.services ?? []) if (!services.includes(s)) problems.push(`${name}: unknown service ${s}`);
        } else if (spec.services !== undefined) {
            problems.push(`${name}: "services" given, but the list declares none`);
        }
    }
    for (const name of Object.keys(list.platform ?? {})) {
        if (list.keys?.[name]) problems.push(`${name}: both a key and a platform variable`);
    }
    for (const name of list.retired ?? []) {
        if (list.keys?.[name]) problems.push(`${name}: both a key and retired`);
    }
    for (const prefix of Object.keys(list.families ?? {})) {
        if (!/^[A-Z][A-Z0-9_]*_$/.test(prefix)) problems.push(`families.${prefix}: a prefix ending in _`);
    }
    if (list.code !== undefined && (!Array.isArray(list.code) || !list.code.every((g) => typeof g === "string"))) {
        problems.push("code: a list of globs");
    }
    if (list.pull?.files !== undefined && (!Array.isArray(list.pull.files) || list.pull.files.length === 0)) {
        problems.push("pull.files: a non-empty list of paths");
    }
    for (const field of ["url", "projectId", "path"]) {
        if (typeof list.infisical?.[field] !== "string" || !list.infisical[field]) problems.push(`infisical.${field}: required`);
    }
    if (list.dokploy !== undefined && !/\{env\}/.test(list.dokploy.provider ?? "")) {
        problems.push("dokploy.provider: a provider name with {env} in it");
    }
    if (problems.length) throw new Error(`env.keys.json:\n  ${problems.join("\n  ")}`);
    return {
        keys: {}, platform: {}, families: {}, retired: [], code: ["**"], ...list,
        pull: { files: [".env"], ...list.pull },
    };
}

/** The keys an environment must hold (for one service, when the list has services), sorted. */
export function keysFor(list, env, service) {
    return Object.keys(list.keys)
        .filter((k) => list.keys[k].in.includes(env))
        .filter((k) => !service || list.keys[k].services.includes(service))
        .sort();
}

/** A glob (`**`, `*`, `?`; a trailing `/` matches everything under it) as an anchored RegExp. */
export function globToRegExp(glob) {
    let src = "";
    const g = glob.endsWith("/") ? `${glob}**` : glob;
    for (let i = 0; i < g.length; i++) {
        const c = g[i];
        if (c === "*" && g[i + 1] === "*") {
            // `**/` also matches no directory at all.
            if (g[i + 2] === "/") { src += "(?:.*/)?"; i += 2; } else { src += ".*"; i += 1; }
        } else if (c === "*") src += "[^/]*";
        else if (c === "?") src += "[^/]";
        else src += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
    return new RegExp(`^${src}$`);
}

// Specs, test helpers and fixtures set their own variables; they never count as the code's reads.
const NOT_CODE = /(\.(spec|test)\.[cm]?[jt]sx?$|(^|\/)(test|tests|__tests__|fixtures|e2e)\/)/;

/** Whether a tracked file is running code or local tooling, whose reads the list must cover. */
export function isCodePath(list, path) {
    if (NOT_CODE.test(path)) return false;
    return list.code.some((g) => globToRegExp(g).test(path));
}

// How the code reads a variable. Each pattern's first group is the name. Best effort by design:
// it catches the common forms, and a name read some other way still has to be in the list for the
// store check and the deploy to carry it.
const READS = [
    /process\.env\.([A-Z][A-Z0-9_]*)\b/g,
    /process\.env\[\s*["'`]([A-Z][A-Z0-9_]*)["'`]\s*\]/g,
    /import\.meta\.env\.([A-Z][A-Z0-9_]*)\b/g,
    /\benv\.([A-Z][A-Z0-9_]*)\b/g,
    /\benv\(\s*["'`]([A-Z][A-Z0-9_]*)["'`]/g,
    /\benv\[\s*["'`]([A-Z][A-Z0-9_]*)["'`]\s*\]/g,
    // A config service (`config.get("X")`, `this.configService.getOrThrow<string>("X")`), not any
    // `.get`: `ORDER.get("MAT")` on a Map is not a variable.
    /\b\w*[cC]onfig\w*\??\.get(?:OrThrow)?(?:<[^>()]*>)?\(\s*["'`]([A-Z][A-Z0-9_]{2,})["'`]/g,
    /\bgetenv\(\s*["'`]([A-Z][A-Z0-9_]*)["'`]/g,
    /\bos\.environ(?:\.get\(|\[)\s*["'`]([A-Z][A-Z0-9_]*)["'`]/g,
];
// A name built at run time, e.g. `PAYMENTS_TOKEN__${slug}`: the family's prefix.
const FAMILY = /["'`]([A-Z][A-Z0-9_]*_)\$\{/g;
// Shell scripts name what they need: `require_env A B C`.
const REQUIRE_ENV = /^\s*require_env((?:\s+[A-Z][A-Z0-9_]*)+)/gm;
// docker-compose and Dockerfile-style interpolation: ${VAR} or ${VAR:-default}.
const COMPOSE = /\$\{([A-Z][A-Z0-9_]*)(?::?[-?][^}]*)?\}/g;

/** The names one file reads, and the families it builds names from. */
export function readsIn(path, text) {
    const names = new Set();
    const families = new Set();
    const add = (re, into, group = 1) => {
        for (const m of text.matchAll(re)) into.add(m[group]);
    };
    if (/\.sh$/.test(path)) {
        for (const m of text.matchAll(REQUIRE_ENV)) for (const n of m[1].trim().split(/\s+/)) names.add(n);
    } else if (/(^|\/)(docker-)?compose[^/]*\.ya?ml$/.test(path)) {
        add(COMPOSE, names);
    } else {
        for (const re of READS) add(re, names);
        add(FAMILY, families);
    }
    return { names, families };
}

/**
 * Compares what the code reads with the list.
 * @param list   the key list
 * @param reads  Map<path, {names, families}> from readsIn
 * @param mentioned  Set of every UPPER_CASE word in the tracked files outside the list itself
 */
export function compareCode(list, reads, mentioned) {
    const known = (n) => list.keys[n] || list.platform[n] || Object.keys(list.families).some((p) => n.startsWith(p));
    const unlisted = new Map(); // name -> first path
    const families = new Map();
    for (const [path, r] of reads) {
        for (const n of r.names) if (!known(n) && !unlisted.has(n)) unlisted.set(n, path);
        for (const p of r.families) if (!list.families[p] && !families.has(p)) families.set(p, path);
    }
    const stale = Object.keys(list.keys).filter((k) => !mentioned.has(k)).sort();
    return {
        unlisted: [...unlisted].sort(([a], [b]) => a.localeCompare(b)),
        families: [...families].sort(([a], [b]) => a.localeCompare(b)),
        stale,
    };
}

/** What a store environment is missing, and what it holds that the list doesn't give it. */
export function compareStore(list, env, present) {
    const want = new Set(keysFor(list, env));
    const have = new Set(present);
    return {
        missing: [...want].filter((k) => !have.has(k)).sort(),
        extra: [...have].filter((k) => !want.has(k)).sort(),
    };
}

/**
 * The lines of a .env text, by name: `name -> the line as written`. The line is kept whole, quotes
 * and all, so `import` hands it on without reinterpreting it. Comments and junk are skipped.
 */
export function parseEnvLines(text) {
    const lines = new Map();
    for (const raw of (text ?? "").split(/\r?\n/)) {
        const line = raw.trim().replace(/^export\s+/, "");
        if (!line || line.startsWith("#")) continue;
        const eq = line.indexOf("=");
        if (eq <= 0) continue;
        const name = line.slice(0, eq).trim();
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) lines.set(name, `${name}=${line.slice(eq + 1)}`);
    }
    return lines;
}

/** The names a .env text sets. Values are read past, never returned. */
export function parseEnvNames(text) {
    return [...parseEnvLines(text).keys()];
}

/** The absolute Infisical folder of the list, `/shop`, or `/` for the root. */
function folderOf(list) {
    return "/" + list.infisical.path.replace(/^\/+|\/+$/g, "");
}

/**
 * The Dokploy env for one environment (and service): one vault reference per key, nothing else. The
 * folder is absolute (`/shop:KEY`), so the reference holds whatever Secret Path the provider is
 * given: a client's provider serves all its repos, each in its own folder.
 */
export function dokployEnv(list, env, service) {
    const provider = list.dokploy.provider.replace("{env}", env);
    const folder = folderOf(list);
    const ref = (k) => (folder === "/" ? k : `${folder}:${k}`);
    return keysFor(list, env, service).map((k) => `${k}=\${{vault.${provider}.${ref(k)}}}`).join("\n") + "\n";
}

/**
 * Whether replacing `currentEnv` with the generated one may go ahead. It refuses to drop a name
 * the list doesn't know (set by hand in Dokploy, say), or an optional key no environment is given,
 * since a dropped variable fails at run time, not at deploy time. A retired name drops, and so does a key the list keeps from this
 * environment or service: both are decisions written in the list.
 */
export function planDokploy(list, env, currentEnv, service) {
    const next = dokployEnv(list, env, service);
    const before = new Set(parseEnvNames(currentEnv));
    const after = new Set(parseEnvNames(next));
    const added = [...after].filter((n) => !before.has(n)).sort();
    const removed = [...before].filter((n) => !after.has(n)).sort();
    // A key set nowhere (`in: []`) is optional: a value for it in Dokploy is one someone set by hand,
    // so dropping it is refused like an unknown name. A key given to other environments or services
    // drops: that is a decision written in the list.
    const blocked = removed.filter((n) => !list.retired.includes(n) && !(list.keys[n]?.in.length > 0));
    return { next, added, removed, blocked, unchanged: next.trim() === (currentEnv ?? "").trim() };
}

// A Dokploy env value that is a reference, not a value: a vault, project or environment variable.
const DOKPLOY_REF = /^\$\{\{\s*(vault|project|environment|shared)\./;

/**
 * What `import` copies from a Dokploy env into the store: the keys the list gives this environment
 * (and service) that the app holds as a literal value. A key the store already has is left alone
 * unless `overwrite`; a reference is not a value and is never copied.
 * @returns {{ lines: string[], take: string[], present: string[], references: string[], absent: string[], notListed: string[] }}
 *   `lines` hold values and go to a file only; every other field is names.
 */
export function planImport(list, env, currentEnv, presentInStore, { service, overwrite = false } = {}) {
    const current = parseEnvLines(currentEnv);
    const want = keysFor(list, env, service);
    const have = new Set(presentInStore);
    const out = { lines: [], take: [], present: [], references: [], absent: [], notListed: [] };
    for (const name of want) {
        const line = current.get(name);
        if (line === undefined) { out.absent.push(name); continue; }
        const value = line.slice(name.length + 1).trim().replace(/^(["'])(.*)\1$/, "$2");
        if (DOKPLOY_REF.test(value)) { out.references.push(name); continue; }
        if (have.has(name) && !overwrite) { out.present.push(name); continue; }
        out.lines.push(line);
        out.take.push(name);
    }
    for (const name of current.keys()) if (!want.includes(name)) out.notListed.push(name);
    out.notListed.sort();
    return out;
}
