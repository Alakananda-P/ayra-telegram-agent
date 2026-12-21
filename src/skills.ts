import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, rename, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';

/** Plugin name the CLI prefixes to every owner skill ("myra:<skill>"). */
export const SKILL_PLUGIN_NAME = 'myra';
const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_SKILL_BYTES = 256 * 1024;
const MAX_DESCRIPTION = 1024;
/** Older generated versions stay this long, so a running query never loses a skill it already listed. */
const KEEP_OLD_VERSIONS_MS = 6 * 60 * 60_000;

export interface SkillPlugin { path: string; names: string[] }
interface Source { name: string; dir: string; origin: 'global' | 'project'; frontmatter: { name: string; description: string }; body: string; extras: string[] }

/**
 * Reads only `name` and `description` from SKILL.md frontmatter. Everything else
 * (hooks, allowed-tools, model, context, agent, ...) is ignored, so a skill file
 * cannot add hooks or tool permissions. Returns undefined without frontmatter.
 */
export function parseSkillFile(text: string): { fields: Record<string, string>; body: string } | undefined {
  const match = /^﻿?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!match) return undefined;
  const fields: Record<string, string> = {};
  const lines = match[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const field = /^([A-Za-z][\w-]*)[ \t]*:(.*)$/.exec(lines[i]);
    if (!field) continue;
    const key = field[1].toLowerCase(); let value = field[2].trim();
    // Indented lines that follow belong to this key (block scalar or folded plain text).
    const more: string[] = [];
    while (i + 1 < lines.length && (/^[ \t]+\S/.test(lines[i + 1]) || (lines[i + 1].trim() === '' && i + 2 < lines.length && /^[ \t]+\S/.test(lines[i + 2])))) more.push(lines[++i]);
    if (key !== 'name' && key !== 'description') continue;
    if (/^[|>][+-]?$/.test(value)) {
      const indent = Math.min(...more.filter(l => l.trim()).map(l => /^[ \t]*/.exec(l)![0].length));
      const block = more.map(l => l.slice(indent));
      value = value.startsWith('|') ? block.join('\n') : block.join(' ').replace(/\s+/g, ' ');
    } else {
      if (more.length) value = [value, ...more.map(l => l.trim())].join(' ');
      value = unquote(value.trim());
    }
    fields[key] = value.trim();
  }
  return { fields, body: text.slice(match[0].length) };
}

function unquote(value: string): string {
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    try { return JSON.parse(value) as string; } catch { return value.slice(1, -1); }
  }
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1).replaceAll("''", "'");
  return value.replace(/\s+#.*$/, '');
}

/** The SKILL.md written into the generated plugin: only name and description, body unchanged. */
export function sanitizedSkill(name: string, description: string, body: string): string {
  return `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n${body}`;
}

async function readSkills(root: string, origin: Source['origin'], warn: (text: string) => void): Promise<Source[]> {
  let entries: string[];
  try { entries = await readdir(root); }
  catch (error) { if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) warn(`Skills: ${origin} skill folder could not be read; skipped.`); return []; }
  const found: Source[] = [];
  for (const name of entries.sort()) {
    const dir = path.join(root, name);
    const info = await stat(dir).catch(() => undefined);
    if (!info?.isDirectory()) continue;
    const label = JSON.stringify(name.slice(0, 80));
    if (!NAME.test(name)) { warn(`Skills: ${origin} skill ${label} skipped: name must match ${NAME.source}.`); continue; }
    const file = path.join(dir, 'SKILL.md');
    const meta = await stat(file).catch(() => undefined);
    if (!meta?.isFile()) { warn(`Skills: ${origin} skill ${label} skipped: no SKILL.md.`); continue; }
    if (meta.size > MAX_SKILL_BYTES) { warn(`Skills: ${origin} skill ${label} skipped: SKILL.md is larger than 256 KB.`); continue; }
    const parsed = parseSkillFile(await readFile(file, 'utf8'));
    const description = parsed?.fields.description?.replace(/[\p{Cc}]/gu, ' ').trim();
    if (!parsed || !description) { warn(`Skills: ${origin} skill ${label} skipped: SKILL.md has no description.`); continue; }
    const extras = (await readdir(dir)).filter(entry => entry !== 'SKILL.md').sort();
    found.push({ name, dir, origin, frontmatter: { name, description: description.slice(0, MAX_DESCRIPTION) }, body: parsed.body, extras });
  }
  return found;
}

