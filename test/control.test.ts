import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ActionResult, Invocation, SpawnerActions } from '../src/actions.js';
import type { Where } from '../src/auth.js';
import { MatrixControl, normalizeMentions, startsWithMention, stripLeadingMention, stripReplyHtml } from '../src/control.js';
import type { IncomingMessage } from '../src/mcpl-client.js';
import type { Notifier } from '../src/notifier.js';
import { testConfig, tmp } from './helpers.js';

const ME = { userId: '@cc-spawner:test', displayName: 'CC Spawner' };
const ROOM = '!hands:test';
const pill = (id = ME.userId, name = ME.displayName) => `<a href="https://matrix.to/#/${id}">${name}</a>`;

let clock = 1_000_000;
function msg(body: string, extra: Partial<IncomingMessage> = {}): IncomingMessage {
  clock += 1000;
  return {
    channelId: `matrix:${ROOM}`,
    messageId: `$e${clock}`,
    roomId: ROOM,
    sender: '@tester:test',
    senderName: 'Tester',
    body,
    mentionedUserIds: [],
    timestampMs: clock,
    isPrivate: false,
    undecryptable: false,
    tags: [],
    ...extra,
  };
}

/** What Element sends for "<pill> list". */
function command(text: string, extra: Partial<IncomingMessage> = {}): IncomingMessage {
  return msg(`${ME.displayName}: ${text}`, { formattedBody: `${pill()}: ${text}`, mentionedUserIds: [ME.userId], ...extra });
}

class Posts implements Notifier {
  replies: { where: Where; content: string; mentions?: string[] }[] = [];
  dms: { userIds: string[]; content: string }[] = [];
  async postHome() {
    return 1;
  }
  async reply(where: Where, content: string, mentions?: string[]) {
    this.replies.push({ where, content, mentions });
  }
  async dm(userIds: string[], content: string) {
    this.dms.push({ userIds, content });
  }
}

function harness(opts: { result?: (inv: Invocation) => Promise<ActionResult>; hands?: string[]; listeningSince?: number; botUsers?: string; config?: Partial<import('../src/config.js').SpawnerConfig> } = {}) {
  const runs: Invocation[] = [];
  const activity: { userId: string; ts: number }[] = [];
  const actions = {
    run: async (inv: Invocation) => {
      runs.push(inv);
      return opts.result ? opts.result(inv) : { content: `ran ${inv.cmd.kind}` };
    },
    isHand: (id: string) => (opts.hands ?? []).includes(id),
    noteActivity: (userId: string, _kind: string, ts: number) => activity.push({ userId, ts }),
  } as unknown as SpawnerActions;
  const posts = new Posts();
  const cfg = testConfig(tmp(), { allowedRooms: [ROOM], allowedUsers: ['@tester:test'], botUsers: opts.botUsers ?? '@(glassy):test', ...opts.config });
  const wakes: IncomingMessage[] = [];
  const control = new MatrixControl(ME, actions, posts, cfg, () => opts.listeningSince ?? 0, () => 'cc-hands',
    (id) => (id === '@cc-scout:test' ? 'CC opus-5-5 scout' : undefined), { onMessage: (m) => wakes.push(m) });
  return { control, runs, posts, activity, wakes };
}

test('a command starts with the spawner pill, or its name/id as the first word, and names it in m.mentions', () => {
  assert.ok(startsWithMention({ body: 'CC Spawner: list', formattedBody: `${pill()}: list`, mentionedUserIds: [ME.userId] }, ME));
  assert.ok(startsWithMention({ body: 'CC Spawner: list', formattedBody: `<p>${pill()}: list</p>`, mentionedUserIds: [ME.userId] }, ME));
  // Pill with an encoded id (some clients), and a reply's quoted part before it.
  assert.ok(startsWithMention({ body: 'x', formattedBody: `<a href="https://matrix.to/#/%40cc-spawner%3Atest">CC Spawner</a> list`, mentionedUserIds: [ME.userId] }, ME));
  assert.ok(startsWithMention({ body: 'CC Spawner: list', formattedBody: `<mx-reply><blockquote>old</blockquote></mx-reply>${pill()}: list`, mentionedUserIds: [ME.userId] }, ME));
  // An agent writing the id (matrix-mcp renders it as a pill too), or a client without HTML.
  assert.ok(startsWithMention({ body: '@cc-spawner:test spawn opus-5-5', mentionedUserIds: [ME.userId] }, ME));
  assert.ok(startsWithMention({ body: 'cc-spawner, list', mentionedUserIds: undefined }, ME), 'no intentional mentions: name first counts');
  assert.ok(startsWithMention({ body: 'cc-spawner list' }, ME));
});

