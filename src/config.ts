/**
 * Spawner configuration — ~/.mxspawner/config.json (or $CC_SPAWNER_CONFIG)
 * plus env overrides for the timing knobs.
 *
 * Fail-closed by design: empty `allowedRooms` means the spawner answers
 * nowhere (`["*"]`: every room the spawner has joined — it joins only rooms
 * that an allowed user invites it to); empty `allowedUsers` means nobody may
 * drive it. A template is written on first run so the operator has something
 * concrete to fill in. Secrets never live here: the appservice token is
 * referenced by path.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export interface SpawnerConfig {
  /** JSON file {homeserver, server_name, as_token} of the `hands` appservice
   *  (exclusive namespace of `handPrefix` users), mode 0600. */
  appserviceFile: string;
  /** Localpart of the spawner's own user, inside the appservice namespace. */
  spawnerLocalpart: string;
  /** Display name of the spawner's user. */
  spawnerDisplayName: string;
  /** Localpart prefix of every hand's user (the appservice namespace). */
  handPrefix: string;
  /**
   * Rooms the spawner answers in (room ids), or `"*"` for every room it has
   * joined. Checked before every other auth leg. Empty ⇒ deny everywhere.
   */
  allowedRooms: string[];
  /** Matrix user ids allowed unconditionally (people). */
  allowedUsers: string[];
  /** Optional owner for other creators' hands; absent/null means no owner.
   * Still subject to the ordinary command allow-lists. */
  ownerUserId?: string | null;
  /** Force-legacy admins only; omitted falls back to ownerUserId, [] disables.
   * Does not grant other owner powers or bypass command allow-lists. */
  adminUserIds?: string[];
  /** Restrict raw keys, permission answers and rehome to creator/owner.
   * Default false preserves collaborative upstream controls. */
  creatorOnlyControls?: boolean;
  /** Regex (full match) of senders that are agents ("residents"), not people:
   *  they drive the spawner only when listed in allowedResidents, and their
   *  chatter is never answered. The hands' own namespace always counts. */
  botUsers?: string;
  /** Resident agents allowed to drive the spawner; `"*"` allows every agent.
   *  Hands this spawner created are always refused (no recursion). */
  allowedResidents: (string | '*')[];
  /** Invitations a hand's matrix-mcp accepts (default: allowedUsers + allowedResidents). */
  handInviteFrom?: string[];
  /** Max concurrently alive hands. */
  maxSessions: number;
  /** Reap a hand after this long without a PUBLIC Matrix message (default 24h). */
  inactivityMs: number;
  /** Reaper sweep interval (default 10 min). */
  reapIntervalMs: number;
  /** Transcript/dialog watch interval (default 20s). */
  watchIntervalMs: number;
  /** Legacy hands’ cwd; must remain unchanged for transcript continuity. */
  projectDir: string;
  /** Root for new hands’ empty working directories; defaults to projectDir/hands. */
  workRoot?: string;
  /** OS user the hands run as (via `sudo -n -u`). Required unless `devMode`. */
  agentsUser?: string;
  /** Run hands as the spawner's own user (they can then read the spawner's
   *  files, the appservice token included). Must be set explicitly. */
  devMode: boolean;
  /** tmux socket of the hands' tmux server. On the box that server runs as its
   *  own systemd unit so stopping the spawner never kills hands. Unset ⇒
   *  tmux's default socket for the agents user. */
  tmuxSocket?: string;
  /** Rows of a new hand's terminal (default 50; tmux's own default is 24). */
  paneRows: number;
  /** Columns of a new hand's terminal. Unset ⇒ tmux's `default-size` (80). */
  paneCols?: number;
  /** How tall the spawner may make a hand's terminal for a prompt that does
   *  not fit it (default 1000 rows); it goes back to `paneRows` afterwards. */
  paneMaxRows: number;
  /** Home of that user: Claude Code transcripts live under <home>/.claude. */
  agentsHome: string;
  /** Per-hand files (Matrix credentials and E2EE store, bridge config, seed),
   *  one directory per hand, owned by the agents user. */
  handsDir: string;
  /** Env file sourced into every hand (e.g. CLAUDE_CODE_OAUTH_TOKEN). Unset ⇒
   *  the hand inherits only what the agents user's tmux server has. */
  agentsEnvFile?: string;
  /** CLAUDE_CONFIG_DIR of the hands: their transcripts, settings, trust and
   *  one-time consents, apart from the agents user's own Claude Code. Unset ⇒
   *  ~/.claude and ~/.claude.json of the agents user. */
  claudeConfigDir?: string;
  /** Claude Code CLI, absolute path as the agents user sees it. */
  claudeBin: string;
  codexBin?: string;
  /** node binary for the spawner's helper scripts run as the agents user. */
  nodeBin: string;
  /** matrix-mcp executable (`matrix-mcp serve`): the spawner's own Matrix
   *  session and every hand's channel server. */
  matrixMcpBin: string;
  /** Claude Code plugin id of the MCPL bridge (dev-channel flag target). */
  bridgePlugin: string;
  /** Load the bridge plugin for the hands' sessions only (`--plugin-dir`),
   *  instead of an install that every Claude Code session of the user sees. */
  bridgePluginDir?: string;
  /** `list stopped`/`delete` liveness: do not let an unreadable process of the agents user block
   *  when it started before the hand's first launch (it cannot descend from the hand). For hosts
   *  where hands share a uid with long-lived non-dumpable daemons (systemd --user, ssh-agent).
   *  Default false: upstream's rule, every unreadable same-uid process blocks. */
  livenessIgnoreOlderProcesses?: boolean;
  /** Our seeds (standing roles), overriding the repo's seeds/ by name; an `_common.md` here adds rules to every brief. */
  seedsDir?: string;
  /** Share a room's earlier messages with a hand that joins it (MSC4268 key bundle, sent by
   *  the spawner's own device; only while the room's history is shared). Default true. */
  shareHistory?: boolean;
  /** The word people see for a hand (default "agent"; plural default "agents"): one change renames it everywhere it is shown. */
  agentNoun?: string;
  agentNounPlural?: string;
  /** Where `spawn … from=` may find sessions (default: ~/.claude/projects, the hands'
   *  claudeConfigDir/projects, ~/.codex/sessions of the agents user). */
  forkRoots?: { claude?: string[]; codex?: string[] };
  /** Set at start-up from the appservice file: the spawner's own Matrix id (not configured). */
  spawnerUserId?: string;
  /** Per-hand memory cap: each hand runs in its own systemd user scope with
   *  this MemoryMax (e.g. "4G"). Empty ⇒ no scope. */
  handMemoryMax?: string;
  /**
   * Extra HTTP headers every hand sends with its model requests
   * (ANTHROPIC_CUSTOM_HEADERS). Values may use {hand}, {spawnedBy}, {room}.
   * Empty ⇒ none. Header names and values must be printable ASCII.
   */
  attributionHeaders: Record<string, string>;
  /** DM gate for hands (bridge `dmAllowlist`): channel or author ids whose
   *  direct chats reach a hand. Default: allowedUsers. [] ⇒ no DMs. */
  handDmAllowlist?: string[];
}

