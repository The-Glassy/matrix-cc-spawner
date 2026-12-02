import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { McplLink, parseIncoming, type IncomingMessage } from '../src/mcpl-client.js';
import { MatrixNotifier, splitContent, type MatrixSender } from '../src/notifier.js';
import { tmp } from './helpers.js';

/** A stand-in matrix-mcp speaking MCPL over stdio: handshake, one room, one message, tools/call. */
const FAKE = String.raw`
const fs = require('node:fs');
const log = process.env.FAKE_LOG;
const send = (f) => process.stdout.write(JSON.stringify(f) + '\n');
let next = 1000, buf = '';
const raw = (body, extra = {}) => ({
  channelId: 'matrix:!r:test', messageId: '$m' + body, author: { id: '@mk:test', name: 'mk' }, timestamp: '2026-12-01T00:00:00Z',
  content: [{ type: 'text', text: '[r] mk (@mk:test) [message_id $m]: ' + body }], tags: ['chat:mention'],
  metadata: { roomId: '!r:test', senderId: '@mk:test', isPrivate: false, isMention: true, body, mentionedUserIds: ['@cc-spawner:test'], timestampMs: 5, ...extra },
});
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    const f = JSON.parse(line);
    if (log) fs.appendFileSync(log, (f.method ?? 'response:' + f.id) + '\n');
    if (f.method === 'initialize') send({ jsonrpc: '2.0', id: f.id, result: { capabilities: { experimental: { mcpl: { version: '0.5' } } } } });
    else if (f.method === 'featureSets/update') {
      send({ jsonrpc: '2.0', id: f.id, result: { accepted: process.env.FAKE_REFUSE ? false : true } });
      send({ jsonrpc: '2.0', id: 'mcpl-' + next++, method: 'channels/register', params: { channels: [{ id: 'matrix:!r:test', label: 'cc-test', address: { roomId: '!r:test' }, metadata: { kind: 'room' } }] } });
      send({ jsonrpc: '2.0', id: 'mcpl-' + next++, method: 'channels/incoming', params: { messages: [raw('list'), { ...raw('x'), tags: ['chat:reaction'] }] } });
      if (process.env.FAKE_EXIT) setTimeout(() => process.exit(3), 100);
    } else if (f.method === 'tools/call') {
      if (f.params.name === 'matrix_send_message') send({ jsonrpc: '2.0', id: f.id, result: { content: [{ type: 'text', text: '{"event_id":"$sent"}' }], structuredContent: { event_id: '$sent' }, isError: false } });
      else send({ jsonrpc: '2.0', id: f.id, result: { content: [{ type: 'text', text: 'room not found' }], isError: true } });
    }
  }
});
process.stdin.on('end', () => process.exit(0));
`;

function link(env: Record<string, string> = {}) {
  const dir = tmp();
  writeFileSync(join(dir, 'fake.cjs'), FAKE);
  const got: IncomingMessage[] = [];
  const l = new McplLink({ command: process.execPath, args: [join(dir, 'fake.cjs')], env: { ...env, FAKE_LOG: join(dir, 'log') } }, (m) => got.push(...m));
  return { l, got, log: () => readFileSync(join(dir, 'log'), 'utf8').trim().split('\n'), dir };
}

test('parseIncoming reads the raw metadata; reactions and deletions are not messages', () => {
  const m = parseIncoming({
    channelId: 'matrix:!r:test', messageId: '$1', author: { id: '@mk:test', name: 'mk' }, timestamp: '2026-12-01T00:00:00Z', tags: [],
    content: [{ type: 'text', text: 'x' }],
    metadata: { roomId: '!r:test', senderId: '@mk:test', isPrivate: true, body: 'list', formattedBody: '<b>list</b>', mentionedUserIds: ['@a:test', 7], timestampMs: 42, threadId: '$t', editOf: '$o' },
  })!;
  assert.deepEqual([m.body, m.formattedBody, m.mentionedUserIds, m.timestampMs, m.isPrivate, m.threadId, m.editOf, m.senderName], ['list', '<b>list</b>', ['@a:test'], 42, true, '$t', '$o', 'mk']);
  // Without intentional mentions the field stays undefined (legacy clients); without timestampMs the ISO time is used.
  const legacy = parseIncoming({ messageId: '$2', timestamp: '2026-12-01T00:00:01.000Z', metadata: { roomId: '!r:test', senderId: '@mk:test', body: 'hi' } })!;
  assert.equal(legacy.mentionedUserIds, undefined);
  assert.equal(legacy.timestampMs, Date.parse('2026-12-01T00:00:01.000Z'));
  assert.equal(parseIncoming({ messageId: '$3', tags: ['chat:reaction'], metadata: { roomId: '!r:test', senderId: '@mk:test' } }), undefined);
  assert.equal(parseIncoming({ messageId: '$4', metadata: {} }), undefined);
  const unreadable = parseIncoming({ messageId: '$5', tags: ['matrix:undecryptable'], metadata: { roomId: '!r:test', senderId: '@mk:test', body: '' } })!;
  assert.equal(unreadable.undecryptable, true);
});

