/**
 * Matrix control surface — the spawner's own matrix-mcp session delivers
 * every joined room's new messages (decrypted) here.
 *
 * What counts as a command:
 *  - a room message that STARTS with a mention of the spawner — a pill
 *    (`<a href="https://matrix.to/#/@cc-spawner:…">`) or its name/id as the
 *    first word — and, when the client sent intentional mentions, lists the
 *    spawner in them ("… stop scout … @spawner" mid-sentence, or a quote,
 *    must not run anything);
 *  - any message in a direct chat with the spawner.
 * The spawner joins rooms only on an invitation from an allowed user
 * (matrix-mcp's MATRIX_MCPL_INVITE_FROM); auth additionally requires
 * allowedRooms (`"*"` = all of them).
 *
 * Offline commands are never executed (upstream semantics): matrix-mcp
 * delivers once what arrived while it was down; anything older than the
 * current connection is answered with at most one notice per room.
 */
import type { ActionResult, SpawnerActions } from './actions.js';
import type { Invoker, Where } from './auth.js';
import { roomAllowed } from './auth.js';
import { parseCommand } from './commands.js';
import { isResident, type SpawnerConfig } from './config.js';
import type { IncomingMessage } from './mcpl-client.js';
import type { Notifier } from './notifier.js';
import { BotChain, quietNotice } from './bot-chain.js';

const log = (msg: string) => console.log(`${new Date().toISOString()} [control] ${msg}`);

export interface SpawnerIdentity {
  userId: string;
  displayName: string;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The HTML of a message without the quoted part of a reply. */
export function stripReplyHtml(html: string): string {
  return html.replace(/^\s*<mx-reply>[\s\S]*?<\/mx-reply>/i, '');
}

/** The ways a message's text can begin with a mention of `me`. */
function leadingName(me: SpawnerIdentity): RegExp {
  const local = me.userId.slice(1, me.userId.indexOf(':'));
  const ids = [me.userId, `@${local}`, local].map(escapeRe);
  // An id, then the end or a separator ("@cc-spawner list"); a display name —
  // which can be the start of another one ("CC Spawner Two") — only as a
  // pill's text, followed by ':' or ',' ("CC Spawner: list").
  return new RegExp(`^(?:(?:${ids.join('|')})(?=$|[\\s:,])|${escapeRe(me.displayName)}(?=$|[:,]))[\\s:,]*`, 'i');
}

/** Does this message start — at its very first character — with a mention of me? */
export function startsWithMention(m: Pick<IncomingMessage, 'body' | 'formattedBody' | 'mentionedUserIds'>, me: SpawnerIdentity): boolean {
  // A client with intentional mentions says whom it addresses; a pill alone is not that.
  if (m.mentionedUserIds !== undefined && !m.mentionedUserIds.includes(me.userId)) return false;
  if (m.formattedBody !== undefined) {
    const html = stripReplyHtml(m.formattedBody).replace(/^<p>/i, '');
    const href = new RegExp(`^<a href="https://matrix\\.to/#/(?:${escapeRe(me.userId)}|${escapeRe(encodeURIComponent(me.userId))})"`, 'i');
    if (href.test(html)) return true;
    // Code, a quote or any other markup first is not a command.
    if (html.startsWith('<') || html !== html.trimStart()) return false;
  }
  return m.body === m.body.trimStart() && leadingName(me).test(m.body);
}

/** The command text: the message without its leading mention of me. */
export function stripLeadingMention(body: string, me: SpawnerIdentity): string {
  return body.trim().replace(leadingName(me), '').trim();
}

/**
 * Pills of hands render as their display names ("stop CC opus-5-5 scout");
 * put their Matrix ids back, so a command names one token.
 */
export function normalizeMentions(body: string, mentioned: string[] | undefined, nameOf: (userId: string) => string | undefined): string {
  let out = body;
  for (const id of mentioned ?? []) {
    const name = nameOf(id);
    if (name && name !== id) out = out.replace(new RegExp(`(^|\\s)${escapeRe(name)}(?=$|[\\s:,])`, 'g'), `$1${id}`);
  }
  return out;
}

/** Remember which rooms already had a "not listening" notice in this burst. */
const STALE_GRACE_MS = 2_000;
const MAX_STALE_NOTICES = 10;

export class MatrixControl {
  /** Command intake runs strictly in arrival order, so "spawn" then "stop"
   *  can never execute as "stop" then "spawn". */
  private intake: Promise<void> = Promise.resolve();
  private stale = new Map<string, { count: number; where: Where }>();
  private staleTimer?: NodeJS.Timeout;
  private staleNotices = 0;
  private readonly chain: BotChain;

  constructor(
    private readonly me: SpawnerIdentity,
    private readonly actions: SpawnerActions,
    private readonly notifier: Notifier,
    private readonly config: SpawnerConfig,
    /** When the current Matrix connection came up (messages before it arrived while not listening). */
    private readonly listeningSince: () => number,
    private readonly roomName: (roomId: string) => string | undefined,
    private readonly handName: (userId: string) => string | undefined,
    private readonly wake?: { onMessage(m: IncomingMessage): void },
  ) {
    this.chain = new BotChain(config.botChainLimit ?? 0, (u) => u === me.userId || isResident(config, u));
  }

  get name(): string {
    return this.me.displayName;
  }