test('mid-sentence, quoted, code, indented or merely named mentions never count', () => {
  const ids = [ME.userId];
  assert.ok(!startsWithMention({ body: 'please CC Spawner: stop scout', formattedBody: `please ${pill()}: stop scout`, mentionedUserIds: ids }, ME));
  assert.ok(!startsWithMention({ body: '    CC Spawner: list', mentionedUserIds: ids }, ME), 'indented = code block');
  assert.ok(!startsWithMention({ body: 'CC Spawner: stop scout', formattedBody: '<pre><code>CC Spawner: stop scout</code></pre>', mentionedUserIds: ids }, ME));
  assert.ok(!startsWithMention({ body: '> CC Spawner: stop', formattedBody: `<blockquote>${pill()}: stop</blockquote>`, mentionedUserIds: ids }, ME));
  // The client says it addresses nobody (Element without a pill): typing the name is not a command.
  assert.ok(!startsWithMention({ body: 'CC Spawner: list', mentionedUserIds: [] }, ME));
  // A pill of someone else first.
  assert.ok(!startsWithMention({ body: 'x', formattedBody: `${pill('@cc-scout:test', 'scout')} list`, mentionedUserIds: ['@cc-scout:test', ME.userId] }, ME));
  assert.ok(!startsWithMention({ body: 'CC Spawner Two list', mentionedUserIds: undefined }, ME));
  assert.ok(!startsWithMention({ body: 'cc-spawners list', mentionedUserIds: undefined }, ME));
});

test('the command text is what follows the leading mention; hand pills become their ids', () => {
  assert.equal(stripLeadingMention('CC Spawner: spawn opus-5-5 name=x', ME), 'spawn opus-5-5 name=x');
  assert.equal(stripLeadingMention('@cc-spawner:test, list', ME), 'list');
  assert.equal(stripLeadingMention('cc-spawner list stopped', ME), 'list stopped');
  assert.equal(stripReplyHtml('<mx-reply>q</mx-reply>rest'), 'rest');
  const nameOf = (id: string) => (id === '@cc-scout:test' ? 'CC opus-5-5 scout' : undefined);
  assert.equal(normalizeMentions('stop CC opus-5-5 scout', ['@cc-scout:test'], nameOf), 'stop @cc-scout:test');
  assert.equal(normalizeMentions('peek CC opus-5-5 scout 40 here', ['@cc-scout:test'], nameOf), 'peek @cc-scout:test 40 here');
  // Not mentioned: names in plain text stay as they are.
  assert.equal(normalizeMentions('stop CC opus-5-5 scout', [], nameOf), 'stop CC opus-5-5 scout');
});

test('commands are run; replies go to the room (and thread), mentioning the caller', async () => {
  const { control, runs, posts } = harness();
  control.onIncoming([command('list'), msg('just chatting about CC Spawner'), command('stop scout', { threadId: '$root' })]);
  await control.drain();
  assert.deepEqual(runs.map((r) => r.cmd.kind), ['list', 'stop']);
  assert.equal(runs[0].invoker.userId, '@tester:test');
  assert.equal(runs[0].invoker.kind, 'user');
  assert.deepEqual(runs[0].where, { kind: 'room', roomId: ROOM, roomName: 'cc-hands' });
  assert.equal(runs[1].where.kind === 'room' && runs[1].where.threadId, '$root');
  assert.equal(typeof runs[0].messageId, 'number');
  assert.equal(posts.replies[0].content, '@tester:test ran list');
  assert.deepEqual(posts.replies[0].mentions, ['@tester:test']);
});

test('direct chats are commands without a mention; private results go by direct chat', async () => {
  const { control, runs, posts } = harness({ result: async (inv) => ({ content: `peek of ${inv.body}`, private: inv.where.kind === 'room' }) });
  control.onIncoming([msg('list', { isPrivate: true, roomId: '!dm:test' })]);
  control.onIncoming([command('peek scout')]);
  await control.drain();
  assert.deepEqual(runs[0].where, { kind: 'dm', roomId: '!dm:test', userIds: ['@tester:test'] });
  assert.deepEqual(posts.replies[0], { where: runs[0].where, content: 'peek of list', mentions: [] });
  assert.deepEqual(posts.dms, [{ userIds: ['@tester:test'], content: 'peek of peek scout' }]);
  assert.match(posts.replies[1].content, /sent you a direct message/);
});

test('bots get an answer to chatter by default (owner: no loop guard); hands post activity; messages reach the wake queue', async () => {
  const open = harness();
  open.control.onIncoming([command('thanks!', { sender: '@glassy:test', senderName: 'Glassy' })]);
  await open.control.drain();
  assert.equal(open.runs.length, 1, 'the loop guard is off by default');
  const { control, runs, posts, activity, wakes } = harness({ hands: ['@cc-scout:test'], config: { ignoreAgentChatter: true } });
  const chatter = command('thanks!', { sender: '@glassy:test', senderName: 'Glassy' });
  const handPost = msg('hello room', { sender: '@cc-scout:test' });
  control.onIncoming([chatter, handPost]);
  await control.drain();
  assert.equal(runs.length, 0);
  assert.equal(posts.replies.length, 0);
  assert.deepEqual(activity, [{ userId: '@cc-scout:test', ts: handPost.timestampMs }]);
  assert.equal(wakes.length, 2);
});

