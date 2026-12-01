/**
 * Hand identities — one Matrix user per hand, in the exclusive namespace of
 * the `hands` appservice (`@cc-.*`). The appservice token registers the user,
 * logs in its device, joins it to its home room, renames and retires it; the
 * hand itself only ever holds its own device's access token.
 *
 * Each hand directory gets its own device (a fresh device id per directory),
 * because a device's E2EE keys live in that directory's matrix-mcp store: a
 * new store under an old device id would collide with the keys the server
 * already holds for it.
 */
import { randomBytes } from 'node:crypto';
import { lastPostOf, MatrixApi, MatrixApiError, type DeviceCreds } from './matrix.js';

const log = (msg: string) => console.log(`${new Date().toISOString()} [provision] ${msg}`);

export interface BotIdentity {
  userId: string;
}

export function newDeviceId(): string {
  return `HAND${randomBytes(4).toString('hex').toUpperCase()}`;
}

export class Provisioner {
  constructor(
    private readonly api: MatrixApi,
    /** The spawner's own user: it invites hands into rooms it is in. */
    private readonly spawnerUserId: string,
  ) {}

  userIdFor(localpart: string): string {
    return this.api.userId(localpart);
  }

  /** The hand's user, created if it does not exist; its display name set. */
  async ensure(displayName: string, localpart: string): Promise<{ bot: BotIdentity; created: boolean }> {
    const userId = this.api.userId(localpart);
    let created: boolean;
    try {
      created = await this.api.register(localpart);
    } catch (err) {
      throw new Error(explain(err as Error, userId));
    }
    if (created) log(`registered ${userId}`);
    if ((await this.api.displayName(userId)) !== displayName) await this.api.setDisplayName(userId, displayName);
    return { bot: { userId }, created };
  }

  /**
   * Credentials for the hand's matrix-mcp: the recorded device when its token
   * still works, else a fresh login — on the recorded device id when there is
   * one (its keys are in the same store), else on a new one.
   */
  async credentials(userId: string, recorded: DeviceCreds | undefined, displayName: string): Promise<DeviceCreds> {
    if (recorded && recorded.user_id === userId && recorded.homeserver === this.api.homeserver) {
      const who = await this.api.whoami(recorded.access_token);
      if (who?.user_id === userId && who.device_id === recorded.device_id) return recorded;
    }
    const deviceId = recorded?.user_id === userId ? recorded.device_id : newDeviceId();
    return this.api.login(userId, deviceId, displayName);
  }

  /** Bring a hand into a room the spawner is in: invite (as the spawner), then join. */
  async subscribe(botUserId: string, roomId: string): Promise<void> {
    const membership = await this.api.membership(botUserId, roomId, botUserId).catch(() => undefined);
    if (membership === 'join') return;
    if (membership !== 'invite') {
      try {
        await this.api.invite(this.spawnerUserId, roomId, botUserId);
      } catch (err) {
        if (err instanceof MatrixApiError && err.status === 403) {
          throw new Error('I may not invite into this room (ask a room admin to let members invite, or invite the hand yourself)');
        }
        throw err;
      }
    }
    await this.api.join(botUserId, roomId);
  }

  /**
   * Retire a hand's user (`delete`): leave every room, log out every device
   * (its tokens stop working, its device keys go), mark the name. The account
   * itself stays in the namespace — Matrix user ids are never reused for
   * anyone else, and a later hand of the same name gets it back.
   */
  async deactivate(botUserId: string): Promise<void> {
    for (const roomId of await this.api.joinedRooms(botUserId)) {
      try {
        await this.api.leave(botUserId, roomId);
      } catch (err) {
        log(`leave ${roomId} as ${botUserId}: ${(err as Error).message}`);
      }
    }
    await this.api.logoutAll(botUserId);
    await this.api.setDisplayName(botUserId, 'deleted hand').catch(() => undefined);
  }

  async rename(botUserId: string, displayName: string): Promise<void> {
    await this.api.setDisplayName(botUserId, displayName);
  }

  /** Epoch ms of the newest message the hand sent in any room it is in. */
  lastPostOf(botUserId: string): Promise<number | undefined> {
    return lastPostOf(this.api, botUserId);
  }
}

function explain(err: Error, userId: string): string {
  if (err instanceof MatrixApiError && err.errcode === 'M_EXCLUSIVE') {
    return `${userId} is outside the spawner's appservice namespace (${err.message})`;
  }
  if (err instanceof MatrixApiError && (err.status === 401 || err.errcode === 'M_UNKNOWN_TOKEN')) {
    return 'the homeserver does not accept the spawner\'s appservice token';
  }
  return `could not create ${userId}: ${err.message}`;
}
