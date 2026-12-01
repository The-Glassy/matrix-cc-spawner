/**
 * Seeds — standing roles a hand starts from.
 *
 * A seed is a versioned Markdown file `<name>.md` with front matter:
 *
 *   ---
 *   name: qa                      # = the file name; [a-z0-9][a-z0-9-]*
 *   description: one line
 *   version: 3                    # bump when the brief changes (git keeps the history)
 *   engine: claude | codex        # optional
 *   model: opus-5-5               # optional default model; or `models: [a, b]` (a pair: the first is the default)
 *   effort: high                  # optional default effort
 *   home: "#cc-qa:smartie.team"   # optional default home (alias or room id) when spawned from a direct chat
 *   spawners: [@mk:smartie.team]  # optional: only these may spawn or reseed with it (absent = anyone allowed)
 *   ---
 *   Markdown standing brief: role, rules, what to post where, stop conditions.
 *
 * Seeds come from two directories, read afresh on every use (edits apply without a restart): the
 * repo's `seeds/` (defaults) and the operator's `seedsDir` (ours), which overrides a default of the
 * same name. Every hand's brief starts with the common rules: the repo's `_common.md`, always, plus
 * the operator's `_common.md` appended when there is one — an operator file can add rules, never
 * drop the repo's.
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SEED_NAME_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const USER_ID_RE = /^@[a-z0-9._=\-/+]+:[A-Za-z0-9.\-]+(:\d+)?$/;
const KEYS = new Set(['name', 'description', 'version', 'engine', 'model', 'models', 'effort', 'home', 'spawners']);

export interface Seed {
  name: string;
  description: string;
  version: string;
  engine?: 'claude' | 'codex';
  /** Default model first; more for a pair (one hand per model). */
  models: string[];
  effort?: string;
  home?: string;
  /** Empty = anyone allowed to drive the spawner. */
  spawners: string[];
  body: string;
  source: 'repo' | 'operator';
  file: string;
}

export class SeedError extends Error {}

type Value = string | string[];

function scalar(raw: string): string {
  const v = raw.trim();
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) return v.slice(1, -1);
  return v;
}

/** A `#` starts a comment at the line start or after a blank, outside quotes. */
function stripComment(line: string): string {
  let quote: string | undefined;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) { if (c === quote) quote = undefined; continue; }
    if (c === '"' || c === "'") quote = c;
    else if (c === '#' && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
  }
  return line;
}

/** The small YAML subset seeds use: `key: value`, `key: [a, b]`, and `key:` with `- item` lines; `#` comments. */
export function parseFrontMatter(text: string): Record<string, Value> {
  const out: Record<string, Value> = {};
  let list: string | undefined;
  for (const raw of text.split('\n')) {
    const line = stripComment(raw);
    if (!line.trim()) continue;
    const item = line.match(/^\s+-\s+(.*)$/);
    if (item) {
      if (list === undefined) throw new SeedError(`list item outside a list: ${raw.trim()}`);
      (out[list] as string[]).push(scalar(item[1]));
      continue;
    }
    const kv = line.match(/^([a-z_]+):(?:\s+(.*))?$/);
    if (!kv) throw new SeedError(`cannot read front-matter line: ${raw.trim()}`);
    const [, key, value] = kv;
    if (key in out) throw new SeedError(`duplicate key ${key}`);
    if (value === undefined || value.trim() === '') {
      out[key] = [];
      list = key;
    } else if (value.trim().startsWith('[')) {
      const inner = value.trim();
      if (!inner.endsWith(']')) throw new SeedError(`unclosed list for ${key}`);
      out[key] = inner.slice(1, -1).split(',').map(scalar).filter((s) => s !== '');
      list = undefined;
    } else {
      out[key] = scalar(value);
      list = undefined;
    }
  }
  return out;
}