test('an agent gets an answer for a rejected command (so it can correct itself), not for chatter', async () => {
  const { control, runs, posts } = harness();
  control.onIncoming([command('spawn opus', { sender: '@glassy:test', senderName: 'Glassy' })]);
  await control.drain();
  assert.equal(runs.length, 1);
  assert.equal(runs[0].invoker.kind, 'resident');
  assert.equal(posts.replies.length, 1);
});

test('hands are residents: the hands namespace counts as agents even without botUsers', async () => {
  const { control, runs } = harness({ botUsers: '@nobody:test' });
  control.onIncoming([command('list', { sender: '@cc-scout:test', senderName: 'scout' })]);
  await control.drain();
  assert.equal(runs[0].invoker.kind, 'resident');
});

test('our own messages, edits and undecryptable messages never run', async () => {
  const { control, runs } = harness();
  control.onIncoming([
    command('list', { sender: ME.userId }),
    command('stop scout', { editOf: '$old' }),
    msg('', { undecryptable: true, isPrivate: true }),
    command('', { undecryptable: true }),
  ]);
  await control.drain();
  assert.equal(runs.length, 0);
});

test('offline commands are never run; one notice per room after a restart', async () => {
  const since = clock + 10_000;
  const { control, runs, posts } = harness({ listeningSince: since });
  // Delivered after the restart, but written while the spawner was not listening.
  control.onIncoming([command('spawn opus-5-5 name=a'), command('stop b'), command('list')]);
  control.onIncoming([command('spawn opus-5-5 name=c', { roomId: '!other:test' })]);
  await control.drain();
  assert.equal(runs.length, 0);
  await new Promise((r) => setTimeout(r, 2300));
  assert.equal(posts.replies.length, 1, 'the other room is not allow-listed: no notice there');
  assert.match(posts.replies[0].content, /wasn't listening when 2 commands arrived/);
  // Fresh commands run as usual.
  clock = since + 5_000;
  control.onIncoming([command('list')]);
  await control.drain();
  assert.equal(runs.length, 1);
});

test('commands execute in arrival order even when one is slow', async () => {
  const order: string[] = [];
  const { control } = harness({
    result: async (inv) => {
      if (inv.cmd.kind === 'spawn') await new Promise((r) => setTimeout(r, 50));
      order.push(inv.cmd.kind);
      return { content: 'ok' };
    },
  });
  control.onIncoming([command('spawn opus-5-5 name=a')]);
  control.onIncoming([command('stop a')]);
  await control.drain();
  assert.deepEqual(order, ['spawn', 'stop']);
});

test('a command that throws is answered with the failure, not silence', async () => {
  const { control, posts } = harness({ result: async () => { throw new Error('tmux exploded\nstack line'); } });
  control.onIncoming([command('list')]);
  await control.drain();
  assert.match(posts.replies[0].content, /That failed: tmux exploded — stack line/);
});

test('a hand pill as a target reaches actions as the hand id', async () => {
  const { control, runs } = harness();
  control.onIncoming([command('stop CC opus-5-5 scout', {
    body: 'CC Spawner: stop CC opus-5-5 scout',
    formattedBody: `${pill()}: stop ${pill('@cc-scout:test', 'CC opus-5-5 scout')}`,
    mentionedUserIds: [ME.userId, '@cc-scout:test'],
  })]);
  await control.drain();
  assert.deepEqual(runs[0].cmd, { kind: 'stop', target: '@cc-scout:test' });
});

test('after botChainLimit bot messages in a row a room goes quiet: one notice, no wake, no bot command; a person resets it', async () => {
  const { control, runs, posts, wakes } = harness({ hands: ['@cc-a:test', '@cc-b:test'], config: { botChainLimit: 3 } });
  const bot = (n: number) => msg(`turn ${n}`, { sender: n % 2 ? '@cc-a:test' : '@cc-b:test' });
  control.onIncoming([bot(1), bot(2), bot(3)]);
  await control.drain();
  assert.equal(wakes.length, 3);
  control.onIncoming([bot(4), bot(5), command('list', { sender: '@cc-a:test', senderName: 'a' })]);
  await control.drain();
  assert.equal(wakes.length, 3, 'past the cap: no wake');
  assert.equal(runs.length, 0, 'and no bot command');
  const notices = posts.replies.filter((r) => /bot messages in a row/.test(r.content));
  assert.equal(notices.length, 1, 'one notice');
  assert.match(notices[0].content, /^🔇 3 bot messages in a row here without a person/);
  assert.deepEqual(notices[0].mentions, []);
  control.onIncoming([msg('carry on', { sender: '@tester:test' }), bot(6)]);
  await control.drain();
  assert.equal(wakes.length, 5, 'a person resets it');
});

test('botChainLimit 0 means no cap', async () => {
  const { control, wakes } = harness({ config: { botChainLimit: 0 } });
  control.onIncoming(Array.from({ length: 50 }, (_, i) => msg(`t${i}`, { sender: '@cc-a:test' })));
  await control.drain();
  assert.equal(wakes.length, 50);
});
