/**
 * matrix-cc-spawner daemon — spawns, tracks and reaps Claude Code and Codex
 * hands on command from Matrix. See README.md.
 *
 *  - The appservice token (`hands` appservice, namespace @cc-.*) creates the
 *    spawner's own user and every hand's user and device (provision.ts).
 *  - The spawner listens and speaks through its own matrix-mcp session
 *    (mcpl-client.ts): an E2EE device of its own, cross-signed, that joins a
 *    room only on an allowed user's invitation.
 */
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { SpawnerActions } from './actions.js';
import { queueCodex } from './codex.js';
import { CodexWake } from './codex-wake.js';
import { handInviteFrom, loadConfig, REGISTRY_PATH, STATE_DIR, type SpawnerConfig } from './config.js';
import { MatrixControl } from './control.js';
import { makeHost } from './host.js';
import { ClaudeLauncher } from './launcher.js';
import { loadAppservice, MatrixApi, type DeviceCreds } from './matrix.js';
import { McplLink, type McplChildSpec } from './mcpl-client.js';
import { matrixDisplayName } from './names.js';
import { MatrixNotifier, type MatrixSender } from './notifier.js';
import { Provisioner } from './provision.js';
import { Reaper } from './reaper.js';
import { Registry } from './registry.js';
import { defaultSeedsDir, SeedStore } from './seeds.js';
import { termsOf } from './terms.js';
import { Tmux } from './tmux.js';
import { TranscriptWatcher } from './transcript-watch.js';

const log = (msg: string) => console.log(`${new Date().toISOString()} [spawner] ${msg}`);

/** One daemon per state dir: two would race on tmux and the registry. */
function acquireLock(path: string): () => void {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, 'wx', 0o600);
      writeSync(fd, String(process.pid));
      closeSync(fd);
      return () => {
        try {
          unlinkSync(path);
        } catch {
          /* gone */
        }
      };
    } catch {
      const pid = Number(existsSync(path) ? readFileSync(path, 'utf8').trim() : NaN);
      let alive = false;
      try {
        if (Number.isInteger(pid) && pid > 0) {
          process.kill(pid, 0);
          alive = true;
        }
      } catch {
        /* not running */
      }
      if (alive) throw new Error(`another spawner is running (pid ${pid}, lock ${path})`);
      unlinkSync(path); // stale
    }
  }
  throw new Error(`could not take the lock ${path}`);
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The spawner's own user and device: created/logged in with the appservice token, kept in the state dir. */
export async function spawnerDevice(api: MatrixApi, cfg: SpawnerConfig, path: string): Promise<DeviceCreds> {
  const userId = api.userId(cfg.spawnerLocalpart);
  await api.register(cfg.spawnerLocalpart);
  if ((await api.displayName(userId)) !== cfg.spawnerDisplayName) await api.setDisplayName(userId, cfg.spawnerDisplayName);
  let recorded: DeviceCreds | undefined;
  if (existsSync(path)) recorded = JSON.parse(readFileSync(path, 'utf8')) as DeviceCreds;
  if (recorded && recorded.user_id === userId && recorded.homeserver === api.homeserver) {
    const who = await api.whoami(recorded.access_token);
    if (who?.user_id === userId && who.device_id === recorded.device_id) return recorded;
  }
  // Same device id when there is one: its keys are in the same store.
  const creds = await api.login(userId, recorded?.user_id === userId ? recorded.device_id : 'SPAWNER', cfg.spawnerDisplayName);
  writeFileSync(path, JSON.stringify(creds, null, 2) + '\n', { mode: 0o600 });
  return creds;
}

/** The spawner's matrix-mcp: listener with raw content, invitations from allowed users only, few tools. */
export function spawnerChild(cfg: SpawnerConfig, stateDir: string): McplChildSpec {
  return {
    command: cfg.matrixMcpBin,
    args: ['serve'],
    env: {
      HOME: process.env.HOME ?? cfg.agentsHome,
      PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
      MATRIX_MCP_CONFIG: join(stateDir, 'spawner-matrix.json'),
      MATRIX_MCP_DATA_DIR: join(stateDir, 'spawner-store'),
      MATRIX_MCPL_STATE_DIR: join(stateDir, 'spawner-listener'),
      MATRIX_MCPL_INVITE_FROM: handInviteFrom({ allowedUsers: cfg.allowedUsers, allowedResidents: cfg.allowedResidents }).join(','),
      MATRIX_MCPL_RAW_CONTENT: '1',
      MATRIX_MCP_TOOLS: 'matrix_whoami,matrix_send_message,matrix_create_dm,matrix_get_room_info,matrix_share_room_history',
      // Earlier room keys go only to users of the hands' namespace (MSC4268 bundles).
      ...(cfg.spawnerUserId ? { MATRIX_MCP_SHARE_HISTORY_TO: `@${escapeRe(cfg.handPrefix)}.*:${escapeRe(cfg.spawnerUserId.slice(cfg.spawnerUserId.indexOf(':') + 1))}` } : {}),
      ...(cfg.botUsers ? { MATRIX_MCPL_BOT_USERS: cfg.botUsers } : {}),
    },
  };
}

