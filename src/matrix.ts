/**
 * Minimal Matrix client-server API over fetch — the admin side of the spawner.
 *
 * Everything here is done with the appservice token of the `hands` appservice
 * (exclusive namespace `@cc-.*`): it registers the hands' users, logs in their
 * devices, joins them to rooms, renames them, and reads their history. With an
 * appservice token a request acts as any user of the namespace through
 * `?user_id=` (identity assertion), so no hand's own token is ever needed here.
 *
 * Messages are NOT sent from here: rooms are usually end-to-end encrypted, and
 * the spawner's own messages go through its matrix-mcp session (mcpl-client.ts),
 * which holds its device keys.
 */
import { readFileSync } from 'node:fs';

export type Fetch = typeof fetch;

export class MatrixApiError extends Error {
  constructor(
    message: string,
    readonly errcode?: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'MatrixApiError';
  }
}

/** The appservice side: homeserver URL, server name and the as_token (never logged). */
export interface AppserviceCreds {
  homeserver: string;
  serverName: string;
  asToken: string;
}

/** matrix-mcp's config file: one device of one user. */
export interface DeviceCreds {
  homeserver: string;
  user_id: string;
  device_id: string;
  access_token: string;
}

export function loadAppservice(path: string): AppserviceCreds {
  const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  const homeserver = raw.homeserver;
  const serverName = raw.server_name;
  const asToken = raw.as_token;
  if (typeof homeserver !== 'string' || typeof serverName !== 'string' || typeof asToken !== 'string' || !asToken) {
    throw new Error(`${path} needs homeserver, server_name and as_token`);
  }
  return { homeserver: homeserver.replace(/\/+$/, ''), serverName, asToken };
}

const USER_ID_RE = /^@[a-z0-9._=\-/+]+:[A-Za-z0-9.\-]+(:\d+)?$/;
const ROOM_ID_RE = /^![A-Za-z0-9._~+/=:\-]+$/;

export function isUserId(value: string): boolean {
  return USER_ID_RE.test(value);
}

export function isRoomId(value: string): boolean {
  return ROOM_ID_RE.test(value);
}

export function localpart(userId: string): string {
  return userId.slice(1, userId.indexOf(':'));
}

/** A permalink that Element and every other client opens (matrix.to). */
export function roomLink(roomId: string): string {
  return `https://matrix.to/#/${encodeURIComponent(roomId)}`;
}

export function userLink(userId: string): string {
  return `https://matrix.to/#/${encodeURIComponent(userId)}`;
}

export interface RoomEvent {
  event_id: string;
  type: string;
  sender: string;
  origin_server_ts: number;
  content?: Record<string, unknown>;
}

export class MatrixApi {
  constructor(
    readonly creds: AppserviceCreds,
    private readonly fetchImpl: Fetch = fetch,
  ) {}

  get homeserver(): string {
    return this.creds.homeserver;
  }

  get serverName(): string {
    return this.creds.serverName;
  }

  userId(local: string): string {
    return `@${local}:${this.creds.serverName}`;
  }

