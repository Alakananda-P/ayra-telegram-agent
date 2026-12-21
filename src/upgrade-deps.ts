/** Dependency review for publish_bot_upgrade. An upgrade may change package.json and package-lock.json only to add,
 * remove or re-pin libraries: any other package.json change (scripts, engines, type, overrides...) is refused. Every
 * changed package.json entry must be an exact version. Every lock entry must be an exact-version npm registry tarball
 * whose URL matches its own name and version, with a sha512 hash. The owner's Deploy panel lists every lock entry that
 * was added, removed or changed (transitive packages included), so nothing installs that the owner was not shown. */

export class DependencyReviewError extends Error {}

export const DEPENDENCY_FILES = ['package.json', 'package-lock.json'];
const SECTIONS = ['dependencies', 'devDependencies'] as const;
const REGISTRY = 'https://registry.npmjs.org/';
/** Lock entry names: also legacy registry names with capitals (JSONStream). */
const NAME = /^(@[a-zA-Z0-9][a-zA-Z0-9._-]*\/)?[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
/** Exact versions only (1.2.3 or 1.2.3-beta.1): what the owner approves is what gets installed. */
const EXACT = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;
/** More changed lock entries than this is refused: the owner could not review them, and every one must be shown. */
export const MAX_LOCK_CHANGES = 150;
/** The library block must fit on the Deploy panel (Telegram allows 4096 characters for the whole panel). */
export const MAX_BLOCK_CHARS = 3000;
/** New package.json names: npm's rules for new packages (lowercase). */
const NEW_NAME = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;

type Json = Record<string, unknown>;
function parse(text: string | undefined, file: string): Json {
  if (text === undefined) throw new DependencyReviewError(`${file} is missing.`);
  let data: unknown;
  try { data = JSON.parse(text); } catch { throw new DependencyReviewError(`${file} is not valid JSON.`); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new DependencyReviewError(`${file} must be a JSON object.`);
  return data as Json;
}
function section(pkg: Json, key: string): Record<string, string> {
  const value = pkg[key];
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new DependencyReviewError(`package.json ${key} must be an object.`);
  for (const [name, version] of Object.entries(value)) if (typeof version !== 'string') throw new DependencyReviewError(`package.json ${key}.${name} must be a version string.`);
  return value as Record<string, string>;
}
const stable = (value: unknown): string => JSON.stringify(value, (_k, v) => v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b))) : v);

/** "node_modules/a/node_modules/@s/b" → "@s/b"; undefined when the key is not a plain node_modules path. */
export function lockName(where: string): string | undefined {
  const parts = where.split('/');
  const names: string[] = [];
  for (let i = 0; i < parts.length;) {
    if (parts[i] !== 'node_modules') return undefined;
    const scoped = parts[i + 1]?.startsWith('@');
    const name = scoped ? `${parts[i + 1]}/${parts[i + 2] ?? ''}` : parts[i + 1];
    if (!name || !NAME.test(name)) return undefined;
    names.push(name); i += scoped ? 3 : 2;
  }
  return names.at(-1);
}
const tarball = (name: string, version: string) => `${REGISTRY}${name}/-/${name.split('/').pop()}-${version}.tgz`;

