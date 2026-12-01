/**
 * The spawner's own Matrix session: our matrix-mcp (The-Glassy/matrix-mcp) as a
 * child process, spoken to as a minimal MCPL 0.5 host over stdio.
 *
 * Why not a Matrix SDK here: rooms are end-to-end encrypted by default. matrix-mcp
 * already is a device that decrypts, encrypts, cross-signs itself and accepts
 * invitations only from configured users — the same code the hands (and Glassy)
 * run. The spawner gets every joined room's new messages as `channels/incoming`
 * (decrypted, with the raw body, HTML and intentional mentions in the metadata:
 * MATRIX_MCPL_RAW_CONTENT=1) and sends with the `matrix_send_message` tool,
 * which renders Markdown to HTML and encrypts.
 *
 * A child that dies is restarted with backoff; matrix-mcp delivers once what
 * came in while it was down (its sync token is saved after delivery).
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';

const log = (msg: string) => console.log(`${new Date().toISOString()} [mcpl] ${msg}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export const GRANT = ['tools', 'channels.register', 'channels.publish', 'channels.incoming', 'channels.lifecycle', 'channels.typing'];

export interface ChannelInfo {
  id: string;
  roomId: string;
  label: string;
  /** 'dm' for a direct chat. */
  kind?: string;
}

/** One message from matrix-mcp (`channels/incoming`), with what the spawner reads. */
export interface IncomingMessage {
  channelId: string;
  messageId: string;
  roomId: string;
  sender: string;
  senderName: string;
  /** The message's own text (reply fallback stripped); '' when undecryptable. */
  body: string;
  formattedBody?: string;
  /** m.mentions.user_ids; undefined when the client sent no intentional mentions. */
  mentionedUserIds?: string[];
  timestampMs: number;
  isPrivate: boolean;
  threadId?: string;
  replyToMessageId?: string;
  /** An edit of an earlier message: never a new command. */
  editOf?: string;
  /** Delivered without a readable body (no room key within matrix-mcp's grace period). */
  undecryptable: boolean;
  tags: string[];
}

export function parseIncoming(raw: Record<string, unknown>): IncomingMessage | undefined {
  const meta = (raw.metadata ?? {}) as Record<string, unknown>;
  const author = (raw.author ?? {}) as Record<string, unknown>;
  const tags = Array.isArray(raw.tags) ? raw.tags.filter((t): t is string => typeof t === 'string') : [];
  if (typeof raw.messageId !== 'string' || typeof meta.roomId !== 'string' || typeof meta.senderId !== 'string') return undefined;
  if (tags.includes('chat:reaction') || tags.includes('chat:deleted')) return undefined;
  const ts = typeof meta.timestampMs === 'number' ? meta.timestampMs : Date.parse(String(raw.timestamp ?? ''));
  const text = Array.isArray(raw.content) ? raw.content.find((b) => (b as { type?: string }).type === 'text') as { text?: string } | undefined : undefined;
  return {
    channelId: String(raw.channelId ?? ''),
    messageId: raw.messageId,
    roomId: meta.roomId,
    sender: meta.senderId,
    senderName: typeof author.name === 'string' ? author.name : meta.senderId,
    body: typeof meta.body === 'string' ? meta.body : '',
    formattedBody: typeof meta.formattedBody === 'string' ? meta.formattedBody : undefined,
    mentionedUserIds: Array.isArray(meta.mentionedUserIds) ? meta.mentionedUserIds.filter((u): u is string => typeof u === 'string') : undefined,
    timestampMs: Number.isFinite(ts) ? ts : Date.now(),
    isPrivate: meta.isPrivate === true,
    threadId: typeof meta.threadId === 'string' ? meta.threadId : undefined,
    replyToMessageId: typeof meta.replyToMessageId === 'string' ? meta.replyToMessageId : undefined,
    editOf: typeof meta.editOf === 'string' ? meta.editOf : undefined,
    undecryptable: tags.includes('matrix:undecryptable') || (typeof meta.body !== 'string' && /cannot read/i.test(text?.text ?? '')),
    tags,
  };
}

