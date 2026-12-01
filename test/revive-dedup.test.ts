import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { CodexWake } from '../src/codex-wake.js';
import { buildResumePrompt, buildSeedPrompt } from '../src/handfiles.js';
import { Registry, type BotEntry } from '../src/registry.js';
import type { IncomingMessage } from '../src/mcpl-client.js';
import { HOME_ROOM, homeWhere, tester, tmp } from './helpers.js';

const HAND = '@cc-cx-test:test';
/** A home-room message mentioning the hand; its server time doubles as its order (Zulip's id). */
const message = (id: number, mentioned = true): IncomingMessage => ({ channelId: `matrix:${HOME_ROOM.roomId}`, messageId: `$m${id}`,
  roomId: HOME_ROOM.roomId, sender: tester.userId, senderName: 'Tester', body: String(id), timestampMs: id,
  mentionedUserIds: mentioned ? [HAND] : [], isPrivate: false, undecryptable: false, tags: [] });
const device = { homeserver: 'https://offline.invalid', user_id: HAND, device_id: 'HANDTEST', access_token: 'fake' };

test('baseline reproduction: resume backscroll and live wake overlap', async () => {
  const registry = new Registry(join(tmp(), 'registry.json'));
  const e = { engine: 'codex', status: 'alive', ...HOME_ROOM, botUserId: HAND, sessionId: 'id' } as BotEntry;
  registry.add(e);
  const m = { ...message(11), body: 'question' };
  const seed = buildResumePrompt({ personaName: 'hand', userId: HAND, ...HOME_ROOM, realm: 'offline' });
  const deliveries: string[] = [];
  const wake = new CodexWake(registry, { async postHome() { return 1; }, async reply() {}, async dm() {} },
    () => 'Codex test', async () => { deliveries.push('queue'); }, async () => {});
  wake.onMessage(m);
  // Deterministic fake reader follows the unbounded production resume instruction.
  assert.match(seed, /catch up on the recent backscroll/);
  deliveries.push('backscroll');
  await wake.drain();
  assert.deepEqual(deliveries, ['backscroll', 'queue']);
});

import { readFileSync } from 'node:fs';
import { SpawnerActions } from '../src/actions.js';
import { parseCommand } from '../src/commands.js';
import { LocalHost } from '../src/host.js';
import type { Tmux } from '../src/tmux.js';
import type { Provisioner } from '../src/provision.js';
import type { ClaudeLauncher } from '../src/launcher.js';
import type { TranscriptWatcher } from '../src/transcript-watch.js';
import { testConfig } from './helpers.js';