// Codex publishes its native binaries as optional aliases of the same registry package.
const CODEX = '@openai/codex', CODEX_VERSION = '0.179.0';
const CODEX_PLATFORMS = {
  'darwin-arm64': 'sha512-JOzMa/uSwC1HH4qnyNtWF9Mr5cwjF1ZEyC+JlahIja13aBw8K1rEKdSJhYSUddG2aprUwlaIPHAtjs8QSQjnMg==',
  'darwin-x64': 'sha512-k0UcN5+YNcOD7MsRSP8mhhKRid82/rRrsIRgEmxRv2rm6pek7rOQVFe7uwWyCLpQPQt+H2xpKC+u1oYSHaNSkQ==',
  'linux-arm64': 'sha512-lC8ru79BqsM45MgS5GD7oRYKucRp7KrKrSPkk9WMecOZPJ2M9HQc/RAHn7kujvevS5UDQG1d+eBAExAvL9jTzg==',
  'linux-x64': 'sha512-4+3scHuHLyLkwveuIEifTvBeNJq+P66Y1S/e/b6DhJ07egobs0yjfLqDt4eLgrKHqGjjZOZGPC7D6ExlGWBMqA==',
  'win32-arm64': 'sha512-qD1noukqopmXQG7PXztLkEGFQGVZGck+AsR5wOgyzHL3nmSHzTkD58IEh1eFwHCOuj4fYcTdLDno6lqc1d51hQ==',
  'win32-x64': 'sha512-+5PWoSzczP4pq5IiBTSSyQme0kbpYBRYqKbpZ8lxkH3InEa93WlHhYEAJ/yWem1zE2/YboHeF4hgoSC8Aj+mdg==',
};
function codexAliases(packages: Record<string, Json>, pkg: Json, file: string): Set<string> {
  const paths = new Set<string>();
  if (section(pkg, 'dependencies')[CODEX] !== CODEX_VERSION) return paths;
  const parent = packages['node_modules/' + CODEX];
  const optional: Json = {};
  for (const [platform, integrity] of Object.entries(CODEX_PLATFORMS)) {
    const [os, cpu] = platform.split('-');
    const name = `${CODEX}-${platform}`, version = `${CODEX_VERSION}-${platform}`, where = 'node_modules/' + name;
    optional[name] = `npm:${CODEX}@${version}`;
    const expected = { name: CODEX, version, resolved: tarball(CODEX, version), integrity, optional: true,
      os: [os], cpu: [cpu], license: 'Apache-2.0', engines: { node: '>=16' } };
    if (stable(packages[where]) !== stable(expected)) throw new DependencyReviewError(`${file} entry ${where} must match the pinned ${CODEX} platform alias.`);
    paths.add(where);
  }
  if (parent?.integrity !== 'sha512-lLH1ba5CW1xIqlyMLUttVB/zL+TZ+z+2BpBIJ0aczOooIhiNA+XgDpPiG9PMh4XwKAxFBwl5bPeyoiICYVRtgA==' || stable(parent.optionalDependencies) !== stable(optional))
    throw new DependencyReviewError(`${file} must match the pinned ${CODEX} integrity and optional dependencies.`);
  return paths;
}

interface Locked { name: string; version: string; entry: Json }
/** Validates a whole lock file and returns its package entries by path. */
function lockPackages(lock: Json, pkg: Json, file: string): Map<string, Locked> {
  if (lock.lockfileVersion !== 3) throw new DependencyReviewError(`${file} must be lockfileVersion 3 (regenerate it with npm install --package-lock-only).`);
  const packages = lock.packages;
  if (!packages || typeof packages !== 'object' || Array.isArray(packages)) throw new DependencyReviewError(`${file} has no packages list.`);
  const rootEntry = (packages as Record<string, unknown>)[''] as Json | undefined;
  if (!rootEntry || typeof rootEntry !== 'object') throw new DependencyReviewError(`${file} has no root package entry.`);
  for (const key of SECTIONS) if (stable(rootEntry[key] ?? {}) !== stable(pkg[key] ?? {})) throw new DependencyReviewError(`${file} ${key} does not match package.json; regenerate the lock file.`);
  for (const key of ['optionalDependencies', 'peerDependencies', 'bundleDependencies', 'bundledDependencies'])
    if (rootEntry[key] !== undefined && stable(rootEntry[key]) !== stable(pkg[key])) throw new DependencyReviewError(`${file} root ${key} does not match package.json.`);
  const aliases = codexAliases(packages as Record<string, Json>, pkg, file);
  const out = new Map<string, Locked>();
  for (const [where, raw] of Object.entries(packages as Record<string, unknown>)) {
    if (!where) continue;
    const entry = raw as Json;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new DependencyReviewError(`${file} entry ${where} is malformed.`);
    const name = lockName(where);
    if (!name) throw new DependencyReviewError(`${file} entry ${where} is not an npm package (local or linked packages are refused).`);
    if (entry.link === true || entry.inBundle === true) throw new DependencyReviewError(`${file} entry ${where} is ${entry.link ? 'a link' : 'bundled inside another package'}; only plain registry packages are allowed.`);
    const registryName = aliases.has(where) ? CODEX : name;
    if (entry.name !== undefined && entry.name !== registryName) throw new DependencyReviewError(`${file} entry ${where} is renamed to "${String(entry.name)}"; package aliases are refused.`);
    const version = entry.version;
    if (typeof version !== 'string' || !EXACT.test(version)) throw new DependencyReviewError(`${file} entry ${where} has no exact version.`);
    if (entry.resolved !== tarball(registryName, version)) throw new DependencyReviewError(`${file} entry ${where} must resolve to ${tarball(registryName, version)} (the npm registry tarball for its own name and version).`);
    if (typeof entry.integrity !== 'string' || !/^sha512-[A-Za-z0-9+/]+=*$/.test(entry.integrity)) throw new DependencyReviewError(`${file} entry ${where} has no sha512 integrity hash.`);
    out.set(where, { name, version, entry });
  }
  // A package.json pin must be the version actually installed at the top level.
  for (const key of SECTIONS) for (const [name, version] of Object.entries(section(pkg, key))) {
    const top = out.get('node_modules/' + name);
    if (!top) throw new DependencyReviewError(`${file} does not install ${name}.`);
    if (EXACT.test(version) && top.version !== version) throw new DependencyReviewError(`${file} installs ${name} ${top.version}, but package.json pins ${version}.`);
  }
  return out;
}

