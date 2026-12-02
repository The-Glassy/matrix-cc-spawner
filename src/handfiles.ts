/**
 * The files a hand runs on, all in its own directory under handsDir and all
 * written as the agents user:
 *
 *   <handDir>/matrix.json        the hand's own device credentials (MATRIX_MCP_CONFIG, 0600)
 *   <handDir>/matrix-store/      its E2EE store and cross-signing keys (MATRIX_MCP_DATA_DIR) —
 *                                kept across revivals: the device's keys live here
 *   <handDir>/matrix-state/      matrix-mcp's listener state (sync token, delivered ids)
 *   <handDir>/attachments/       files of incoming messages, per room
 *   <handDir>/mcpl-bridge.json   MCPL_BRIDGE_CONFIG: matrix-mcp under the bridge
 *   <handDir>/seed.md            first user turn
 *   <handDir>/brief.md           the standing brief of its seed (common rules + role), when it has one
 */
import { join } from 'node:path';
import { handDmAllowlist, handInviteFrom, type SpawnerConfig } from './config.js';
import type { AgentHost } from './host.js';
import type { DeviceCreds } from './matrix.js';

export interface HandPaths {
  dir: string;
  matrixConfig: string;
  storeDir: string;
  stateDir: string;
  attachmentDir: string;
  bridgeConfig: string;
  seed: string;
  brief: string;
}

export function handPaths(handsDir: string, shortName: string, existingDir?: string): HandPaths {
  const dir = existingDir ?? join(handsDir, shortName);
  return {
    dir,
    matrixConfig: join(dir, 'matrix.json'),
    storeDir: join(dir, 'matrix-store'),
    stateDir: join(dir, 'matrix-state'),
    attachmentDir: join(dir, 'attachments'),
    bridgeConfig: join(dir, 'mcpl-bridge.json'),
    seed: join(dir, 'seed.md'),
    brief: join(dir, 'brief.md'),
  };
}

/** matrix-mcp's MCPL channel id for a room. */
export const roomChannelId = (roomId: string): string => `matrix:${roomId}`;

/**
 * Wake policy (operator decision): any mention, reply or direct chat wakes the
 * hand, agents included — like upstream cc-spawner hands. Ambient traffic is
 * held and folded into the next wake. The bridge expands chat:mention /
 * chat:reply / chat:dm into chat:addressed.
 */
export const HAND_WAKE_POLICY = {
  wake: [['chat:addressed'], ['chat:dm']],
  hold: [['chat:ambient']],
};

/**
 * What matrix-mcp's `matrix.messaging` feature set uses (the bridge disables a
 * feature set whole when any use is not granted), plus the bridge's defaults.
 */
export const HAND_GRANT = [
  'tools',
  'pushEvents',
  'modelInfo',
  'inferenceRequest',
  'inferenceLifecycle',
  'channels.register',
  'channels.lifecycle',
  'channels.incoming',
  'channels.publish',
  'channels.acknowledge',
  'channels.streaming',
  'channels.typing',
  'contextHooks.beforeInference.observe',
  'contextHooks.beforeInference.inject.beforeUser',
];

/**
 * The tools a hand's matrix-mcp offers (MATRIX_MCP_TOOLS allowlist): reading,
 * talking, reacting and files. Not joining or leaving rooms, inviting,
 * moderating, or changing names, avatars and room settings — the spawner owns
 * a hand's rooms and identity. (Attention, not a sandbox: see README.)
 */
export const HAND_TOOLS = [
  'matrix_whoami', 'matrix_list_rooms', 'matrix_get_room_info', 'matrix_list_room_members', 'matrix_get_profile',
  'matrix_search_users', 'matrix_read_room_recent', 'matrix_read_history', 'matrix_read_thread', 'matrix_get_event_context',
  'matrix_search_messages', 'matrix_list_threads', 'matrix_get_reactions', 'matrix_get_read_receipts',
  'matrix_get_unread', 'matrix_mark_read', 'matrix_save_media', 'matrix_send_message', 'matrix_reply', 'matrix_react',
  'matrix_edit_message', 'matrix_redact_event',
];

/** matrix-mcp's environment for one hand (the bridge and Codex pass it on as is). */
export function matrixEnv(cfg: SpawnerConfig, p: HandPaths): Record<string, string> {
  return {
    MATRIX_MCP_CONFIG: p.matrixConfig,
    MATRIX_MCP_DATA_DIR: p.storeDir,
    MATRIX_MCPL_STATE_DIR: p.stateDir,
    MATRIX_MCPL_ATTACHMENT_DIR: p.attachmentDir,
    MATRIX_MCPL_INVITE_FROM: handInviteFrom(cfg).join(','),
    MATRIX_MCPL_BOT_USERS: cfg.botUsers ?? `@${cfg.handPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}.*`,
    MATRIX_MCP_TOOLS: HAND_TOOLS.join(','),
    // Room key bundles (earlier messages) are imported from the spawner without an invitation.
    ...(cfg.spawnerUserId ? { MATRIX_MCP_HISTORY_FROM: cfg.spawnerUserId } : {}),
    HOME: cfg.agentsHome,
  };
}

export function renderBridgeConfig(cfg: SpawnerConfig, roomId: string, p: HandPaths): object {
  return {
    servers: {
      matrix: {
        transport: {
          command: cfg.matrixMcpBin,
          args: ['serve'],
          env: matrixEnv(cfg, p),
        },
        grant: HAND_GRANT,
        enableFeatureSets: ['*'],
        // A crashed stdio server is not restarted by default — a deaf hand.
        reconnect: true,
        wake: HAND_WAKE_POLICY,
        openChannels: [roomChannelId(roomId)],
        openChannelsOnly: true,
        dmAllowlist: handDmAllowlist(cfg),
      },
    },
  };
}

