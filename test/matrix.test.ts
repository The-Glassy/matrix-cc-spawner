import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { isRoomId, isUserId, lastPostOf, loadAppservice, localpart, MatrixApi, MatrixApiError, roomLink, type Fetch } from '../src/matrix.js';
import { newDeviceId, Provisioner } from '../src/provision.js';
import { tmp } from './helpers.js';

type Call = { method: string; path: string; query: URLSearchParams; auth: string; body?: unknown };

/** A homeserver stand-in: routes by "METHOD path" (path without query) to a handler. */
function server(routes: Record<string, (c: Call) => [number, unknown]>) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const call: Call = {
      method: init?.method ?? 'GET', path: decodeURIComponent(url.pathname), query: url.searchParams,
      auth: (init?.headers as Record<string, string>).Authorization, body: init?.body ? JSON.parse(String(init.body)) : undefined,
    };
    calls.push(call);
    const route = routes[`${call.method} ${call.path}`];
    const [status, body] = route ? route(call) : [404, { errcode: 'M_UNRECOGNIZED', error: 'no route' }];
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  }) as Fetch;
  const api = new MatrixApi({ homeserver: 'https://hs.test', serverName: 'test', asToken: 'as-secret' }, fetchImpl);
  return { api, calls };
}

test('ids and links', () => {
  assert.ok(isUserId('@cc-scout:smartie.team'));
  assert.ok(!isUserId('cc-scout'));
  assert.ok(isRoomId('!abc:smartie.team'));
  assert.ok(isRoomId('!ArWL05DWxN0fDxldjWowpgcCPGG2W8_BTwrsdZT43Mk'), 'room v12 ids have no server part');
  assert.equal(localpart('@cc-scout:smartie.team'), 'cc-scout');
  assert.equal(roomLink('!a:b'), 'https://matrix.to/#/!a%3Ab');
});

test('the appservice file needs homeserver, server_name and as_token', () => {
  const dir = tmp();
  writeFileSync(join(dir, 'ok.json'), '{"homeserver":"https://hs.test/","server_name":"test","as_token":"t"}');
  assert.deepEqual(loadAppservice(join(dir, 'ok.json')), { homeserver: 'https://hs.test', serverName: 'test', asToken: 't' });
  writeFileSync(join(dir, 'bad.json'), '{"homeserver":"https://hs.test"}');
  assert.throws(() => loadAppservice(join(dir, 'bad.json')), /needs homeserver, server_name and as_token/);
});

test('requests carry the appservice token and assert the acting user; errors name no token or query', async () => {
  const { api, calls } = server({ 'PUT /_matrix/client/v3/profile/@cc-x:test/displayname': () => [403, { errcode: 'M_FORBIDDEN', error: 'nope' }] });
  await assert.rejects(api.setDisplayName('@cc-x:test', 'X'), (err: Error) => {
    assert.ok(err instanceof MatrixApiError);
    assert.equal(err.errcode, 'M_FORBIDDEN');
    assert.doesNotMatch(err.message, /as-secret|user_id=/);
    return true;
  });
  assert.equal(calls[0].auth, 'Bearer as-secret');
  assert.equal(calls[0].query.get('user_id'), '@cc-x:test');
});

test('register: created, or false when the user already exists; other errors propagate', async () => {
  let inUse = false;
  const { api, calls } = server({ 'POST /_matrix/client/v3/register': () => (inUse ? [400, { errcode: 'M_USER_IN_USE' }] : [200, { user_id: '@cc-x:test' }]) });
  assert.equal(await api.register('cc-x'), true);
  assert.deepEqual(calls[0].body, { type: 'm.login.application_service', username: 'cc-x', inhibit_login: true });
  inUse = true;
  assert.equal(await api.register('cc-x'), false);
  const { api: denied } = server({ 'POST /_matrix/client/v3/register': () => [400, { errcode: 'M_EXCLUSIVE' }] });
  await assert.rejects(denied.register('other'), /M_EXCLUSIVE/);
});

