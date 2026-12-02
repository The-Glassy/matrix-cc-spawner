/**
 * Posting into Matrix as the spawner. Every failure is logged and swallowed:
 * a notice that could not be posted must never break a sweep or a command.
 *
 * A post is identified by its server timestamp (origin_server_ts, ms): Matrix
 * event ids carry no order, and upstream used the (rising) Zulip message id
 * only for two things — "it was posted" and "this answer was written after
 * that post". The server's clock orders both sides of that comparison.
 */
import type { Where } from './auth.js';
import type { BotEntry } from './registry.js';
import { applyTerms, DEFAULT_TERMS, type Terms } from './terms.js';

const log = (msg: string) => console.log(`${new Date().toISOString()} [notify] ${msg}`);

/** One message's text budget. Matrix allows 64 KiB per event; HTML roughly
 *  doubles Markdown, and the encrypted envelope adds a third. */
export const MESSAGE_BUDGET = 9500;

export interface Notifier {
  /** Post in a hand's home room. Returns the post's server time (ms). */
  postHome(entry: Pick<BotEntry, 'roomId' | 'roomName'>, content: string): Promise<number | undefined>;
  /** Reply where a command came from (in its thread, if it had one). */
  reply(where: Where, content: string, mentions?: string[]): Promise<void>;
  /** A direct chat with these people (created on first use). */
  dm(userIds: string[], content: string): Promise<void>;
}

/** Split on line boundaries under the budget; never empty. Never splits inside
 *  a fenced code block without closing and reopening it. */
export function splitContent(content: string, limit = MESSAGE_BUDGET): string[] {
  if (content.length <= limit) return [content.length > 0 ? content : '(empty)'];
  const out: string[] = [];
  let current = '';
  for (const line of content.split('\n')) {
    const candidate = current.length === 0 ? line : `${current}\n${line}`;
    if (candidate.length <= limit) {
      current = candidate;
      continue;
    }
    if (current) out.push(current);
    let rest = line;
    while (rest.length > limit) {
      out.push(rest.slice(0, limit));
      rest = rest.slice(limit);
    }
    current = rest;
  }
  if (current) out.push(current);
  return out.length > 0 ? out : ['(empty)'];
}

/** What the notifier needs from the Matrix session (McplLink + MatrixApi). */
export interface MatrixSender {
  /** Send Markdown into a room (thread optional); the event id. */
  send(roomId: string, body: string, opts?: { threadId?: string; mentions?: string[] }): Promise<string>;
  /** Server time of an event we sent (undefined when it cannot be read). */
  serverTime(roomId: string, eventId: string): Promise<number | undefined>;
  /** The direct chat with one person (created and reused by matrix-mcp). */
  directRoom(userId: string): Promise<string>;
}

/** Mentions in a text: the Matrix ids it names (matrix-mcp renders them as pills). */
export function mentionedIds(text: string): string[] {
  return [...new Set(text.match(/@[a-z0-9._=\-/+]+:[A-Za-z0-9.\-]+(?::\d+)?/g) ?? [])];
}

export class MatrixNotifier implements Notifier {
  constructor(
    private readonly matrix: MatrixSender,
    /** The word people see for a hand (terms.ts); every post goes through it. */
    private readonly terms: Terms = DEFAULT_TERMS,
  ) {}

  private async post(roomId: string, content: string, threadId?: string, mentions?: string[]): Promise<number | undefined> {
    let first: number | undefined;
    for (const chunk of splitContent(applyTerms(content, this.terms))) {
      try {
        // Intentional mentions only: an empty list tells every client (and every
        // hand's matrix-mcp) that nobody is addressed — a hand's name in a notice
        // must not wake it.
        const eventId = await this.matrix.send(roomId, chunk, { threadId, mentions: mentions ?? [] });
        first ??= (await this.matrix.serverTime(roomId, eventId).catch(() => undefined)) ?? Date.now();
      } catch (err) {
        log(`post to ${roomId} failed: ${(err as Error).message}`);
        return undefined;
      }
    }
    return first;
  }

  async postHome(entry: Pick<BotEntry, 'roomId' | 'roomName'>, content: string): Promise<number | undefined> {
    return this.post(entry.roomId, content);
  }

  async reply(where: Where, content: string, mentions?: string[]): Promise<void> {
    await this.post(where.roomId, content, where.kind === 'room' ? where.threadId : undefined, mentions);
  }

  async dm(userIds: string[], content: string): Promise<void> {
    for (const userId of userIds) {
      try {
        await this.post(await this.matrix.directRoom(userId), content, undefined, []);
      } catch (err) {
        log(`DM to ${userId} failed: ${(err as Error).message}`);
      }
    }
  }
}
