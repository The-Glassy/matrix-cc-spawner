import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { after } from 'node:test';
import { SpawnerActions, type Invocation } from '../src/actions.js';
import type { Invoker, Where } from '../src/auth.js';
import { parseCommand, modelsListing } from '../src/commands.js';
import { LocalHost } from '../src/host.js';
import { ClaudeLauncher } from '../src/launcher.js';
import type { Notifier } from '../src/notifier.js';
import type { BotIdentity, Provisioner } from '../src/provision.js';
import { Registry } from '../src/registry.js';
import { Tmux } from '../src/tmux.js';
import { TranscriptWatcher, transcriptPath } from '../src/transcript-watch.js';
import { integrationTest as test, integrationEnabled, testConfig, tmp } from './helpers.js';

class FakeProvisioner {
  bots = new Map<string, BotIdentity>();
  subscribed: [string, string][] = [];
  logins: string[] = [];
  failSubscribe = false;
  async ensure(_display: string, localpart: string) {
    const existing = this.bots.get(localpart);
    if (existing) return { bot: existing, created: false };
    const bot = { userId: `@${localpart}:test` };
    this.bots.set(localpart, bot);
    return { bot, created: true };
  }
  async credentials(userId: string, recorded: { device_id: string } | undefined) {
    this.logins.push(userId);
    return { homeserver: 'https://matrix.test', user_id: userId, device_id: recorded?.device_id ?? 'HANDTEST', access_token: `token-${userId}` };
  }
  async subscribe(userId: string, roomId: string) {
    if (this.failSubscribe) throw new Error('subscription refused');
    this.subscribed.push([userId, roomId]);
  }
}

class FakeNotifier implements Notifier {
  posts: string[] = [];
  async postHome(_e: unknown, content: string) {
    this.posts.push(content);
    return this.posts.length;
  }
  async reply(_w: Where, content: string) {
    this.posts.push(content);
  }
  async dm(_u: string[], content: string) {
    this.posts.push(content);
  }
}

const dir = tmp();
const cfg = testConfig(dir);
const host = new LocalHost();
const tmux = new Tmux(host, cfg.tmuxSocket);
const registry = new Registry(join(dir, 'registry.json'));
const provisioner = new FakeProvisioner();
const notifier = new FakeNotifier();
const watcher = new TranscriptWatcher(registry, host, tmux, notifier, { agentsHome: cfg.agentsHome, projectDir: cfg.projectDir }, () => 'CC Spawner');
const actions = new SpawnerActions({
  config: cfg,
  registry,
  host,
  tmux,
  provisioner: provisioner as unknown as Provisioner,
  launcher: new ClaudeLauncher(cfg, tmux),
  notifier,
  watcher,
  realm: 'test',
  codexBoundary: async () => 0,
});
after(async () => {
  if (!integrationEnabled) return;
  for (const s of await tmux.listSessions()) await tmux.killSession(s);
});

const tester: Invoker = { userId: '@tester:test', name: 'Tester', kind: 'user' };
const home: Where = { kind: 'room', roomId: '!home:test', roomName: 'cc-hands' };
const run = (text: string, where: Where = home, invoker: Invoker = tester) =>
  actions.run({ cmd: parseCommand(text), body: text, where, invoker } satisfies Invocation);