for (const resume of [false, true]) test(`${resume ? 'revive' : 'fresh'} production startup partitions catch-up and buffered/live mentions`, async () => {
  const dir = tmp();
  const config = testConfig(dir);
  const registry = new Registry(join(dir, 'registry.json'));
  const host = new LocalHost();
  const realExec = host.exec.bind(host);
  host.exec = async (file, args, opts) => args[1]?.includes('discoverRollout')
    ? { stdout: '12345678-1234-1234-1234-123456789abc', stderr: '' }
    : realExec(file, args, opts);
  if (resume) registry.add({ suffix: 'test', personaName: '[cx-gpt-5] test', nameScheme: 'bracket-v1',
    engine: 'codex', model: 'gpt-5', botUserId: HAND, status: 'reaped', ...HOME_ROOM,
    sessionId: '12345678-1234-1234-1234-123456789abc', tmuxSession: 'cx-gpt-5-test',
    handDir: join(dir, 'prior'),
  } as BotEntry);
  const queued: number[] = [];
  const notifier = { async postHome() { return 1; }, async reply() {}, async dm() {} };
  const wake = new CodexWake(registry, notifier, () => 'Codex test',
    async (e, text) => { assert.equal(e.status, 'alive'); assert.ok(e.sessionId); queued.push(Number(text.split('\n').at(-1))); }, async () => {});
  let running = false;
  let seed = '';
  const tmux = {
    async hasSession() { return running; },
    async newSession() {
      running = true;
      const e = registry.provisioning()[0];
      seed = readFileSync(e.seedFile, 'utf8');
      wake.onMessage(message(11)); // after snapshot, before readiness
      await Promise.resolve();
      assert.deepEqual(queued, []);
    },
    async capturePane() { return 'Ask Codex to do anything'; },
  } as unknown as Tmux;
  const actions = new SpawnerActions({ config, registry, host, tmux, notifier,
    launcher: {} as ClaudeLauncher, watcher: {} as TranscriptWatcher,
    provisioner: { async ensure() { return { bot: { userId: HAND }, created: !resume }; },
      async subscribe() {}, async credentials() { return device; },
    } as unknown as Provisioner,
    realm: 'offline', codexWake: wake,
    codexBoundary: async () => { wake.onMessage(message(10)); return 10; },
  });
  const result = await actions.run({ cmd: parseCommand('spawn gpt-5 name=test'), body: '',
    where: homeWhere, invoker: tester });
  assert.match(result.content, resume ? /Revived/ : /Spawned/);
  await wake.drain();
  assert.deepEqual(queued, [11]);
  // The boundary is server time: message "10" was sent at epoch ms 10.
  assert.ok(seed.includes(`Catch-up boundary: messages sent at or before ${new Date(10).toISOString()}.`));
  assert.match(seed, /only still-unanswered mentions/);
  assert.ok(seed.includes('When answering a message, mention its sender that way so they are notified.'));
  assert.ok(seed.includes('put their Matrix id'));
  assert.match(seed, /do not repeat answers already in your earlier conversation or backscroll/);
  assert.match(seed, /Messages after the boundary belong exclusively to the spawner's wake queue/);
  // Fake reader obeys the seed contract: pre-stop answered 8 is context;
  // unanswered pre-stop 9 and downtime/startup 10 are catch-up-owned.
  const backscroll = [8, 9, 10, 11].filter((id) => id <= 10 && id !== 8);
  wake.onMessage(message(10)); // delayed event at the inclusive boundary
  wake.onMessage(message(12)); // normal live wake
  await wake.drain();
  assert.deepEqual([...backscroll, ...queued], [9, 10, 11, 12]);
  const reloaded = new Registry(join(dir, 'registry.json'));
  reloaded.load();
  assert.equal(reloaded.alive()[0].codexCatchupThrough, 10);
});

test('failed startup releases buffered intake without queueing; Claude is excluded', async () => {
  const registry = new Registry(join(tmp(), 'registry.json'));
  const e = { engine: 'codex', status: 'provisioning', ...HOME_ROOM, botUserId: HAND } as BotEntry;
  const claude = { ...e, engine: 'claude', status: 'alive' } as BotEntry;
  registry.add(e); registry.add(claude);
  let reads = 0;
  // Addressing is decided after startup: the display-name lookup counts those decisions.
  const wake = new CodexWake(registry, { async postHome() { return 1; }, async reply() {}, async dm() {} },
    () => { reads++; return undefined; }, async () => { assert.fail('must not queue'); }, async () => {});
  wake.onMessage(message(11));
  registry.update(e, { status: 'failed' });
  wake.ready(e);
  await wake.drain();
  assert.equal(reads, 0);
});

test('Claude seed and resume prompts stay byte-identical (Matrix snapshots) and carry no Codex catch-up rule', () => {
  const ctx = { personaName: 'hand', userId: '@cc-hand:test', roomName: 'home', roomId: '!home:test', realm: 'offline' };
  // SHA-256 snapshots of the Matrix prompts (the Zulip ones of 67bca6e no longer apply).
  const cases = [
    [buildSeedPrompt(ctx), 'c74d6caf1624647ca1792c5e2028c21f1bb4c421dbfb00f126056d45f1d643f6'],
    [buildResumePrompt(ctx), 'cbf0d0026815ff726a162acf00e540fc04162c8ec61f341c56909dcab0fee587'],
    [buildResumePrompt({ ...ctx, awaySince: 'yesterday' }), '65a3d1033a7d12536f0b883cdd4a101c492974cfd10edab7f823cc5d10b88eb1'],
  ];
  for (const [prompt, hash] of cases) {
    assert.equal(createHash('sha256').update(prompt).digest('hex'), hash);
    assert.ok(!prompt.includes('Catch-up boundary') && !prompt.includes('wake queue'));
  }
});

for (const [label, boundary] of [
  ['valid', async () => 10],
  ['rejected', async () => { throw new Error('lookup failed'); }],
  ['missing', undefined],
  ...[-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, undefined, '12'].map((value) =>
    [`invalid ${String(value)}`, async () => value] as const),
] as const) test(`Codex revive: ${label} boundary controls launch and releases intake`, { timeout: 2000 }, async (t) => {
  const valid = label === 'valid';
  const diagnostics = t.mock.method(console, 'error', () => {});
  const dir = tmp();
  const config = testConfig(dir);
  const registry = new Registry(join(dir, 'registry.json'));
  registry.add({ suffix: 'test', personaName: '[cx-gpt-5] test', nameScheme: 'bracket-v1',
    engine: 'codex', model: 'gpt-5', botUserId: HAND, status: 'reaped', ...HOME_ROOM,
    sessionId: '12345678-1234-1234-1234-123456789abc', tmuxSession: 'cx-gpt-5-test',
    handDir: join(dir, 'prior'),
  } as BotEntry);
  const notifier = { async postHome() { return 1; }, async reply() {}, async dm() {} };
  let reads = 0;
  let launches = 0;
  let releases = 0;
  let running = false;
  const wake = new CodexWake(registry, notifier,
    () => { reads++; return undefined; },
    async () => { assert.fail('failed revive must not queue'); }, async () => {});
  const ready = wake.ready.bind(wake);
  const releasedStatuses: string[] = [];
  wake.ready = (entry) => { releases++; releasedStatuses.push(entry.status); ready(entry); };
  const actions = new SpawnerActions({ config, registry, host: new LocalHost(), notifier,
    tmux: {
      async hasSession() { return running; },
      async newSession() { launches++; running = true; },
      async capturePane() { return 'Ask Codex to do anything'; },
      async killSession() { running = false; },
    } as unknown as Tmux,
    launcher: { async launch() { launches++; } } as unknown as ClaudeLauncher,
    watcher: {} as TranscriptWatcher,
    provisioner: {
      async ensure() {
        // Intake really waits while the action is provisioning, even if the
        // boundary callback is absent. drain() below detects a leaked waiter.
        wake.onMessage(message(11));
        await Promise.resolve();
        return { bot: { userId: HAND }, created: false };
      },
      async subscribe() {},
      async credentials() { return device; },
    } as unknown as Provisioner,
    realm: 'offline', codexWake: wake,
    // Invalid external values deliberately exercise the runtime guard.
    codexBoundary: boundary as (() => Promise<number>) | undefined,
  });
  const result = await actions.run({ cmd: parseCommand('spawn gpt-5 name=test'), body: '',
    where: homeWhere, invoker: tester });
  assert.match(result.content, valid ? /Revived/ : /Codex launch failed/);
  assert.equal(launches, valid ? 1 : 0);
  const persisted = new Registry(join(dir, 'registry.json'));
  persisted.load();
  assert.equal(persisted.latestFor('[cx-gpt-5] test')!.codexCatchupThrough, valid ? 10 : undefined);
  const errors = diagnostics.mock.calls.map(call => (call.arguments[0] as Error).message);
  assert.deepEqual(errors, valid ? [] : [label === 'rejected' ? 'lookup failed'
    : label === 'missing' ? 'Codex catch-up boundary unavailable' : 'Invalid Codex catch-up boundary']);
  assert.equal(releases, 1);
  assert.deepEqual(releasedStatuses, [valid ? 'alive' : 'failed']);
  await wake.drain();
  assert.equal(reads, valid ? 1 : 0);
  assert.equal(registry.provisioning().length, 0);
  assert.equal(registry.alive().length, valid ? 1 : 0);
});
