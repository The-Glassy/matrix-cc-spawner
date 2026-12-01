import { inferEngine } from './codex.js';
import { modelSlug } from './commands.js';

/** Effort is cosmetic: strip it when comparing hand identities, including legacy names. */
export function handIdentityName(name: string): string {
  return name.toLowerCase().replace(/^(\[[^\] /]+)\/[^\] ]+(\] )/, '$1$2');
}

export function effortAbbreviation(effort?: string): string {
  if (!effort || effort === 'default') return 'd';
  const abbreviations: Record<string, string> = {
    minimal: 'min', low: 'low', medium: 'med', high: 'h', xhigh: 'xh',
    max: 'max', ultra: 'u', ultracode: 'u',
  };
  const abbreviation = abbreviations[effort];
  if (!abbreviation) throw new Error('bad hand effort');
  return abbreviation;
}

/** Harness label is separate from the model; infer cc/cx unless explicitly selected. */
export function handName(model: string, friendly: string, harness = inferEngine(model) === 'codex' ? 'cx' : 'cc', effort?: string) {
  if (!/^[a-z0-9-]+$/.test(harness) || !/^[A-Za-z0-9-]{1,24}$/.test(friendly)) throw new Error('bad hand name');
  const label = `${harness}-${modelSlug(model)}`;
  const personaName = `[${label}/${effortAbbreviation(effort)}] ${friendly}`;
  const shortName = `${harness}-${friendly.toLowerCase()}`;
  if (personaName.length > 49 || shortName.length > 40 || `${shortName}-bot`.length > 44) throw new Error('hand name too long');
  return { personaName, shortName };
}

/** Display name only: never derive persistent paths from a changed model. */
export function modelDisplayName(entry: { personaName: string; suffix: string; friendlyName?: string; harness?: string; engine?: string; effort?: string }, model: string): string {
  if (entry.friendlyName !== undefined) return handName(model, entry.friendlyName, entry.harness ?? (entry.engine === 'codex' ? 'cx' : 'cc'), entry.effort).personaName;
  const bracket = entry.personaName.match(/^\[[^\]]+\] (.+)$/);
  if (bracket) return handName(model, bracket[1], entry.harness ?? (entry.engine === 'codex' ? 'cx' : 'cc'), entry.effort).personaName;
  return handName(model, entry.suffix, entry.harness ?? (entry.engine === 'codex' ? 'cx' : 'cc'), entry.effort).personaName;
}

/** The reserved `hand:` prefix is case-insensitive; the encoded tmux name is exact. */
const HAND_TARGET_PREFIX = /^hand:/i;

export function isHandTarget(target: string): boolean {
  return HAND_TARGET_PREFIX.test(target);
}

/** Reserved, parser-safe address for imported identities with colliding aliases. */
export function canonicalHandTarget(entry: { tmuxSession: string }): string {
  return 'hand:' + encodeURIComponent(entry.tmuxSession)
    .replace(/[!'()*_.~]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** Localpart of a hand's Matrix user: its tmux name, inside the appservice
 *  namespace (`cc-scout` → @cc-scout; Codex `cx-scout` → @cc-cx-scout). */
export function handLocalpart(tmuxSession: string, prefix = 'cc-'): string {
  const local = tmuxSession.toLowerCase();
  return local.startsWith(prefix) ? local : `${prefix}${local}`;
}

/** The friendly part of a hand's name, as it was given (case kept). */
export function friendlyPart(entry: { personaName: string; suffix: string; friendlyName?: string }): string {
  return entry.friendlyName ?? entry.personaName.match(/^\[[^\]]+\] (.+)$/)?.[1] ?? entry.suffix;
}

/** What Matrix shows: `CC <model> <name>` for Claude, `Codex <name>` for Codex. */
export function matrixDisplayName(entry: { personaName: string; suffix: string; friendlyName?: string; engine?: string; model: string }): string {
  const name = friendlyPart(entry);
  return (entry.engine ?? inferEngine(entry.model)) === 'codex' ? `Codex ${name}` : `CC ${modelSlug(entry.model)} ${name}`;
}