test('spawn provisions a Matrix user, writes its files and starts claude', async () => {
  const r = await run('spawn opus-5-5 name=Scout effort=high');
  assert.match(r.content, /Spawned \*\*\[cc-opus-5-5\/h\] Scout\*\* as @cc-scout:test/);
  const e = registry.findAlive('scout')!;
  assert.equal(e.status, 'alive');
  assert.equal(e.botUserId, '@cc-scout:test');
  assert.equal(e.roomId, '!home:test');
  assert.deepEqual(provisioner.subscribed, [['@cc-scout:test', '!home:test']]);
  assert.ok(await tmux.hasSession('cc-scout'));

  const handDir = join(cfg.handsDir, 'cc-scout');
  assert.equal(statSync(join(handDir, 'matrix.json')).mode & 0o777, 0o600);
  assert.equal(JSON.parse(readFileSync(join(handDir, 'matrix.json'), 'utf8')).access_token, 'token-@cc-scout:test');
  const bridge = JSON.parse(readFileSync(join(handDir, 'mcpl-bridge.json'), 'utf8'));
  const m = bridge.servers.matrix;
  assert.deepEqual(m.openChannels, ['matrix:!home:test']);
  assert.equal(m.openChannelsOnly, true);
  assert.equal(m.reconnect, true);
  assert.deepEqual(m.dmAllowlist, ['@tester:test']);
  // matrix-mcp's matrix.messaging uses: all granted, or the bridge disables the set and the hand goes deaf.
  for (const use of ['channels.register', 'channels.lifecycle', 'channels.publish', 'channels.incoming',
    'channels.typing', 'tools']) {
    assert.ok(m.grant.includes(use), `grant lacks ${use}`);
  }
  assert.ok(!m.grant.includes('contextHooks.beforeInference.inject.system'), 'no system-prompt injection');
  assert.equal(m.transport.env.MATRIX_MCP_CONFIG, join(handDir, 'matrix.json'));
  assert.equal(m.transport.env.MATRIX_MCP_DATA_DIR, join(handDir, 'matrix-store'));
  assert.ok(!JSON.stringify(bridge).includes('token-'), 'the token is in matrix.json only');
  assert.match(readFileSync(join(handDir, 'seed.md'), 'utf8'), /home is the room "cc-hands" \(!home:test/);

  const launched = JSON.parse(readFileSync(join(dir, `run-${e.sessionId}.json`), 'utf8'));
  assert.ok(launched.argv.includes('--session-id'));
  assert.deepEqual(launched.argv.slice(-3, -1), ['--effort', 'high']);
});

test('a busy name, a DM spawn and a hand driving the spawner are refused', async () => {
  assert.match((await run('spawn opus-5-5 name=scout')).content, /is taken/);
  assert.match((await run('spawn opus-5-5', { kind: 'dm', roomId: '!dm:test', userIds: ['@tester:test'] })).content, /not from a direct chat/);
  const hand: Invoker = { userId: '@cc-scout:test', name: 'CC opus-5-5 Scout', kind: 'resident' };
  assert.match((await run('list', home, hand)).content, /cannot drive/);
});

test('unauthorized users and rooms are refused', async () => {
  assert.match((await run('list', home, { userId: '@outsider:test', name: 'Outsider', kind: 'user' })).content, /Not authorized/);
  const elsewhere: Where = { kind: 'room', roomId: '!general:test', roomName: 'general' };
  cfg.allowedRooms = ['!home:test'];
  assert.match((await run('list', elsewhere)).content, /not allow-listed/);
});

test('list shows the hand; stop kills it and keeps the identity', async () => {
  assert.match((await run('list')).content, /\*\*scout\*\*.*claude-opus-5-5.*\[cc-hands\]\(https:\/\/matrix\.to\/#\/!home%3Atest\)/);
  const r = await run('stop scout');
  assert.match(r.content, /Stopped/);
  assert.equal(await tmux.hasSession('cc-scout'), false);
  assert.equal(registry.findAlive('scout'), undefined);
});

test('revival resumes the same transcript and keeps effort', async () => {
  const prior = registry.latestFor('[cc-opus-5-5] Scout')!;
  const t = transcriptPath(cfg.agentsHome, prior.workDir!, prior.sessionId);
  const logins = provisioner.logins.length;
  cfg.allowedRooms = ['!home:test', '!new:test'];
  mkdirSync(dirname(t), { recursive: true });
  writeFileSync(t, '{"type":"user"}\n');

  const r = await run('spawn opus-5-5 name=scout', { kind: 'room', roomId: '!new:test', roomName: 'new room' });
  assert.match(r.content, /Revived/);
  const e = registry.findAlive('scout')!;
  assert.equal(e.sessionId, prior.sessionId);
  assert.equal(e.effort, 'high');
  assert.equal(e.roomId, '!new:test');
  assert.equal(e.botUserId, '@cc-scout:test', 'same Matrix user reused');
  assert.equal(provisioner.logins.length, logins + 1);
  assert.deepEqual(provisioner.subscribed.at(-1), ['@cc-scout:test', '!new:test']);
  assert.equal(JSON.parse(readFileSync(join(cfg.handsDir, 'cc-scout', 'mcpl-bridge.json'), 'utf8')).servers.matrix.openChannels[0], 'matrix:!new:test');
  assert.equal(e.transcriptOffset, statSync(t).size, 'history is not replayed by the watcher');
  const launched = JSON.parse(readFileSync(join(dir, `run-${e.sessionId}.json`), 'utf8'));
  assert.ok(launched.argv.includes('--resume'));
  assert.match(readFileSync(join(cfg.handsDir, 'cc-scout', 'seed.md'), 'utf8'), /You're back/);
  await run('stop scout');
});

test('a failed spawn is recorded as failed and leaves no session', async () => {
  provisioner.failSubscribe = true;
  try {
    const r = await run('spawn sonnet-5-5 name=broken');
    assert.match(r.content, /failed: subscription refused.*kept/s);
    const e = registry.all().find((x) => x.suffix === 'broken')!;
    assert.equal(e.status, 'failed');
    assert.equal(await tmux.hasSession('cc-broken'), false);
    assert.equal(registry.busy('broken'), undefined, 'a failed name is free for a retry');
  } finally {
    provisioner.failSubscribe = false;
  }
});

test('capacity counts alive and provisioning hands', async () => {
  const small = new SpawnerActions({
    config: { ...cfg, maxSessions: 0 },
    registry,
    host,
    tmux,
    provisioner: provisioner as unknown as Provisioner,
    launcher: new ClaudeLauncher(cfg, tmux),
    notifier,
    watcher,
    realm: 'x',
  });
  const r = await small.run({ cmd: parseCommand('spawn opus-5-5'), body: '', where: home, invoker: tester });
  assert.match(r.content, /At capacity/);
});

test('peek is private and shows the terminal', async () => {
  await run('spawn opus-5-5 name=peeky');
  const r = await run('peek peeky');
  assert.equal(r.private, true);
  assert.match(r.content, /bypass permissions on/);
  await run('stop peeky');
});

test('activity from a hand updates lastActivity and firstPostAt', async () => {
  await run('spawn opus-5-5 name=talker');
  const e = registry.findAlive('talker')!;
  assert.equal(e.firstPostAt, undefined);
  assert.ok(actions.isHand(e.botUserId));
  actions.noteActivity(e.botUserId, 'message', Date.now());
  assert.ok(registry.findAlive('talker')!.firstPostAt);
  await run('stop talker');
  assert.ok(!existsSync(join(dir, 'pwned')));
});

test('Codex spawn and revival use discovered id, fresh fallback, and tmux controls', async () => {
  const bin = join(dir, 'fake-codex');
  cfg.codexBin = bin;
  writeFileSync(bin, `#!/usr/bin/env node
const fs=require('fs'),path=require('path'),crypto=require('crypto');
const args=process.argv.slice(2);
const boundary=args.indexOf('--');
const id=args[0]==='resume'?args[boundary+1]:crypto.randomUUID();
const root=path.join(process.env.HOME,'.codex/sessions');
fs.mkdirSync(root,{recursive:true});
fs.writeFileSync(path.join(root,'rollout-'+id+'.jsonl'),JSON.stringify({type:'session_meta',payload:{id,cwd:process.cwd(),timestamp:new Date().toISOString()}})+'\\n');
console.log('Ask Codex to do anything');
process.stdin.resume();
setInterval(()=>{},1000);
`, { mode: 0o700 });
  const first = await run('spawn gpt-5 name=cxtest');
  assert.match(first.content, /Spawned/);
  const entry = registry.findAlive('cxtest')!;
  assert.equal(entry.engine, 'codex');
  assert.match(entry.sessionId, /^[0-9a-f-]{36}$/);
  const id = entry.sessionId;
  assert.equal(entry.harness, 'cx');
  assert.match((await run('peek cxtest')).content, /Ask Codex/);
  assert.match((await run('press cxtest hello enter')).content, /Sent/);
  await run('stop cxtest');
  assert.match((await run('spawn gpt-5 name=cxtest')).content, /Revived/);
  assert.equal(registry.findAlive('cxtest')!.sessionId, id);
  await run('stop cxtest');
  registry.update(registry.latestFor(entry.personaName)!, { sessionId: '' });
  assert.match((await run('spawn gpt-5 name=cxtest')).content, /starts fresh/);
  assert.notEqual(registry.findAlive('cxtest')!.sessionId, id);
  await run('stop cxtest');
});

test('models and help models return the capability listing through actions', async () => {
  const direct = await run('models');
  assert.equal(direct.content, modelsListing());
  assert.deepEqual(await run('help models'), direct);
  assert.match((await run('help')).content, /Codex efforts:/);
});