test('login on a fixed device; a login answered for another user or device is refused', async () => {
  let answer = { user_id: '@cc-x:test', device_id: 'HANDAAAA', access_token: 'tok' };
  const { api, calls } = server({ 'POST /_matrix/client/v3/login': () => [200, answer] });
  assert.deepEqual(await api.login('@cc-x:test', 'HANDAAAA', 'CC x'), { homeserver: 'https://hs.test', ...answer });
  assert.deepEqual(calls[0].body, {
    type: 'm.login.application_service', identifier: { type: 'm.id.user', user: '@cc-x:test' }, device_id: 'HANDAAAA', initial_device_display_name: 'CC x',
  });
  answer = { ...answer, device_id: 'OTHER' };
  await assert.rejects(api.login('@cc-x:test', 'HANDAAAA', 'CC x'), /answered/);
});

test('whoami: undefined for a dead token, the identity otherwise; the hand token, not the appservice one', async () => {
  const { api, calls } = server({ 'GET /_matrix/client/v3/account/whoami': (c) => (c.auth === 'Bearer good' ? [200, { user_id: '@cc-x:test', device_id: 'D' }] : [401, { errcode: 'M_UNKNOWN_TOKEN' }]) });
  assert.deepEqual(await api.whoami('good'), { user_id: '@cc-x:test', device_id: 'D' });
  assert.equal(await api.whoami('dead'), undefined);
  assert.equal(calls[0].query.get('user_id'), null);
});

test('lastPostOf: the newest own message across the user\'s rooms, encrypted ones included, paging back', async () => {
  const me = '@cc-x:test';
  const pages: Record<string, { chunk: unknown[]; end?: string }[]> = {
    '!a:test': [{ chunk: [{ event_id: '$1', type: 'm.room.message', sender: '@mk:test', origin_server_ts: 50 }], end: 'p2' },
      { chunk: [{ event_id: '$2', type: 'm.room.encrypted', sender: me, origin_server_ts: 40 }] }],
    '!b:test': [{ chunk: [{ event_id: '$3', type: 'm.reaction', sender: me, origin_server_ts: 90 }, { event_id: '$4', type: 'm.room.message', sender: me, origin_server_ts: 30 }] }],
  };
  const { api } = server({
    'GET /_matrix/client/v3/joined_rooms': () => [200, { joined_rooms: ['!a:test', '!b:test'] }],
    'GET /_matrix/client/v3/rooms/!a:test/messages': (c) => [200, pages['!a:test'][c.query.get('from') === 'p2' ? 1 : 0]],
    'GET /_matrix/client/v3/rooms/!b:test/messages': () => [200, pages['!b:test'][0]],
  });
  assert.equal(await lastPostOf(api, me), 40);
});

test('provisioner: ensure registers and sets the display name only when it differs', async () => {
  let name: string | undefined;
  const { api, calls } = server({
    'POST /_matrix/client/v3/register': () => [200, {}],
    'GET /_matrix/client/v3/profile/@cc-scout:test/displayname': () => (name ? [200, { displayname: name }] : [404, { errcode: 'M_NOT_FOUND' }]),
    'PUT /_matrix/client/v3/profile/@cc-scout:test/displayname': (c) => { name = (c.body as { displayname: string }).displayname; return [200, {}]; },
  });
  const p = new Provisioner(api, '@cc-spawner:test');
  assert.deepEqual(await p.ensure('CC opus-5-5 scout', 'cc-scout'), { bot: { userId: '@cc-scout:test' }, created: true });
  assert.equal(name, 'CC opus-5-5 scout');
  const puts = calls.filter((c) => c.method === 'PUT').length;
  await p.ensure('CC opus-5-5 scout', 'cc-scout');
  assert.equal(calls.filter((c) => c.method === 'PUT').length, puts, 'unchanged name: no PUT');
});

