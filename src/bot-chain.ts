/**
 * A cap on bot-to-bot conversations (owner, 2.12): bots — Claude and Codex hands, the other agents,
 * the spawner itself — may talk to each other, but after `limit` consecutive bot messages in a room
 * with no person writing, the bots go quiet there: each hand's matrix-mcp stops waking on bot
 * messages (MATRIX_MCPL_BOT_CHAIN_LIMIT), the spawner queues no Codex wake and runs no bot command,
 * and posts one line asking a person to continue. A person's message resets it.
 */
export type ChainState = 'ok' | 'paused' | 'just-paused';

export class BotChain {
  private readonly counts = new Map<string, number>();
  private readonly notified = new Set<string>();

  constructor(
    private readonly limit: number,
    private readonly isBot: (userId: string) => boolean,
  ) {}

  /** Count one message in a room; what it means for this message. */
  note(roomId: string, sender: string): ChainState {
    if (!this.isBot(sender)) {
      this.counts.set(roomId, 0);
      this.notified.delete(roomId);
      return 'ok';
    }
    const count = (this.counts.get(roomId) ?? 0) + 1;
    this.counts.set(roomId, count);
    if (!this.limit || count <= this.limit) return 'ok';
    if (this.notified.has(roomId)) return 'paused';
    this.notified.add(roomId);
    return 'just-paused';
  }
}

export const quietNotice = (limit: number): string =>
  `🔇 ${limit} bot messages in a row here without a person — the bots stay quiet in this room until someone writes here.`;