const HOME = homedir();
export const STATE_DIR = process.env.CC_SPAWNER_STATE_DIR ?? join(HOME, '.mxspawner');
export const REGISTRY_PATH = join(STATE_DIR, 'registry.json');
export const STATE_PATH = join(STATE_DIR, 'state.json');

const DEFAULTS: SpawnerConfig = {
  appserviceFile: join(STATE_DIR, 'appservice.json'),
  spawnerLocalpart: 'cc-spawner',
  spawnerDisplayName: 'CC Spawner',
  handPrefix: 'cc-',
  allowedRooms: [],
  allowedUsers: [],
  creatorOnlyControls: false,
  allowedResidents: [],
  devMode: false,
  maxSessions: 4,
  inactivityMs: 24 * 60 * 60 * 1000,
  reapIntervalMs: 10 * 60 * 1000,
  watchIntervalMs: 20 * 1000,
  paneRows: 50,
  paneMaxRows: 1000,
  projectDir: join(HOME, 'workspace'),
  agentsHome: HOME,
  handsDir: join(STATE_DIR, 'hands'),
  claudeBin: join(HOME, '.local/bin/claude'),
  nodeBin: 'node',
  matrixMcpBin: 'matrix-mcp',
  bridgePlugin: 'mcpl-bridge@mcpl-bridge-dev',
  handMemoryMax: '4G',
  attributionHeaders: {},
};

export function configPath(): string {
  return process.env.CC_SPAWNER_CONFIG ?? join(STATE_DIR, 'config.json');
}

const USER_ID = /^@[a-z0-9._=\-/+]+:[A-Za-z0-9.\-]+(:\d+)?$/;
const MEMORY = /^(\d+(\.\d+)?[KMGT]?|\d+%|infinity)$/;