export interface McplChildSpec {
  command: string;
  args: string[];
  env: Record<string, string>;
}

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout };

export class McplLink {
  private child?: ChildProcessWithoutNullStreams;
  private nextId = 0;
  private pending = new Map<number, Pending>();
  private stopped = false;
  /** When the current child finished its handshake: earlier messages arrived while not listening. */
  connectedAt = 0;
  readonly channels = new Map<string, ChannelInfo>();
  private readyWaiters: (() => void)[] = [];

  constructor(
    private readonly spec: McplChildSpec,
    private readonly onIncoming: (messages: IncomingMessage[]) => void,
    private readonly spawnImpl: typeof spawn = spawn,
  ) {}

  get ready(): boolean {
    return this.connectedAt > 0;
  }

  /** Start the child and keep it running until stop(). Resolves after the first handshake. */
  async start(): Promise<void> {
    void this.supervise();
    await new Promise<void>((resolve) => this.readyWaiters.push(resolve));
  }

  stop(): void {
    this.stopped = true;
    this.child?.stdin.end();
    this.child?.kill('SIGTERM');
  }

  private async supervise(): Promise<void> {
    let backoff = 2_000;
    while (!this.stopped) {
      const started = Date.now();
      try {
        await this.runOnce();
      } catch (err) {
        log(`matrix-mcp: ${(err as Error).message}`);
      }
      this.connectedAt = 0;
      if (this.stopped) return;
      if (Date.now() - started > 60_000) backoff = 2_000;
      log(`matrix-mcp exited — restarting in ${backoff / 1000}s`);
      await sleep(backoff);
      backoff = Math.min(backoff * 2, 60_000);
    }
  }

  private runOnce(): Promise<void> {
    return new Promise<void>((resolve) => {
      const child = this.spawnImpl(this.spec.command, this.spec.args, { env: this.spec.env, stdio: ['pipe', 'pipe', 'pipe'] }) as ChildProcessWithoutNullStreams;
      this.child = child;
      const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
      lines.on('line', (line) => this.onLine(line));
      // matrix-mcp logs no tokens or message text; its lines go to our journal.
      createInterface({ input: child.stderr }).on('line', (line) => console.log(`[matrix-mcp] ${line}`));
      child.on('error', (err) => log(`spawn failed: ${err.message}`));
      child.on('close', (code, signal) => {
        log(`matrix-mcp closed (code ${code ?? '-'}, signal ${signal ?? '-'})`);
        for (const [id, p] of this.pending) {
          clearTimeout(p.timer);
          p.reject(new Error('matrix-mcp exited'));
          this.pending.delete(id);
        }
        resolve();
      });
      void this.handshake().catch((err) => {
        log(`handshake failed: ${(err as Error).message}`);
        child.kill('SIGTERM');
      });
    });
  }