test('handshake, grant, channels and incoming messages; tool results come back as JSON', async () => {
  const { l, got, log } = link();
  await l.start();
  try {
    assert.ok(l.ready && l.connectedAt > 0);
    await new Promise((r) => setTimeout(r, 200));
    assert.deepEqual([...l.channels.values()], [{ id: 'matrix:!r:test', roomId: '!r:test', label: 'cc-test', kind: 'room' }]);
    assert.equal(l.roomLabel('!r:test'), 'cc-test');
    assert.deepEqual(got.map((m) => m.body), ['list'], 'the reaction is not a message');
    assert.deepEqual(await l.callTool('matrix_send_message', { room_id: '!r:test', body: 'hi' }), { event_id: '$sent' });
    await assert.rejects(l.callTool('matrix_other', {}), /matrix_other: room not found/);
    const frames = log();
    assert.deepEqual(frames.slice(0, 3), ['initialize', 'notifications/initialized', 'featureSets/update']);
    assert.ok(frames.includes('response:mcpl-1000') && frames.includes('response:mcpl-1001'), 'server requests are answered');
  } finally {
    l.stop();
  }
});

test('a refused grant is no connection; a child that dies is restarted and delivers again', async () => {
  const { l, got } = link({ FAKE_EXIT: '1' });
  await l.start();
  try {
    await new Promise((r) => setTimeout(r, 2600));
    assert.ok(got.length >= 2, `restarted and delivered again (${got.length})`);
  } finally {
    l.stop();
  }
  const refused = link({ FAKE_REFUSE: '1' });
  const started = refused.l.start();
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(refused.l.ready, false);
  await assert.rejects(refused.l.callTool('matrix_send_message', {}), /not up/);
  refused.l.stop();
  void started;
});

class Sender implements MatrixSender {
  sent: { roomId: string; body: string; opts?: { threadId?: string; mentions?: string[] } }[] = [];
  failAt = -1;
  times = new Map<string, number>();
  async send(roomId: string, body: string, opts?: { threadId?: string; mentions?: string[] }) {
    if (this.sent.length === this.failAt) throw new Error('boom');
    this.sent.push({ roomId, body, opts });
    return `$e${this.sent.length}`;
  }
  async serverTime(_roomId: string, eventId: string) {
    if (eventId === '$e1' && this.times.has('fail')) throw new Error('no event');
    return 1000 + Number(eventId.slice(2));
  }
  async directRoom(userId: string) {
    return `!dm-${userId}`;
  }
}

test('notifier: posts carry no mentions unless asked; the first post\'s server time is returned', async () => {
  const s = new Sender();
  const n = new MatrixNotifier(s);
  assert.equal(await n.postHome({ roomId: '!r:test', roomName: 'r' }, 'hello @cc-scout:test'), 1001);
  assert.deepEqual(s.sent[0].opts, { threadId: undefined, mentions: [] }, 'a hand named in a notice is not woken');
  await n.reply({ kind: 'room', roomId: '!r:test', roomName: 'r', threadId: '$t' }, '@mk:test done', ['@mk:test']);
  assert.deepEqual(s.sent[1].opts, { threadId: '$t', mentions: ['@mk:test'] });
  await n.reply({ kind: 'dm', roomId: '!d:test', userIds: ['@mk:test'] }, 'x');
  assert.deepEqual([s.sent[2].roomId, s.sent[2].opts?.threadId], ['!d:test', undefined]);
  await n.dm(['@mk:test'], 'private');
  assert.equal(s.sent[3].roomId, '!dm-@mk:test');
});

test('notifier: long content is split; a failed chunk stops the post and reports it unposted', async () => {
  const s = new Sender();
  const n = new MatrixNotifier(s);
  const long = Array.from({ length: 3 }, (_, i) => `${i}`.repeat(9000)).join('\n');
  assert.equal(splitContent(long).length, 3);
  assert.equal(await n.postHome({ roomId: '!r:test', roomName: 'r' }, long), 1001);
  assert.equal(s.sent.length, 3);
  s.failAt = 4;
  assert.equal(await n.postHome({ roomId: '!r:test', roomName: 'r' }, long), undefined);
  s.times.set('fail', 1);
  const fresh = new Sender();
  fresh.times.set('fail', 1);
  const before = Date.now();
  const t = await new MatrixNotifier(fresh).postHome({ roomId: '!r:test', roomName: 'r' }, 'x');
  assert.ok(t !== undefined && t >= before, 'no server time: local time stands in');
});