test('provisioner: credentials reuse a working device, re-login on the recorded device, else a new device', async () => {
  const live = new Set<string>(['tok-ok']);
  const logins: unknown[] = [];
  const { api } = server({
    'GET /_matrix/client/v3/account/whoami': (c) => (live.has(c.auth.slice(7)) ? [200, { user_id: '@cc-x:test', device_id: 'HANDOLD1' }] : [401, { errcode: 'M_UNKNOWN_TOKEN' }]),
    'POST /_matrix/client/v3/login': (c) => {
      const b = c.body as { device_id: string };
      logins.push(b.device_id);
      return [200, { user_id: '@cc-x:test', device_id: b.device_id, access_token: 'tok-new' }];
    },
  });
  const p = new Provisioner(api, '@cc-spawner:test');
  const recorded = { homeserver: 'https://hs.test', user_id: '@cc-x:test', device_id: 'HANDOLD1', access_token: 'tok-ok' };
  assert.equal(await p.credentials('@cc-x:test', recorded, 'X'), recorded);
  assert.deepEqual(logins, []);
  const relogged = await p.credentials('@cc-x:test', { ...recorded, access_token: 'tok-dead' }, 'X');
  assert.equal(relogged.device_id, 'HANDOLD1', 'same device: its keys are in the same store');
  const fresh = await p.credentials('@cc-x:test', undefined, 'X');
  assert.match(fresh.device_id, /^HAND[0-9A-F]{8}$/);
  assert.notEqual(newDeviceId(), newDeviceId());
});

test('provisioner: subscribe invites as the spawner, then joins as the hand; a member is left alone', async () => {
  let membership: string | undefined;
  const { api, calls } = server({
    'GET /_matrix/client/v3/rooms/!r:test/state/m.room.member/@cc-x:test': () => (membership ? [200, { membership }] : [404, { errcode: 'M_NOT_FOUND' }]),
    'POST /_matrix/client/v3/rooms/!r:test/invite': () => [200, {}],
    'POST /_matrix/client/v3/join/!r:test': () => { membership = 'join'; return [200, { room_id: '!r:test' }]; },
  });
  const p = new Provisioner(api, '@cc-spawner:test');
  await p.subscribe('@cc-x:test', '!r:test');
  const invite = calls.find((c) => c.path.endsWith('/invite'))!;
  assert.equal(invite.query.get('user_id'), '@cc-spawner:test');
  assert.deepEqual(invite.body, { user_id: '@cc-x:test' });
  assert.equal(calls.find((c) => c.path.startsWith('/_matrix/client/v3/join'))!.query.get('user_id'), '@cc-x:test');
  const before = calls.length;
  await p.subscribe('@cc-x:test', '!r:test');
  assert.equal(calls.length, before + 1, 'already joined: one membership read, nothing else');
});

test('provisioner: a room the spawner may not invite into is explained', async () => {
  const { api } = server({ 'POST /_matrix/client/v3/rooms/!r:test/invite': () => [403, { errcode: 'M_FORBIDDEN', error: 'power level' }] });
  await assert.rejects(new Provisioner(api, '@cc-spawner:test').subscribe('@cc-x:test', '!r:test'), /may not invite into this room/);
});

test('provisioner: retiring a hand leaves its rooms and logs every device out', async () => {
  const { api, calls } = server({
    'GET /_matrix/client/v3/joined_rooms': () => [200, { joined_rooms: ['!a:test', '!b:test'] }],
    'POST /_matrix/client/v3/rooms/!a:test/leave': () => [200, {}],
    'POST /_matrix/client/v3/rooms/!b:test/leave': () => [500, { errcode: 'M_UNKNOWN' }],
    'POST /_matrix/client/v3/logout/all': () => [200, {}],
    'PUT /_matrix/client/v3/profile/@cc-x:test/displayname': () => [200, {}],
  });
  await new Provisioner(api, '@cc-spawner:test').deactivate('@cc-x:test');
  assert.deepEqual(calls.map((c) => `${c.method} ${c.path}`), [
    'GET /_matrix/client/v3/joined_rooms', 'POST /_matrix/client/v3/rooms/!a:test/leave', 'POST /_matrix/client/v3/rooms/!b:test/leave',
    'POST /_matrix/client/v3/logout/all', 'PUT /_matrix/client/v3/profile/@cc-x:test/displayname',
  ]);
  assert.ok(calls.every((c) => c.query.get('user_id') === '@cc-x:test'));
});