  async call<T = Record<string, unknown>>(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    opts: { as?: string; body?: unknown; query?: Record<string, string>; token?: string; timeoutMs?: number } = {},
  ): Promise<T> {
    const query = new URLSearchParams(opts.query ?? {});
    if (opts.as) query.set('user_id', opts.as);
    const qs = query.toString();
    const url = `${this.creds.homeserver}${path}${qs ? `?${qs}` : ''}`;
    const headers: Record<string, string> = { Authorization: `Bearer ${opts.token ?? this.creds.asToken}` };
    const init: RequestInit = { method, headers, signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000) };
    if (opts.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(opts.body);
    }
    const res = await this.fetchImpl(url, init);
    let json: Record<string, unknown>;
    try {
      json = (await res.json()) as Record<string, unknown>;
    } catch {
      throw new MatrixApiError(`${method} ${path}: HTTP ${res.status}, non-JSON body`, undefined, res.status);
    }
    if (!res.ok) {
      const errcode = typeof json.errcode === 'string' ? json.errcode : undefined;
      // The server's own words, never the URL (it can carry ?user_id=) or a token.
      throw new MatrixApiError(`${method} ${path.split('?')[0]}: HTTP ${res.status} ${errcode ?? ''} ${String(json.error ?? '')}`.trim(), errcode, res.status);
    }
    return json as T;
  }

  /** Register a user of the namespace. Returns false when it already exists. */
  async register(local: string): Promise<boolean> {
    try {
      await this.call('POST', '/_matrix/client/v3/register', {
        body: { type: 'm.login.application_service', username: local, inhibit_login: true },
      });
      return true;
    } catch (err) {
      if (err instanceof MatrixApiError && err.errcode === 'M_USER_IN_USE') return false;
      throw err;
    }
  }

  /** Log a namespace user in on a fixed device; the same device id keeps its keys. */
  async login(userId: string, deviceId: string, displayName: string): Promise<DeviceCreds> {
    const r = await this.call<{ user_id: string; device_id: string; access_token: string }>('POST', '/_matrix/client/v3/login', {
      body: {
        type: 'm.login.application_service',
        identifier: { type: 'm.id.user', user: userId },
        device_id: deviceId,
        initial_device_display_name: displayName,
      },
    });
    if (r.user_id !== userId || r.device_id !== deviceId) throw new Error(`login of ${userId} answered ${r.user_id}/${r.device_id}`);
    return { homeserver: this.creds.homeserver, user_id: r.user_id, device_id: r.device_id, access_token: r.access_token };
  }

  /** user and device of a token, or undefined when the token no longer works. */
  async whoami(token: string): Promise<{ user_id: string; device_id?: string } | undefined> {
    try {
      return await this.call('GET', '/_matrix/client/v3/account/whoami', { token });
    } catch (err) {
      if (err instanceof MatrixApiError && (err.status === 401 || err.errcode === 'M_UNKNOWN_TOKEN')) return undefined;
      throw err;
    }
  }

  async displayName(userId: string): Promise<string | undefined> {
    try {
      const r = await this.call<{ displayname?: string }>('GET', `/_matrix/client/v3/profile/${encodeURIComponent(userId)}/displayname`);
      return r.displayname;
    } catch (err) {
      if (err instanceof MatrixApiError && err.status === 404) return undefined;
      throw err;
    }
  }

  async setDisplayName(userId: string, name: string): Promise<void> {
    await this.call('PUT', `/_matrix/client/v3/profile/${encodeURIComponent(userId)}/displayname`, { as: userId, body: { displayname: name } });
  }

  async joinedRooms(userId: string): Promise<string[]> {
    const r = await this.call<{ joined_rooms: string[] }>('GET', '/_matrix/client/v3/joined_rooms', { as: userId });
    return r.joined_rooms;
  }

  /** `who` invites `userId` (a no-op when already joined or invited). */
  async invite(who: string, roomId: string, userId: string): Promise<void> {
    try {
      await this.call('POST', `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/invite`, { as: who, body: { user_id: userId } });
    } catch (err) {
      // Already in the room (or invited): nothing to do.
      if (err instanceof MatrixApiError && err.status === 403 && /already|is in the room|joined/i.test(err.message)) return;
      throw err;
    }
  }

  async join(userId: string, roomId: string): Promise<void> {
    await this.call('POST', `/_matrix/client/v3/join/${encodeURIComponent(roomId)}`, { as: userId, body: {} });
  }

  async leave(userId: string, roomId: string): Promise<void> {
    await this.call('POST', `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/leave`, { as: userId, body: {} });
  }

  /** Log every device of a namespace user out (its tokens stop working). */
  async logoutAll(userId: string): Promise<void> {
    await this.call('POST', '/_matrix/client/v3/logout/all', { as: userId, body: {} });
  }

  async membership(userId: string, roomId: string, of: string): Promise<string | undefined> {
    try {
      const r = await this.call<{ membership?: string }>('GET',
        `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/state/m.room.member/${encodeURIComponent(of)}`, { as: userId });
      return r.membership;
    } catch (err) {
      if (err instanceof MatrixApiError && (err.status === 404 || err.status === 403)) return undefined;
      throw err;
    }
  }

  /** The room's name as the spawner sees it (m.room.name; undefined when unnamed or unreadable). */
  async roomName(asUser: string, roomId: string): Promise<string | undefined> {
    try {
      const r = await this.call<{ name?: string }>('GET', `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/state/m.room.name/`, { as: asUser });
      return typeof r.name === 'string' && r.name ? r.name : undefined;
    } catch (err) {
      if (err instanceof MatrixApiError && (err.status === 404 || err.status === 403)) return undefined;
      throw err;
    }
  }

  /** Newest events of a room, newest first (the envelope is readable even when encrypted). */
  async recentEvents(asUser: string, roomId: string, limit = 100, from?: string): Promise<{ chunk: RoomEvent[]; end?: string }> {
    return this.call('GET', `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/messages`, {
      as: asUser,
      query: { dir: 'b', limit: String(limit), ...(from ? { from } : {}) },
    });
  }

  /** One event's envelope (origin_server_ts of a message we sent). */
  async event(asUser: string, roomId: string, eventId: string): Promise<RoomEvent> {
    return this.call('GET', `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/event/${encodeURIComponent(eventId)}`, { as: asUser });
  }
}

const SENT = new Set(['m.room.message', 'm.room.encrypted']);

/**
 * Epoch ms of the newest message `userId` sent in any room it is joined to, or
 * undefined when none is found in the last `pages` × 100 events of each room.
 * Read as the user itself, so rooms the spawner is not in count too.
 */
export async function lastPostOf(api: MatrixApi, userId: string, pages = 3): Promise<number | undefined> {
  let newest: number | undefined;
  for (const roomId of await api.joinedRooms(userId)) {
    let from: string | undefined;
    for (let page = 0; page < pages; page++) {
      const r = await api.recentEvents(userId, roomId, 100, from);
      const own = r.chunk.find((e) => e.sender === userId && SENT.has(e.type));
      if (own) {
        newest = Math.max(newest ?? 0, own.origin_server_ts);
        break;
      }
      if (!r.end || r.chunk.length === 0) break;
      from = r.end;
    }
  }
  return newest;
}
