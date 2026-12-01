import { roomLink } from './matrix.js';
import type { BotEntry, Registry } from './registry.js';

/**
 * One physical line, with registry text unable to introduce Markdown or
 * mentions. Numeric character references render as the character in Matrix
 * HTML (matrix-mcp's Markdown renderer decodes entities) and contain no
 * delimiter, so they neutralize table pipes, code spans, emphasis, links,
 * Matrix ids (no accidental pills) and URLs.
 */
const LIST_SIGNIFICANT = /[\\`*_{}\[\]()<>#!|~$&:@]/g;
export function listText(value: string): string {
  return value.replace(/[\s\p{Cc}]+/gu, ' ').replace(LIST_SIGNIFICANT, c => `&#${c.charCodeAt(0)};`);
}

/** Generated command targets are `[A-Za-z0-9%:-]`; anything else is shown as text. */
export function listCode(value: string): string {
  return /^[A-Za-z0-9%:-]+$/.test(value) ? `\`${value}\`` : listText(value);
}

/** The home room as a matrix.to link (Element shows it as a room pill). */
export function listHome(e: Pick<BotEntry, 'roomId' | 'roomName'>): string {
  if (!e.roomId) return 'home unknown';
  const label = listText(e.roomName || e.roomId);
  return `[${label}](${roomLink(e.roomId)})`;
}

export function relativeActivity(timestamp: string | undefined, now = Date.now()): string {
  const time = timestamp ? Date.parse(timestamp) : NaN;
  if (!Number.isFinite(time)) return 'activity unknown';
  const seconds = Math.max(0, Math.floor((now - time) / 1000));
  if (seconds < 60) return 'just now';
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} h ago`;
  return `${Math.floor(seconds / 86400)} d ago`;
}

/** Relative first; past the first hour the absolute UTC minute follows. */
export function listActivity(timestamp: string | undefined, now = Date.now()): string {
  const relative = relativeActivity(timestamp, now);
  const time = timestamp ? Date.parse(timestamp) : NaN;
  if (!Number.isFinite(time) || now - time < 3600_000) return relative;
  return `${relative} (${new Date(time).toISOString().slice(0, 16).replace('T', ' ')} UTC)`;
}

export function listIdentity(e: BotEntry, registry: Registry): string {
  const name = e.friendlyName || e.suffix || e.personaName || e.tmuxSession;
  // Check all hands: filters and aliases can hide collisions from the list.
  const uniqueTarget = registry.commandTarget(e);
  const target = uniqueTarget === name ? '' : ` (${listCode(uniqueTarget)})`;
  return `**${listText(name)}**${target}`;
}

/** Blank lines on both sides keep the table a block of its own (Element renders Matrix HTML tables). */
export function listTable(stopped: boolean, rows: string[][]): string {
  const columns = ['Hand', 'Model', 'Seed', 'Home', ...(stopped ? ['Size'] : []), 'Activity', 'Creator'];
  return `\n| ${columns.join(' | ')} |\n| ${columns.map(() => '---').join(' | ')} |\n` +
    rows.map(row => `| ${row.join(' | ')} |`).join('\n') + '\n\n';
}
