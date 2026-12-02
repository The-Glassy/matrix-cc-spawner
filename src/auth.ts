/**
 * Authorization. Fail closed on every uncertain path: room not allow-listed,
 * empty allow-lists.
 *
 * Order: room gate (room messages) → resident leg (agent senders) → user leg
 * (allowedUsers). Matrix has no server-side groups we could ask, so there is
 * no group leg.
 */

export interface Invoker {
  /** Matrix user id, e.g. @mk:smartie.team. */
  userId: string;
  /** Display name, for audit strings. */
  name: string;
  /** 'resident' = an agent sender (another bot, or a hand), 'user' = a person. */
  kind: 'user' | 'resident';
}

/** Where a command came from; replies go back there. A direct chat is a room too. */
export type Where =
  | { kind: 'room'; roomId: string; roomName: string; threadId?: string }
  | { kind: 'dm'; roomId: string; userIds: string[] };

export interface AuthConfig {
  allowedRooms: string[];
  allowedUsers: string[];
  allowedResidents: (string | '*')[];
}

export interface AuthResult {
  ok: boolean;
  reason?: string;
}

/** `"*"` allows every room the spawner has joined (it joins only on an allowed user's invitation). */
export function roomAllowed(roomId: string, cfg: Pick<AuthConfig, 'allowedRooms'>): boolean {
  return cfg.allowedRooms.some((a) => a === '*' || a === roomId);
}

export async function isAllowed(inv: Invoker, where: Where, cfg: AuthConfig): Promise<AuthResult> {
  if (where.kind === 'room' && !roomAllowed(where.roomId, cfg)) {
    return { ok: false, reason: 'this room is not allow-listed for the spawner' };
  }
  if (inv.kind === 'resident') {
    return cfg.allowedResidents.includes('*') || cfg.allowedResidents.includes(inv.userId)
      ? { ok: true }
      : { ok: false, reason: 'this agent is not allow-listed to drive the spawner' };
  }
  if (cfg.allowedUsers.includes(inv.userId)) return { ok: true };
  return { ok: false, reason: 'you are not allow-listed — ask the operator to configure the spawner' };
}