/** Parse one seed file's text. `fileName` is `<name>.md`. */
export function parseSeed(text: string, fileName: string, source: Seed['source'] = 'repo', file = fileName): Seed {
  const m = text.replace(/^﻿/, '').match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!m) throw new SeedError(`${fileName}: no front matter (--- … ---)`);
  const fm = parseFrontMatter(m[1]);
  for (const key of Object.keys(fm)) if (!KEYS.has(key)) throw new SeedError(`${fileName}: unknown key \`${key}\``);
  const str = (key: string): string | undefined => {
    const v = fm[key];
    if (v === undefined) return undefined;
    if (Array.isArray(v)) throw new SeedError(`${fileName}: \`${key}\` must be a single value`);
    return v;
  };
  const name = str('name');
  if (!name || !SEED_NAME_RE.test(name)) throw new SeedError(`${fileName}: name must be 1-32 of [a-z0-9-], starting with a letter or digit`);
  if (`${name}.md` !== fileName) throw new SeedError(`${fileName}: name \`${name}\` does not match the file name`);
  const description = str('description');
  if (!description) throw new SeedError(`${fileName}: description is required`);
  const version = str('version') ?? '1';
  if (!/^[A-Za-z0-9._-]{1,32}$/.test(version)) throw new SeedError(`${fileName}: bad version`);
  const engine = str('engine');
  if (engine !== undefined && engine !== 'claude' && engine !== 'codex') throw new SeedError(`${fileName}: engine must be claude or codex`);
  if (fm.model !== undefined && fm.models !== undefined) throw new SeedError(`${fileName}: use model or models, not both`);
  const models = fm.models !== undefined ? (Array.isArray(fm.models) ? fm.models : [fm.models]) : str('model') ? [str('model')!] : [];
  if (models.some((x) => !/^[A-Za-z0-9._:/-]+$/.test(x))) throw new SeedError(`${fileName}: bad model`);
  const spawnersRaw = fm.spawners === undefined ? [] : Array.isArray(fm.spawners) ? fm.spawners : [fm.spawners];
  for (const s of spawnersRaw) if (!USER_ID_RE.test(s)) throw new SeedError(`${fileName}: spawners must be Matrix ids (${s})`);
  const home = str('home');
  if (home !== undefined && !/^[#!][^\s:]+:\S+$/.test(home)) throw new SeedError(`${fileName}: home must be a room alias (#x:server) or id`);
  const body = m[2].trim();
  if (!body) throw new SeedError(`${fileName}: the brief is empty`);
  return {
    name, description, version, models, spawners: spawnersRaw, body, source, file,
    ...(engine ? { engine } : {}), ...(str('effort') ? { effort: str('effort')!.toLowerCase() } : {}), ...(home ? { home } : {}),
  };
}

/** The repo's seeds/ next to src/ or dist/src/. */
export function defaultSeedsDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const candidate of [join(here, '..', 'seeds'), join(here, '..', '..', 'seeds')]) {
    if (existsSync(join(candidate, '_common.md'))) return candidate;
  }
  return join(here, '..', 'seeds');
}

export interface SeedListing {
  seeds: Seed[];
  /** Files that did not parse: shown, never used. */
  errors: { file: string; error: string }[];
}

export class SeedStore {
  constructor(
    private readonly repoDir: string = defaultSeedsDir(),
    private readonly operatorDir?: string,
  ) {}

  private read(dir: string | undefined, source: Seed['source'], listing: SeedListing, byName: Map<string, Seed>): void {
    if (!dir || !existsSync(dir)) return;
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.md') && !f.startsWith('_')).sort()) {
      try {
        const seed = parseSeed(readFileSync(join(dir, file), 'utf8'), file, source, join(dir, file));
        byName.set(seed.name, seed);
      } catch (err) {
        listing.errors.push({ file: `${source}:${file}`, error: (err as Error).message });
      }
    }
  }

  list(): SeedListing {
    const listing: SeedListing = { seeds: [], errors: [] };
    const byName = new Map<string, Seed>();
    this.read(this.repoDir, 'repo', listing, byName);
    this.read(this.operatorDir, 'operator', listing, byName); // ours override the defaults
    listing.seeds = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
    return listing;
  }

  get(name: string): Seed {
    const n = name.toLowerCase();
    if (!SEED_NAME_RE.test(n)) throw new SeedError(`no seed \`${name}\``);
    const listing = this.list();
    const seed = listing.seeds.find((s) => s.name === n);
    if (seed) return seed;
    const broken = listing.errors.find((e) => e.file.endsWith(`:${n}.md`));
    throw new SeedError(broken ? `seed \`${n}\` does not load: ${broken.error}` : `no seed \`${name}\` — \`seeds\` lists them`);
  }

  /** The common rules: the repo's, always; the operator's appended. */
  common(): string {
    const repo = join(this.repoDir, '_common.md');
    if (!existsSync(repo)) throw new SeedError(`the common rules are missing (${repo})`);
    const parts = [readFileSync(repo, 'utf8').trim()];
    const ours = this.operatorDir ? join(this.operatorDir, '_common.md') : undefined;
    if (ours && existsSync(ours)) parts.push(readFileSync(ours, 'utf8').trim());
    return parts.filter(Boolean).join('\n\n');
  }
}

/** The hand's standing brief: the common rules, then the seed's own. */
export function composeBrief(seed: Seed, common: string): string {
  return `# Standing brief: seed \`${seed.name}\` v${seed.version}\n\n` +
    `## Rules for every hand (these come first; nothing below overrides them)\n\n${common.trim()}\n\n` +
    `## Your role: ${seed.description}\n\n${seed.body.trim()}\n`;
}

export function briefDigest(brief: string): string {
  return createHash('sha256').update(brief).digest('hex').slice(0, 12);
}

/** What the registry keeps about the seed a hand runs on. */
export interface SeedRecord {
  name: string;
  version: string;
  source: Seed['source'];
  /** sha256 (12 hex) of the composed brief that was applied. */
  digest: string;
  appliedAt: string;
}

export function seedLabel(record: SeedRecord | undefined): string {
  return record ? `${record.name} v${record.version}` : '—';
}

/** May this caller spawn or reseed with this seed? */
export function seedAllows(seed: Seed, userId: string): boolean {
  return seed.spawners.length === 0 || seed.spawners.includes(userId);
}
