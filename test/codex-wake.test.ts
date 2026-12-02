import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addressed, CodexWake } from '../src/codex-wake.js';
import { QUEUE_FAILURE } from '../src/codex.js';
import type { IncomingMessage } from '../src/mcpl-client.js';
import type { Registry, BotEntry } from '../src/registry.js';

const HAND = '@cc-cx-scout:test';
const message = (ts: number, mentioned = false, extra: Partial<IncomingMessage> = {}): IncomingMessage => ({
  channelId: 'matrix:!home:test', messageId: `$m${ts}`, roomId: '!home:test', sender: '@tester:test', senderName: 'Tester',
  body: String(ts), mentionedUserIds: mentioned ? [HAND] : [], timestampMs: ts, isPrivate: false, undecryptable: false, tags: [], ...extra,
});

const hand = () => ({ engine: 'codex', status: 'alive', roomId: '!home:test', roomName: 'home', botUserId: HAND, sessionId: 'id', model: 'gpt-6.1-sol', personaName: '[cx-gpt-6-1-sol/d] scout', suffix: 'scout' } as BotEntry);

function fixture(queue = async (_text: string) => {}, now = Date.now, e = hand()) {
  const posts: string[] = [], queued: string[] = [];
  const wake = new CodexWake({ alive: () => [e] } as unknown as Registry,
    { async postHome(_e, text) { posts.push(text); return 1; }, async reply() {}, async dm() {} },
    () => 'Codex scout',
    async (_e, text) => { queued.push(text); await queue(text); }, async () => {}, now);
  return { wake, posts, queued, e };
}

test('addressed: intentional mentions decide; else the id, localpart or display name as a word', () => {
  const e = hand();
  assert.ok(addressed(e, message(1, true)));
  assert.ok(!addressed(e, message(1, false)));
  // A client that says it mentions nobody is believed, whatever the text says.
  assert.ok(!addressed(e, message(1, false, { body: 'hey @cc-cx-scout:test' })));
  for (const body of ['hey @cc-cx-scout:test look', 'cc-cx-scout: look', 'Codex scout, look']) {
    assert.ok(addressed(e, message(1, false, { body, mentionedUserIds: undefined }), 'Codex scout'), body);
  }
  for (const body of ['cc-cx-scouting', 'Codex scouts', 'nothing here']) {
    assert.ok(!addressed(e, message(1, false, { body, mentionedUserIds: undefined }), 'Codex scout'), body);
  }
});

test('addressed: only the home room, never itself, edits, undecryptable, or a stopped or Claude hand', () => {
  const e = hand();
  assert.ok(!addressed(e, message(1, true, { roomId: '!other:test' })));
  assert.ok(!addressed(e, message(1, true, { sender: HAND })));
  assert.ok(!addressed(e, message(1, true, { editOf: '$old' })));
  assert.ok(!addressed(e, message(1, true, { undecryptable: true })));
  assert.ok(!addressed({ ...e, status: 'reaped' } as BotEntry, message(1, true)));
  assert.ok(!addressed({ ...e, engine: 'claude' } as BotEntry, message(1, true)));
});

test('a mention is queued with its sender, room, thread and message id; another hand mentioning counts', async () => {
  const f = fixture();
  f.wake.onMessage(message(5, true, { body: 'what is 6*7?', threadId: '$root' }));
  f.wake.onMessage(message(6, true, { sender: '@cc-alpha:test', senderName: 'CC opus-5-5 alpha', body: 'and you?' }));
  await f.wake.drain();
  assert.deepEqual(f.queued, [
    'From Tester (@tester:test) in "home" (!home:test, thread $root), message $m5:\nwhat is 6*7?',
    'From CC opus-5-5 alpha (@cc-alpha:test) in "home" (!home:test), message $m6:\nand you?',
  ]);
});

test('messages at or before the catch-up boundary are the hand\'s own backscroll, not the queue\'s', async () => {
  const e = { ...hand(), codexCatchupThrough: 10 } as BotEntry;
  const f = fixture(async () => {}, Date.now, e);
  for (const ts of [9, 10, 11]) f.wake.onMessage(message(ts, true));
  await f.wake.drain();
  assert.equal(f.queued.length, 1);
  assert.match(f.queued[0], /\n11$/);
});

test('ambient burst cannot fill addressed backlog; newest real mention survives intake coalescing', async () => {
  const f = fixture();
  for (let ts = 1; ts <= 25; ts++) f.wake.onMessage(message(ts));
  f.wake.onMessage(message(26, true));
  await f.wake.drain();
  assert.equal(f.queued.length, 1);
  assert.match(f.queued[0], /\n26$/);
  assert.deepEqual(f.posts, []);
});

test('ambient-only overflow never posts public failures', async () => {
  const f = fixture();
  for (let ts = 1; ts <= 25; ts++) f.wake.onMessage(message(ts));
  await f.wake.drain();
  assert.deepEqual(f.queued, []);
  assert.deepEqual(f.posts, []);
});

test('a queue failure posts the fixed notice, never its details', async () => {
  const f = fixture(async () => { throw new Error('codex: secret detail'); });
  f.wake.onMessage(message(1, true));
  await f.wake.drain();
  assert.deepEqual(f.posts, [QUEUE_FAILURE]);
});

test('confirmed wake overflow notices coalesce per hand per interval', async () => {
  let release!: () => void;
  const blocked = new Promise<void>((r) => { release = r; });
  let now = 0;
  const f = fixture(async () => blocked, () => now);
  const send = async (ts: number) => {
    f.wake.onMessage(message(ts, true));
    await new Promise<void>((r) => setImmediate(r));
  };
  for (let ts = 1; ts <= 25; ts++) await send(ts);
  assert.deepEqual(f.posts, [QUEUE_FAILURE]);
  now = 59_999;
  await send(26);
  assert.equal(f.posts.length, 1);
  now = 60_000;
  await send(27);
  await send(28);
  assert.deepEqual(f.posts, [QUEUE_FAILURE, QUEUE_FAILURE]);
  release();
  await f.wake.drain();
  assert.equal(f.queued.length, 20);
});
