import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { SpawnerActions } from '../src/actions.js';
import type { Where } from '../src/auth.js';
import { parseCommand } from '../src/commands.js';
import type { SpawnerConfig } from '../src/config.js';
import { matrixEnv, handPaths } from '../src/handfiles.js';
import { LocalHost } from '../src/host.js';
import type { ClaudeLauncher, LaunchRequest } from '../src/launcher.js';
import type { Provisioner } from '../src/provision.js';
import { Registry } from '../src/registry.js';
import type { Tmux } from '../src/tmux.js';
import { TranscriptWatcher } from '../src/transcript-watch.js';
import { testConfig, tmp, withHandPanes } from './helpers.js';

const home = { kind: 'room', roomId: '!home:test', roomName: 'cc-hands' } as const satisfies Where;

function fixture(share: (room: string, user: string, device: string) => Promise<{ shared: boolean; sessions?: number; reason?: string }>, overrides: Partial<SpawnerConfig> = {}) {
  const dir = tmp();
  const config = testConfig(dir, { allowedUsers: ['@mk:test'], allowedRooms: ['*'], spawnerUserId: '@cc-spawner:test', ...overrides });
  const registry = new Registry(join(dir, 'registry.json'));
  const order: string[] = [];
  const sessions = new Set<string>();
  const host = new LocalHost();
  const tmux = {
    async hasSession(n: string) { return sessions.has(n); }, async listSessions() { return []; },
    async killSession(n: string) { sessions.delete(n); }, async capturePane() { return '? for shortcuts'; },
  } as unknown as Tmux;
  const notifier = { async postHome() { return 1; }, async dm() {}, async reply() {} };
  const watcher = new TranscriptWatcher(registry, host, withHandPanes(tmux, registry), notifier, config, () => 'spawner');
  const launcher = { async launch(req: LaunchRequest) { order.push('launch'); sessions.add(req.tmuxSession); return {}; } } as unknown as ClaudeLauncher;
  const provisioner = {
    async ensure(_d: string, local: string) { return { bot: { userId: `@${local}:test` }, created: true }; },
    async credentials(userId: string) { order.push('credentials'); return { homeserver: 'https://h', user_id: userId, device_id: 'HANDNEW1', access_token: 't' }; },
    async subscribe() { order.push('join'); },
  } as unknown as Provisioner;
  const actions = new SpawnerActions({
    config, registry, host, tmux, launcher, provisioner, notifier, watcher, realm: 'test',
    prepareDevice: async (p) => { order.push(`device:${p.storeDir.endsWith('matrix-store')}`); },
    shareHistory: async (room, user, device) => { order.push(`share:${room}:${user}:${device}`); return share(room, user, device); },
  });
  const run = (body: string) => actions.run({ body, cmd: parseCommand(body), where: home, invoker: { kind: 'user', userId: '@mk:test', name: 'mk' } });
  return { config, order, run };
}

test('a new hand: its device is ready before it joins, then it gets the room\'s earlier keys, then it starts', async () => {
  const f = fixture(async () => ({ shared: true, sessions: 10 }));
  const r = await f.run('spawn opus-5-5 name=scout');
  assert.deepEqual(f.order, ['credentials', 'device:true', 'join', 'share:!home:test:@cc-scout:test:HANDNEW1', 'launch']);
  assert.match(r.content, /Earlier messages: 10 room key\(s\) shared with it\./);
});

test('when nothing can be shared the reply says why; the hand still starts', async () => {
  const f = fixture(async () => ({ shared: false, reason: "the room's history visibility is joined, not shared" }));
  const r = await f.run('spawn opus-5-5 name=scout');
  assert.match(r.content, /Spawned/);
  assert.match(r.content, /Earlier messages not shared: the room's history visibility is joined, not shared\./);
  const g = fixture(async () => { throw new Error('matrix-mcp is not running'); });
  assert.match((await g.run('spawn opus-5-5 name=scout')).content, /Earlier messages not shared: matrix-mcp is not running/);
});

test('shareHistory: false turns sharing off', async () => {
  const f = fixture(async () => ({ shared: true, sessions: 1 }), { shareHistory: false });
  const r = await f.run('spawn opus-5-5 name=scout');
  assert.ok(!f.order.some((s) => s.startsWith('share:')));
  assert.doesNotMatch(r.content, /Earlier messages/);
});

test('a hand trusts room key bundles from the spawner only (MATRIX_MCP_HISTORY_FROM)', () => {
  const cfg = testConfig(tmp(), { spawnerUserId: '@cc-spawner:test' });
  assert.equal(matrixEnv(cfg, handPaths(cfg.handsDir, 'cc-x')).MATRIX_MCP_HISTORY_FROM, '@cc-spawner:test');
  assert.equal(matrixEnv(testConfig(tmp()), handPaths('/h', 'cc-x')).MATRIX_MCP_HISTORY_FROM, undefined);
});