  private async handshake(): Promise<void> {
    const init = (await this.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: { experimental: { mcpl: { version: '0.5' } } },
      clientInfo: { name: 'matrix-cc-spawner', version: '1' },
    })) as { capabilities?: { experimental?: { mcpl?: { version?: string } } } };
    if (!init.capabilities?.experimental?.mcpl) throw new Error('matrix-mcp did not offer MCPL');
    this.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    const receipt = (await this.request('featureSets/update', { effectiveCapabilities: GRANT, enabled: ['matrix.messaging'] })) as { accepted?: boolean };
    if (receipt.accepted !== true) throw new Error('matrix-mcp refused the feature-set grant');
    this.connectedAt = Date.now();
    log('connected to matrix-mcp (MCPL 0.5)');
    for (const w of this.readyWaiters.splice(0)) w();
  }

  private send(frame: unknown): void {
    this.child?.stdin.write(JSON.stringify(frame) + '\n');
  }

  request(method: string, params: unknown, timeoutMs = 60_000): Promise<unknown> {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      if (!this.child) return reject(new Error('matrix-mcp is not running'));
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.send({ jsonrpc: '2.0', id, method, params });
    });
  }

  /** Call one of matrix-mcp's tools; its JSON result (structuredContent, else the text parsed). */
  async callTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!this.ready) throw new Error('the Matrix connection is not up');
    const r = (await this.request('tools/call', { name, arguments: args }, 120_000)) as {
      isError?: boolean;
      structuredContent?: Record<string, unknown>;
      content?: { type: string; text?: string }[];
    };
    const text = (r.content ?? []).filter((b) => b.type === 'text').map((b) => b.text ?? '').join('\n');
    if (r.isError) throw new Error(`${name}: ${text.slice(0, 300) || 'failed'}`);
    if (r.structuredContent && typeof r.structuredContent === 'object') {
      const sc = r.structuredContent as Record<string, unknown>;
      return (sc.result && typeof sc.result === 'object' ? sc.result : sc) as Record<string, unknown>;
    }
    try {
      return JSON.parse(text) as Record<string, unknown>;
    } catch {
      return { text };
    }
  }

  private onLine(line: string): void {
    let frame: { id?: number | string; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { code: number; message: string } };
    try {
      frame = JSON.parse(line);
    } catch {
      return;
    }
    if (frame.method === undefined) {
      const p = typeof frame.id === 'number' ? this.pending.get(frame.id) : undefined;
      if (!p) return;
      clearTimeout(p.timer);
      this.pending.delete(frame.id as number);
      if (frame.error) p.reject(new Error(`MCPL error ${frame.error.code}: ${frame.error.message}`));
      else p.resolve(frame.result);
      return;
    }
    let result: unknown = {};
    try {
      result = this.handle(frame.method, frame.params ?? {});
    } catch (err) {
      if (frame.id !== undefined) this.send({ jsonrpc: '2.0', id: frame.id, error: { code: -32603, message: (err as Error).message } });
      return;
    }
    if (frame.id !== undefined) this.send({ jsonrpc: '2.0', id: frame.id, result });
  }

  private register(list: unknown): string[] {
    const ids: string[] = [];
    for (const c of Array.isArray(list) ? list : []) {
      const d = c as { id?: string; label?: string; address?: { roomId?: string }; metadata?: { kind?: string } };
      if (typeof d.id !== 'string') continue;
      const roomId = d.address?.roomId ?? d.id.replace(/^matrix:/, '');
      this.channels.set(d.id, { id: d.id, roomId, label: d.label ?? roomId, kind: d.metadata?.kind });
      ids.push(d.id);
    }
    return ids;
  }

  private handle(method: string, params: Record<string, unknown>): unknown {
    switch (method) {
      case 'channels/register': {
        const ids = this.register(params.channels);
        return { registered: ids, results: ids.map((id) => ({ id, accepted: true })) };
      }
      case 'channels/changed': {
        const ids = this.register(params.added);
        for (const c of Array.isArray(params.updated) ? params.updated : []) this.register([c]);
        for (const r of Array.isArray(params.removed) ? params.removed : []) this.channels.delete(typeof r === 'string' ? r : (r as { id: string }).id);
        return { results: ids.map((id) => ({ id, accepted: true })) };
      }
      case 'channels/incoming': {
        const raw = Array.isArray(params.messages) ? (params.messages as Record<string, unknown>[]) : [];
        const parsed = raw.map(parseIncoming).filter((m): m is IncomingMessage => m !== undefined);
        try {
          this.onIncoming(parsed);
        } catch (err) {
          log(`incoming handler failed: ${(err as Error).message}`);
        }
        return { results: raw.map((m) => ({ messageId: m.messageId, accepted: true })) };
      }
      case 'ping':
        return {};
      default:
        return {};
    }
  }

  roomLabel(roomId: string): string | undefined {
    for (const c of this.channels.values()) if (c.roomId === roomId) return c.label;
    return undefined;
  }
}
