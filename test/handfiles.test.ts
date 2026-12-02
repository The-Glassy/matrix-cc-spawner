import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  buildCodexPrompt, buildResumePrompt, buildSeedPrompt, HAND_GRANT, HAND_TOOLS, handPaths, matrixEnv, renderBridgeConfig, roomChannelId, writeHandFiles,
} from '../src/handfiles.js';
import { LocalHost } from '../src/host.js';
import { testConfig, tmp } from './helpers.js';

const ROOM = '!home:test';

test('the bridge runs the hand\'s own matrix-mcp, with its own config, store and state', () => {
  const cfg = testConfig(tmp());
  const p = handPaths(cfg.handsDir, 'cc-scout');
  const bridge = renderBridgeConfig(cfg, ROOM, p) as { servers: Record<string, { transport: { command: string; args: string[]; env: Record<string, string> } } & Record<string, unknown>> };
  assert.deepEqual(Object.keys(bridge.servers), ['matrix']);
  const server = bridge.servers.matrix;
  assert.equal(server.transport.command, cfg.matrixMcpBin);
  assert.deepEqual(server.transport.args, ['serve']);
  const env = server.transport.env;
  assert.equal(env.MATRIX_MCP_CONFIG, join(cfg.handsDir, 'cc-scout', 'matrix.json'));
  assert.equal(env.MATRIX_MCP_DATA_DIR, join(cfg.handsDir, 'cc-scout', 'matrix-store'));
  assert.equal(env.MATRIX_MCPL_STATE_DIR, join(cfg.handsDir, 'cc-scout', 'matrix-state'));
  assert.equal(env.MATRIX_MCPL_ATTACHMENT_DIR, join(cfg.handsDir, 'cc-scout', 'attachments'));
  assert.equal(env.HOME, cfg.agentsHome);
  assert.equal(env.MATRIX_MCPL_BOT_CHAIN_LIMIT, '30', 'bots stop waking each other after 30 bot messages in a row');
  // No secret in the bridge config: the token is in matrix.json only.
  assert.ok(!JSON.stringify(bridge).includes('token'));
  assert.deepEqual(server.openChannels, [roomChannelId(ROOM)]);
  assert.equal(roomChannelId(ROOM), 'matrix:!home:test');
  assert.equal(server.openChannelsOnly, true);
  assert.equal(server.reconnect, true);
  assert.deepEqual(server.grant, HAND_GRANT);
});

test('a hand accepts invitations from the people and agents allowed to drive the spawner; direct chats from people', () => {
  const cfg = testConfig(tmp(), { allowedUsers: ['@mk:test'], allowedResidents: ['@glassy:test', '*'] });
  const p = handPaths(cfg.handsDir, 'cc-scout');
  assert.equal(matrixEnv(cfg, p).MATRIX_MCPL_INVITE_FROM, '@mk:test,@glassy:test');
  const bridge = renderBridgeConfig(cfg, ROOM, p) as { servers: { matrix: { dmAllowlist: string[] } } };
  assert.deepEqual(bridge.servers.matrix.dmAllowlist, ['@mk:test']);
  const explicit = testConfig(tmp(), { handInviteFrom: ['@mk:test'], handDmAllowlist: [] });
  assert.equal(matrixEnv(explicit, p).MATRIX_MCPL_INVITE_FROM, '@mk:test');
  assert.deepEqual((renderBridgeConfig(explicit, ROOM, p) as { servers: { matrix: { dmAllowlist: string[] } } }).servers.matrix.dmAllowlist, []);
});

test('hands get conversation tools only: no joining, inviting, moderating or renaming', () => {
  const cfg = testConfig(tmp());
  const tools = matrixEnv(cfg, handPaths(cfg.handsDir, 'cc-scout')).MATRIX_MCP_TOOLS.split(',');
  assert.deepEqual(tools, HAND_TOOLS);
  for (const tool of ['matrix_send_message', 'matrix_read_room_recent', 'matrix_reply', 'matrix_react', 'matrix_save_media']) assert.ok(tools.includes(tool), tool);
  for (const tool of ['matrix_join_room', 'matrix_leave_room', 'matrix_invite_user', 'matrix_kick_user', 'matrix_ban_user',
    'matrix_set_display_name', 'matrix_create_room', 'matrix_create_dm', 'matrix_set_power_level', 'matrix_upload_media']) assert.ok(!tools.includes(tool), tool);
});

test('agents are tagged as bots: botUsers, else the hands namespace', () => {
  const p = handPaths('/h', 'cc-scout');
  assert.equal(matrixEnv(testConfig(tmp()), p).MATRIX_MCPL_BOT_USERS, '@cc-.*');
  assert.equal(matrixEnv(testConfig(tmp(), { botUsers: '@(cc-.*|glassy):test' }), p).MATRIX_MCPL_BOT_USERS, '@(cc-.*|glassy):test');
});

test('hand files: credentials 0600, store and state dirs, a revival keeps its directory', async () => {
  const cfg = testConfig(tmp());
  const creds = { homeserver: 'https://matrix.test', user_id: '@cc-scout:test', device_id: 'HANDAB12', access_token: 'tok' };
  const p = await writeHandFiles(new LocalHost(), cfg, 'cc-scout', ROOM, creds, 'hello\n');
  assert.deepEqual(JSON.parse(readFileSync(p.matrixConfig, 'utf8')), creds);
  assert.equal(statSync(p.matrixConfig).mode & 0o777, 0o600);
  assert.equal(statSync(p.bridgeConfig).mode & 0o777, 0o600);
  assert.equal(readFileSync(p.seed, 'utf8'), 'hello\n');
  for (const dir of [p.storeDir, p.stateDir, p.attachmentDir]) assert.ok(statSync(dir).isDirectory());
  const elsewhere = join(cfg.handsDir, 'legacy-dir');
  const again = await writeHandFiles(new LocalHost(), cfg, 'cc-scout', ROOM, creds, 'back\n', elsewhere);
  assert.equal(again.dir, elsewhere);
});

const ctx = { personaName: 'CC opus-5-5 scout', userId: '@cc-scout:test', roomName: 'cc-hands', roomId: ROOM, realm: 'test' };

test('seeds name the hand, its home room and how to address someone', () => {
  for (const seed of [buildSeedPrompt(ctx), buildResumePrompt({ ...ctx, awaySince: '(reaped-idle)' })]) {
    assert.match(seed, /!home:test/);
    assert.match(seed, /matrix__matrix_send_message/);
    assert.match(seed, /pass it in `mentions`/);
  }
  assert.match(buildSeedPrompt(ctx), /CC opus-5-5 scout \(@cc-scout:test\)/);
  assert.match(buildResumePrompt({ ...ctx, awaySince: '(reaped-idle)' }), /You were stopped \(reaped-idle\)/);
});

test('the Codex prompt gives the catch-up boundary as server time', () => {
  const at = Date.parse('2026-12-01T10:00:00.000Z');
  const fresh = buildCodexPrompt(ctx, at, false);
  assert.match(fresh, /at or before 2026-12-01T10:00:00\.000Z/);
  assert.match(fresh, /Say hi when ready/);
  assert.doesNotMatch(buildCodexPrompt(ctx, at, true), /Say hi/);
});