  get userId(): string {
    return this.me.userId;
  }

  /** A batch from matrix-mcp, in server order. */
  onIncoming(messages: IncomingMessage[]): void {
    for (const m of messages) {
      if (m.sender === this.me.userId) continue;
      const chain = this.chain.note(m.roomId, m.sender);
      if (chain === 'just-paused') void this.notifier.reply(this.whereOf(m), quietNotice(this.config.botChainLimit ?? 0), []);
      if (chain !== 'ok') {
        // Past the bot-to-bot cap: no Codex wake, no bot command, until a person writes.
        if (this.actions.isHand(m.sender)) this.actions.noteActivity(m.sender, 'message', m.timestampMs);
        continue;
      }
      this.wake?.onMessage(m);
      if (this.actions.isHand(m.sender)) this.actions.noteActivity(m.sender, 'message', m.timestampMs);
      this.intake = this.intake
        .then(() => this.onMessage(m))
        .catch((err) => log(`message ${m.messageId}: ${(err as Error).stack ?? err}`));
    }
  }

  /** Wait for every queued command (tests, shutdown). */
  drain(): Promise<void> {
    return this.intake;
  }

  isCommand(m: IncomingMessage): boolean {
    if (m.sender === this.me.userId || m.editOf !== undefined || m.undecryptable) return false;
    if (m.isPrivate) return m.body.trim() !== '';
    return startsWithMention(m, this.me);
  }

  whereOf(m: IncomingMessage): Where {
    if (m.isPrivate) return { kind: 'dm', roomId: m.roomId, userIds: [m.sender] };
    return { kind: 'room', roomId: m.roomId, roomName: this.roomName(m.roomId) ?? m.roomId, ...(m.threadId ? { threadId: m.threadId } : {}) };
  }

  private async onMessage(m: IncomingMessage): Promise<void> {
    if (m.undecryptable && m.isPrivate) {
      log(`undecryptable message ${m.messageId} in a direct chat from ${m.sender}`);
      return;
    }
    if (!this.isCommand(m)) return;
    const raw = m.isPrivate ? m.body.trim() : stripLeadingMention(m.body, this.me);
    const body = normalizeMentions(raw, m.mentionedUserIds?.filter((u) => u !== this.me.userId), this.handName);
    const cmd = parseCommand(body);
    const invoker: Invoker = { userId: m.sender, name: m.senderName, kind: isResident(this.config, m.sender) ? 'resident' : 'user' };
    const where = this.whereOf(m);

    if (m.timestampMs < this.listeningSince() - STALE_GRACE_MS) {
      if (cmd.kind === 'spawn' || cmd.kind === 'stop') this.noteStale(where);
      return;
    }
    // Loop guard: an agent that merely mentions the spawner (thanks, chatter, an
    // unknown first word, nothing at all) gets no reply. A real attempt does —
    // `help`, and a known command that was rejected (bad model, effort, name…),
    // so an agent can correct itself.
    const chatter = cmd.kind === 'help' && (cmd.unknownVerb || body.trim() === '');
    if (invoker.kind === 'resident' && chatter && this.config.ignoreAgentChatter) {
      log(`ignoring non-command mention from agent ${invoker.userId}: ${JSON.stringify(body.slice(0, 120))}`);
      return;
    }
    let result: ActionResult;
    try {
      result = await this.actions.run({ cmd, body, where, invoker, messageId: m.timestampMs });
    } catch (err) {
      // Never leave a command unanswered: the asker sees the failure, the log the stack.
      log(`command failed (message ${m.messageId}): ${(err as Error).stack ?? err}`);
      const why = String((err as Error).message ?? err).split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 2).join(' — ');
      result = { content: `⚠️ That failed: ${why.slice(0, 300)}` };
    }
    if (result.private && where.kind === 'room') {
      await this.notifier.dm([m.sender], result.content);
      await this.notifier.reply(where, `${m.sender} 📬 sent you a direct message.`, [m.sender]);
      return;
    }
    if (where.kind === 'room') await this.notifier.reply(where, `${m.sender} ${result.content}`, [m.sender]);
    else await this.notifier.reply(where, result.content, []);
    // The spawner is a bot too: its reply counts toward the room's bot-to-bot chain.
    this.chain.note(m.roomId, this.me.userId);
  }

  /** Commands that arrived while the spawner was not listening: never run stale
   *  spawns/stops; one notice per room, a bounded number per restart. */
  private noteStale(where: Where): void {
    if (where.kind === 'room' && !roomAllowed(where.roomId, this.config)) return;
    const batch = this.stale.get(where.roomId);
    if (batch) batch.count += 1;
    else this.stale.set(where.roomId, { count: 1, where });
    clearTimeout(this.staleTimer);
    this.staleTimer = setTimeout(() => void this.flushStale(), STALE_GRACE_MS);
  }

  private async flushStale(): Promise<void> {
    const batches = [...this.stale.values()];
    this.stale.clear();
    for (const { count, where } of batches) {
      if (this.staleNotices++ >= MAX_STALE_NOTICES) break;
      const noun = count === 1 ? 'a command' : `${count} commands`;
      await this.notifier.reply(where, `I wasn't listening when ${noun} arrived here — I ignored ${count === 1 ? 'it' : 'them'}. Re-issue anything still wanted.`);
    }
  }
}