/**
 * Builds a skills-only local plugin from <dataDir>/skills and <cwd>/.claude/skills
 * (a project skill can only add new names; owner skills win a clash). The plugin root holds only .claude-plugin/
 * and skills/; never hooks, agents, commands or MCP config. Each version is built
 * in a temporary folder and renamed into place under a content hash, so parallel
 * queries never see a half-written plugin. Returns undefined when no skill is valid.
 */
export async function buildSkillPlugin(dataDir: string, cwd: string, warn: (text: string) => void = text => console.warn(text)): Promise<SkillPlugin | undefined> {
  const chosen = new Map<string, Source>();
  for (const source of [...await readSkills(path.join(dataDir, 'skills'), 'global', warn), ...await readSkills(path.join(cwd, '.claude', 'skills'), 'project', warn)]) {
    // Fix 5: a project skill may add a new name but never replace an owner (global) skill.
    if (source.origin === 'project' && chosen.has(source.name)) { warn(`Skills: project skill ${JSON.stringify(source.name)} skipped: an owner skill has that name.`); continue; }
    chosen.set(source.name, source);
  }
  if (!chosen.size) return undefined;
  const skills = [...chosen.values()].sort((a, b) => a.name.localeCompare(b.name));
  const manifest = JSON.stringify({ name: SKILL_PLUGIN_NAME, version: '1.0.0', description: 'Owner skills' }, null, 2) + '\n';
  const files = skills.map(s => ({ ...s, text: sanitizedSkill(s.name, s.frontmatter.description, s.body) }));
  const digest = createHash('sha256').update(manifest);
  for (const s of files) digest.update('\0' + s.name + '\0' + s.text + '\0' + s.extras.map(e => e + '\0' + path.join(s.dir, e)).join('\0'));
  const base = path.join(dataDir, 'bot', 'skill-plugin', createHash('sha256').update(path.resolve(cwd)).digest('hex').slice(0, 12));
  const version = digest.digest('hex').slice(0, 16);
  const target = path.join(base, version);
  const names = skills.map(s => s.name);
  await mkdir(base, { recursive: true, mode: 0o700 });
  if (await stat(path.join(target, '.claude-plugin', 'plugin.json')).then(() => true, () => false)) {
    const now = new Date(); await utimes(target, now, now).catch(() => {});
  } else {
    const temp = path.join(base, `.tmp-${version}-${process.pid}-${randomUUID().slice(0, 8)}`);
    try {
      await mkdir(path.join(temp, '.claude-plugin'), { recursive: true, mode: 0o700 });
      await writeFile(path.join(temp, '.claude-plugin', 'plugin.json'), manifest, { mode: 0o600 });
      for (const s of files) {
        const dir = path.join(temp, 'skills', s.name);
        await mkdir(dir, { recursive: true, mode: 0o700 });
        await writeFile(path.join(dir, 'SKILL.md'), s.text, { mode: 0o600 });
        // Assets stay where they are; the generated skill links to them.
        for (const entry of s.extras) await symlink(path.join(s.dir, entry), path.join(dir, entry));
      }
      await rename(temp, target);
    } catch (error) {
      await rm(temp, { recursive: true, force: true }).catch(() => {});
      // Another query built the same version first: use it.
      if (!await stat(path.join(target, '.claude-plugin', 'plugin.json')).then(() => true, () => false)) throw error;
    }
  }
  await pruneVersions(base, version);
  return { path: target, names };
}

async function pruneVersions(base: string, keep: string): Promise<void> {
  const cutoff = Date.now() - KEEP_OLD_VERSIONS_MS;
  for (const entry of await readdir(base).catch(() => [] as string[])) {
    if (entry === keep) continue;
    const full = path.join(base, entry);
    const info = await lstat(full).catch(() => undefined);
    if (info && info.mtimeMs < (entry.startsWith('.tmp-') ? Date.now() - 60 * 60_000 : cutoff)) await rm(full, { recursive: true, force: true }).catch(() => {});
  }
}