export interface DependencyReview { direct: string[]; installed: string[]; warning: string }

/**
 * Compares package.json and the lock before/after (both as committed text). Returns the panel block (empty when
 * nothing installable changed). Throws DependencyReviewError with an owner-readable reason when not allowed.
 */
export function reviewDependencies(before: { pkg?: string; lock?: string }, after: { pkg?: string; lock?: string }): DependencyReview {
  const oldPkg = parse(before.pkg, 'The current package.json'), newPkg = parse(after.pkg, 'package.json');
  const oldLock = parse(before.lock, 'The current package-lock.json'), newLock = parse(after.lock, 'package-lock.json');
  const others = (pkg: Json) => stable(Object.fromEntries(Object.entries(pkg).filter(([k]) => !(SECTIONS as readonly string[]).includes(k))));
  if (others(oldPkg) !== others(newPkg)) throw new DependencyReviewError('package.json may change only dependencies and devDependencies (scripts, engines and other fields are fixed).');

  const direct: string[] = [];
  for (const key of SECTIONS) {
    const was = section(oldPkg, key), now = section(newPkg, key), label = key === 'dependencies' ? 'runtime' : 'build/test';
    for (const [name, version] of Object.entries(now)) {
      if (was[name] === version) continue;
      if (!NEW_NAME.test(name)) throw new DependencyReviewError(`"${name}" is not a valid npm package name.`);
      if (!EXACT.test(version)) throw new DependencyReviewError(`${name} must be pinned to an exact registry version (got "${version}"); ranges, tags, git, file and URL specs are refused.`);
      direct.push(was[name] === undefined ? `+ ${name} ${version} (new ${label} library)` : `~ ${name} ${was[name]} → ${version} (${label})`);
    }
    for (const name of Object.keys(was)) if (!(name in now)) direct.push(`- ${name} (removed ${label} library)`);
  }

  const now = lockPackages(newLock, newPkg, 'package-lock.json');
  // The current lock is the repository's own; it is read leniently (only to diff), never re-validated.
  const oldPackages = (oldLock.packages && typeof oldLock.packages === 'object' ? oldLock.packages : {}) as Record<string, Json>;
  const installed: string[] = [];
  const at = (where: string, p: { name: string; version: string }) => `${p.name}@${p.version}${where !== 'node_modules/' + p.name ? ` (in ${lockName(where.slice(0, where.lastIndexOf('/node_modules/'))) ?? '?'})` : ''}`;
  for (const [where, p] of now) {
    const old = oldPackages[where];
    if (!old) installed.push('+ ' + at(where, p));
    else if (stable(old) !== stable(p.entry)) {
      const how = old.version !== p.version ? `was ${typeof old.version === 'string' ? old.version : '?'}` : old.resolved !== p.entry.resolved || old.integrity !== p.entry.integrity ? 'different tarball' : 'dependencies/metadata changed';
      installed.push(`~ ${at(where, p)} (${how})`);
    }
  }
  for (const where of Object.keys(oldPackages)) if (where && !now.has(where)) installed.push(`- ${lockName(where) ?? where}`);
  // Sorted by the host, never in the agent-chosen lock order; every line is shown or the change is refused.
  installed.sort((a, b) => a.slice(2).localeCompare(b.slice(2)) || a.localeCompare(b));
  if (installed.length > MAX_LOCK_CHANGES) throw new DependencyReviewError(`The lock file changes ${installed.length} packages; at most ${MAX_LOCK_CHANGES} can be shown for review. Split the change into smaller upgrades.`);

  if (!direct.length && !installed.length) return { direct, installed, warning: '' };
  const count = (sign: string) => installed.filter(l => l.startsWith(sign)).length;
  const warning = '⚠️ LIBRARY CHANGES (checked by the host, not written by the agent)\n'
    + (direct.length ? `package.json:\n${direct.map(l => '• ' + l).join('\n')}\n` : 'package.json: no direct library change\n')
    + `Installed packages (all ${installed.length} listed): ${count('+')} added, ${count('~')} changed, ${count('-')} removed\n${installed.join('\n')}\n`
    + 'Each is the registry.npmjs.org tarball of that exact name and version (sha512-checked); install scripts stay off. This proves where the code comes from, not that it is safe: check the names. It runs inside the bot, and build/test libraries also run while the bot is built.';
  if (warning.length > MAX_BLOCK_CHARS) throw new DependencyReviewError(`The library list is ${warning.length} characters, too long for the Deploy panel (limit ${MAX_BLOCK_CHARS}). Split the change into smaller upgrades.`);
  return { direct, installed, warning };
}