/** Validate everything a hand-edited config can get wrong; throws with the key. */
export function validateConfig(cfg: SpawnerConfig): SpawnerConfig {
  const ids = (key: string, list: unknown, star = false) => {
    if (!Array.isArray(list) || list.some((u) => !(typeof u === 'string' && (USER_ID.test(u) || (star && u === '*'))))) {
      throw new Error(`${key} must be an array of Matrix user ids like @name:server${star ? ' (or "*")' : ''}`);
    }
  };
  ids('allowedUsers', cfg.allowedUsers);
  ids('allowedResidents', cfg.allowedResidents, true);
  if (cfg.adminUserIds !== undefined) ids('adminUserIds', cfg.adminUserIds);
  if (cfg.handInviteFrom !== undefined) ids('handInviteFrom', cfg.handInviteFrom);
  if (cfg.ownerUserId != null && !(typeof cfg.ownerUserId === 'string' && USER_ID.test(cfg.ownerUserId))) throw new Error('ownerUserId must be a Matrix user id');
  if (!Array.isArray(cfg.allowedRooms) || cfg.allowedRooms.some((r) => typeof r !== 'string' || !(r === '*' || r.startsWith('!')))) {
    throw new Error('allowedRooms must be an array of room ids (!…) or "*"');
  }
  if (typeof cfg.creatorOnlyControls !== 'boolean') throw new Error('creatorOnlyControls must be a boolean');
  if (!/^[a-z0-9._=-]+-$/.test(cfg.handPrefix)) throw new Error('handPrefix must be a lowercase localpart prefix ending in "-", e.g. "cc-"');
  if (!cfg.spawnerLocalpart.startsWith(cfg.handPrefix) || !/^[a-z0-9._=-]+$/.test(cfg.spawnerLocalpart)) {
    throw new Error('spawnerLocalpart must be a localpart inside the appservice namespace (it starts with handPrefix)');
  }
  if (cfg.botUsers !== undefined) new RegExp(cfg.botUsers);
  if (cfg.handMemoryMax && !MEMORY.test(cfg.handMemoryMax)) throw new Error('handMemoryMax must be a systemd size such as 4G (or empty for no cap)');
  if (!Number.isInteger(cfg.maxSessions) || cfg.maxSessions < 1) throw new Error('maxSessions must be a positive whole number');

  const cells = (key: 'paneRows' | 'paneCols' | 'paneMaxRows', min: number, max: number): void => {
    const n = cfg[key];
    if (n !== undefined && (!Number.isInteger(n) || n < min || n > max)) throw new Error(`${key} must be a whole number from ${min} to ${max}`);
  };
  cells('paneRows', 24, 1000);
  cells('paneCols', 40, 500);
  cells('paneMaxRows', cfg.paneRows, 5000);
  if (!cfg.agentsUser && !cfg.devMode) {
    throw new Error('agentsUser is unset — set it (hands run as that OS user), or set "devMode": true to run hands as this user');
  }
  if (cfg.agentsUser && cfg.devMode) throw new Error('set either agentsUser or devMode, not both');
  return cfg;
}

export function loadConfig(): SpawnerConfig {
  const path = configPath();
  let fileCfg: Partial<SpawnerConfig> = {};
  if (existsSync(path)) {
    fileCfg = JSON.parse(readFileSync(path, 'utf8')) as Partial<SpawnerConfig>;
  } else {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, JSON.stringify(DEFAULTS, null, 2) + '\n', { mode: 0o600 });
    console.warn(`[config] wrote template config to ${path} — fill in allowedRooms and allowedUsers (currently deny-all)`);
  }
  const cfg: SpawnerConfig = { ...DEFAULTS, ...fileCfg };

  const envNum = (name: string, current: number): number => {
    const raw = process.env[name];
    if (!raw) return current;
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) throw new Error(`bad ${name}: ${raw}`);
    return n;
  };
  cfg.inactivityMs = envNum('CC_SPAWNER_INACTIVITY_MS', cfg.inactivityMs);
  cfg.reapIntervalMs = envNum('CC_SPAWNER_REAP_INTERVAL_MS', cfg.reapIntervalMs);
  cfg.watchIntervalMs = envNum('CC_SPAWNER_WATCH_INTERVAL_MS', cfg.watchIntervalMs);

  if (!existsSync(cfg.appserviceFile)) throw new Error(`appserviceFile: nothing at ${cfg.appserviceFile}`);
  if (cfg.allowedRooms.length === 0) {
    console.warn('[config] allowedRooms is empty — every command will be denied until it is populated');
  }
  if (cfg.allowedUsers.length === 0 && cfg.allowedResidents.length === 0) {
    console.warn('[config] allowedUsers and allowedResidents are empty — every command will be denied until one is populated');
  }
  return validateConfig(cfg);
}

/** Senders under the hands' namespace, or matching botUsers, are agents. */
export function isResident(cfg: Pick<SpawnerConfig, 'botUsers' | 'handPrefix'>, userId: string): boolean {
  if (userId.startsWith(`@${cfg.handPrefix}`)) return true;
  return cfg.botUsers !== undefined && new RegExp(`^(?:${cfg.botUsers})$`).test(userId);
}

export function handInviteFrom(cfg: Pick<SpawnerConfig, 'handInviteFrom' | 'allowedUsers' | 'allowedResidents'>): string[] {
  return cfg.handInviteFrom ?? [...cfg.allowedUsers, ...cfg.allowedResidents.filter((r) => r !== '*')];
}

export function handDmAllowlist(cfg: Pick<SpawnerConfig, 'handDmAllowlist' | 'allowedUsers'>): string[] {
  return cfg.handDmAllowlist ?? cfg.allowedUsers;
}