async function main(): Promise<void> {
  const config = loadConfig();
  mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  const release = acquireLock(join(STATE_DIR, 'spawner.lock'));

  const api = new MatrixApi(loadAppservice(config.appserviceFile));
  const me = await spawnerDevice(api, config, join(STATE_DIR, 'spawner-matrix.json'));
  log(`spawner user ${me.user_id}, device ${me.device_id}`);
  config.spawnerUserId = me.user_id;

  const registry = new Registry(REGISTRY_PATH);
  registry.load();
  const host = makeHost(config.agentsUser);
  const tmux = new Tmux(host, config.tmuxSocket);
  const provisioner = new Provisioner(api, me.user_id);
  const launcher = new ClaudeLauncher(config, tmux);

  let control: MatrixControl | undefined;
  let codexWake: CodexWake | undefined;
  const link = new McplLink(spawnerChild(config, STATE_DIR), (messages) => control?.onIncoming(messages));
  const sender: MatrixSender = {
    async send(roomId, body, opts = {}) {
      const r = await link.callTool('matrix_send_message', {
        room_id: roomId, body, ...(opts.threadId ? { thread_id: opts.threadId } : {}), mentions: opts.mentions ?? [],
      });
      if (typeof r.event_id !== 'string') throw new Error('matrix_send_message returned no event id');
      return r.event_id;
    },
    async serverTime(roomId, eventId) {
      return (await api.event(me.user_id, roomId, eventId)).origin_server_ts;
    },
    async directRoom(userId) {
      const r = await link.callTool('matrix_create_dm', { user_id: userId, encrypted: true });
      if (typeof r.room_id !== 'string') throw new Error('matrix_create_dm returned no room id');
      return r.room_id;
    },
  };
  const notifier = new MatrixNotifier(sender, termsOf(config));
  const watcher = new TranscriptWatcher(
    registry,
    host,
    tmux,
    notifier,
    { agentsHome: config.agentsHome, projectDir: config.projectDir, claudeConfigDir: config.claudeConfigDir },
    () => control?.name ?? config.spawnerDisplayName,
    { rows: config.paneRows, maxRows: config.paneMaxRows },
  );
  const reaper = new Reaper(registry, tmux, notifier, config, (e) => provisioner.lastPostOf(e.botUserId));
  codexWake = new CodexWake(registry, notifier, (e) => matrixDisplayName(e), (e, text) => queueCodex(host, config, e.sessionId, text));
  const actions = new SpawnerActions({
    config,
    registry,
    host,
    tmux,
    provisioner,
    launcher,
    notifier,
    watcher,
    realm: api.serverName,
    codexWake,
    prepareDevice: async (p) => {
      await host.exec('env', [`HOME=${config.agentsHome}`, `MATRIX_MCP_CONFIG=${p.matrixConfig}`, `MATRIX_MCP_DATA_DIR=${p.storeDir}`,
        `MATRIX_MCP_HISTORY_FROM=${me.user_id}`, config.matrixMcpBin, 'e2ee', 'setup', '--cross-sign']);
    },
    shareHistory: async (roomId, userId, deviceId) => {
      const r = await link.callTool('matrix_share_room_history', { room_id: roomId, user_id: userId, device_ids: [deviceId] });
      return { shared: r.shared === true, sessions: typeof r.sessions === 'number' ? r.sessions : undefined, reason: typeof r.reason === 'string' ? r.reason : undefined };
    },
    seeds: new SeedStore(defaultSeedsDir(), config.seedsDir),
    resolveRoom: async (ref) => {
      const roomId = ref.startsWith('#')
        ? (await api.call<{ room_id: string }>('GET', `/_matrix/client/v3/directory/room/${encodeURIComponent(ref)}`, { as: me.user_id })).room_id
        : ref;
      const label = link.roomLabel(roomId);
      return label === undefined ? undefined : { roomId, roomName: label };
    },
    codexBoundary: async (e) => {
      // The newest message in the home room, by server time: the hand's own catch-up ends there.
      const { chunk } = await api.recentEvents(me.user_id, e.roomId, 1);
      return chunk[0]?.origin_server_ts ?? Date.now();
    },
  });
  const handName = (userId: string) => {
    const entry = registry.currentHands().find((e) => e.botUserId === userId);
    return entry ? matrixDisplayName(entry) : undefined;
  };
  control = new MatrixControl(
    { userId: me.user_id, displayName: config.spawnerDisplayName },
    actions,
    notifier,
    config,
    () => link.connectedAt,
    (roomId) => link.roomLabel(roomId),
    handName,
    codexWake,
  );

  await actions.enqueue(() => reaper.reconcile());
  await link.start();
  log(`listening as ${me.user_id} in ${link.channels.size} room(s)`);

  const timers = [
    setInterval(() => void actions.enqueue(() => reaper.sweep()), config.reapIntervalMs),
    setInterval(() => void actions.enqueue(() => watcher.sweep()), config.watchIntervalMs),
  ];

  const shutdown = (sig: string) => {
    log(`${sig} — shutting down (hands keep running)`);
    for (const t of timers) clearInterval(t);
    link.stop();
    registry.save();
    release();
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error(`${new Date().toISOString()} [spawner] fatal: ${(err as Error).stack ?? err}`);
  process.exit(1);
});