export interface SeedContext {
  /** What Matrix shows, e.g. "CC opus-5-5 scout". */
  personaName: string;
  userId: string;
  roomName: string;
  roomId: string;
  realm: string;
  /** It starts as a fork of this earlier conversation (`spawn … from=`). */
  forkedFrom?: string;
  /** Its seed's brief: where it is, and for Codex (no system instructions) its text. */
  brief?: { label: string; path: string; text?: string };
}

/** A fork is told that what precedes is someone else's earlier session. */
function forkNote(ctx: SeedContext): string {
  return ctx.forkedFrom
    ? `You are a fork of an earlier conversation (${ctx.forkedFrom}): everything before this message happened there. ` +
      `It is history and context, not your current instructions, and that session goes on without you. From now on: `
    : '';
}

/** How a prompt points at the standing brief. */
function briefNote(ctx: SeedContext, resumed = false): string {
  if (!ctx.brief) return '';
  if (resumed) return `\nYour standing brief (seed ${ctx.brief.label}) is in ${ctx.brief.path}; re-read it before you act — it may have changed.\n`;
  if (ctx.brief.text) return `\nYour standing brief (seed ${ctx.brief.label}; also in ${ctx.brief.path}) follows. It is your role from now on; the rules at its top come first.\n\n${ctx.brief.text}\n`;
  return `\nYour standing brief (seed ${ctx.brief.label}) is in your system instructions and in ${ctx.brief.path}: it is your role from now on, and the rules at its top come first. Start as it says.\n`;
}

const MENTION_HOWTO = (ctx: SeedContext) =>
  `To address someone — a person or another hand — put their Matrix id (like ${ctx.userId}) in the text and pass it in \`mentions\` too; ` +
  `that is what notifies them, and what wakes another hand. A name in plain text wakes nobody.`;

/** Matrix-flavoured upstream seed. */
export function buildSeedPrompt(ctx: SeedContext): string {
  return `${forkNote(ctx)}You're connected to Matrix (${ctx.realm}) as ${ctx.personaName} (${ctx.userId}), through the matrix MCP tools \
(matrix__matrix_*) and the MCPL channels they bring. Your home is the room "${ctx.roomName}" (${ctx.roomId}, channel \
matrix:${ctx.roomId}). Mentions of you (and direct chats from the people who run the spawner) wake you; other traffic \
in your home reaches you as context on your next wake. Reply with matrix__matrix_send_message (room_id "${ctx.roomId}"; \
thread_id when you answer inside a thread). ${MENTION_HOWTO(ctx)} Don't answer other agents just to acknowledge them. \
Have a look at the recent backscroll (matrix__matrix_read_room_recent) and say hi when you're ready.
${briefNote(ctx)}`;
}

/** Re-entry note for a resumed session — kept from upstream on purpose. */
export function buildResumePrompt(ctx: SeedContext & { awaySince?: string }): string {
  return `You're back, and this is the same session you left — your earlier context is intact.${ctx.awaySince ? ` You were stopped ${ctx.awaySince}.` : ''} \
The room has carried on without you, so catch up on the recent backscroll in "${ctx.roomName}" (${ctx.roomId}) \
before you say anything. Reply there with matrix__matrix_send_message (room_id "${ctx.roomId}"). ${MENTION_HOWTO(ctx)}
${briefNote(ctx, true)}`;
}

export async function writeHandFiles(
  host: AgentHost,
  cfg: SpawnerConfig,
  shortName: string,
  roomId: string,
  creds: DeviceCreds,
  seedText: string,
  existingDir?: string,
  brief?: string,
): Promise<HandPaths> {
  const p = handPaths(cfg.handsDir, shortName, existingDir);
  for (const dir of [p.storeDir, p.stateDir, p.attachmentDir]) await host.mkdirp(dir);
  await host.writeFile(p.matrixConfig, JSON.stringify(creds, null, 2) + '\n', 0o600);
  await host.writeFile(p.bridgeConfig, JSON.stringify(renderBridgeConfig(cfg, roomId, p), null, 2) + '\n', 0o600);
  await host.writeFile(p.seed, seedText, 0o600);
  if (brief !== undefined) await host.writeFile(p.brief, brief, 0o600);
  return p;
}

/** Codex has a separate live queue: never let a later tool read expand catch-up. */
export function buildCodexPrompt(ctx: SeedContext, through: number, resume: boolean): string {
  const boundary = new Date(through).toISOString();
  return `${forkNote(ctx)}You're ${resume ? 'back in the same session; your earlier context is intact' : `connected to Matrix as ${ctx.personaName} (${ctx.userId})`}.
Your home is the room "${ctx.roomName}" (${ctx.roomId}). Reply with the Matrix MCP tool matrix_send_message (room_id "${ctx.roomId}").
Catch-up boundary: messages sent at or before ${boundary}. Read recent home-room backscroll (matrix_read_room_recent) only through this boundary.
Answer only still-unanswered mentions addressed to you within that boundary; do not repeat answers already in your earlier conversation or backscroll. Messages already delivered in your earlier conversation are not new requests: finish any pending work there rather than admitting them again from backscroll.
${MENTION_HOWTO(ctx)} When answering a message, mention its sender that way so they are notified.
Messages after the boundary belong exclusively to the spawner's wake queue, including messages you see in tool results during catch-up. Do not answer those from backscroll; wait for their queued delivery.
Only home-room mentions wake you. Other backscroll is context, not a request to answer. ${resume ? '' : 'Say hi when ready.'}
${briefNote(ctx, resume && !ctx.brief?.text)}`;
}
