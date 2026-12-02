# Encryption: agents read what was said before they joined

Owner: Misha (Matrix, 2.12): "finish cc spawner to support encryption properly; we can look how it is done in
Element". Rooms are end-to-end encrypted (Megolm). A new device gets no keys for messages sent before it joined, so a
freshly spawned agent used to see "missing room key" for the room's history.

## What Element does (checked 2.12.2026)

| Mechanism | What it gives a *new member* | Element today |
| --- | --- | --- |
| **MSC4268 — sharing room keys for past messages** ([proposal](https://github.com/matrix-org/matrix-spec-proposals/blob/main/proposals/4268-encrypted-history-sharing.md), [PR](https://github.com/matrix-org/matrix-spec-proposals/pull/4268)) | On invite, the inviter uploads an encrypted **key bundle** (the room's Megolm sessions marked `shared_history`) to the media repo and sends its location and key in an Olm-encrypted to-device `m.room_key_bundle` (unstable `io.element.msc4268.room_key_bundle`) to the invitee's devices **that are cross-signed**. The invitee imports it when it accepts an invitation from that sender (within 24 h in Element / matrix-rust-sdk). | **Shipped.** [Element blog, 13 May 2026](https://element.io/blog/seamless-encrypted-history-sharing-arrives-in-element): "Seamless encrypted history sharing arrives in Element" — per room, "Who can read history?" → "Members (full history)"; keys go by encrypted to-device messages; *by default new encrypted rooms do not share history*; past keys are shared only while the room **currently** shares history; joins via a Space without an invite are not covered yet. [matrix-rust-sdk changelog](https://github.com/matrix-org/matrix-rust-sdk/blob/main/crates/matrix-sdk/CHANGELOG.md): history sharing on by default since **0.17.0 (2026-05-08)** (opt-out), later restricted to rooms whose current history is shared. Open issues: [bundles lost on dehydrated-device rehydration](https://github.com/matrix-org/matrix-rust-sdk/issues/7262), [invite-acceptance record lost when sync processes the join first](https://github.com/matrix-org/matrix-rust-sdk/issues/7385). Tracking: [element-meta#39](https://github.com/element-hq/element-meta/issues/39). |
| **MSC3061 `shared_history` flag** on `m.room_key` (unstable `org.matrix.msc3061.shared_history`) | Marks which sessions may be shared later: set when the sender's history visibility was `shared`/`world_readable` at send time; MSC4268 reuses it. | Set by matrix-rust-sdk on room keys it sends. |
| `m.room_key_request` / `m.forwarded_room_key` | Re-sending a key to a device that missed it. | Answered for the user's **own** devices (and original recipients), not to a new user — no help for an agent. |
| Server-side key backup (`m.megolm_backup.v1.curve25519-aes-sha2`) + recovery key | The **same user's** new devices restore old keys. | Shipped; per user. An agent is a different user, so another user's backup gives it nothing; an agent's own backup would only hold keys it already had. |

A third-party page claims MSC4268 is in Matrix v1.19; not verified here.

## What we do — MSC4268, both ends (The-Glassy/matrix-mcp `history.py`)

1. **Flags.** Every matrix-mcp device (the spawner's, the agents', Glassy's once she runs this version) records the
   `shared_history` flag of each room key it receives, and sets it on the room keys it sends when the room's history is
   `shared`/`world_readable`; its outbound session is rotated when that changes (MSC4268).
2. **Spawn order.** The spawner creates the agent's device and publishes and **cross-signs** it
   (`matrix-mcp e2ee setup --cross-sign`) *before* the agent joins; then invites and joins it; then shares; then starts
   the agent. Members' clients therefore know the device before they send their next message.
3. **Sending** (`matrix_share_room_history`, in the spawner's own matrix-mcp): only while the room's history is
   currently shared (Element's rule); only flagged sessions — the rest are listed as withheld
   (`m.history_not_shared`); bundle encrypted (AES-CTR attachment) and uploaded; `m.room_key_bundle` with
   `sender_device_keys` (MSC4147), Olm-encrypted; **only to the device the spawner created** (it passes that device
   id), **only for users of the agents' namespace** (`MATRIX_MCP_SHARE_HISTORY_TO`), and **only if that device is signed
   by its owner's cross-signing keys** (MSC4268).
4. **Receiving** (every agent): a bundle is kept (inside the crypto store directory) until it can be judged. It is
   imported from the spawner (`MATRIX_MCP_HISTORY_FROM`), or — exactly as Element — from a user whose invitation to that
   room the agent accepted within 24 h (so Misha inviting an agent from Element works too). `sender_device_keys` must
   match the Olm sender; only the bundle room's keys are imported; who shared them is recorded. Bundles are processed
   after every sync (the first one included) and on every Codex tool call.
5. **No plaintext keys outside the crypto store.** `history.json` (flags, invitations, pending bundle locations and
   their decryption keys, who shared what) is 0600 inside the store directory. There is **no recovery key and no
   key backup** (none is needed for this; if one is added later, its key comes from OpenBao only).

**Differences from Element:** the sharer is the spawner's device (it invites), not the person who asked for the agent;
agents also trust the spawner without an invitation of their own (it joins them by appservice); our nio-based senders
flag `shared_history` too (Element-compatible); Glassy's own messages are shared only after her tenant runs this
matrix-mcp version (until then they arrive unflagged and are withheld).

## Trust and Element's shields

Each agent's device is signed by the agent's own self-signing key, which its master key signs, so Element shows it
as *verified by its owner* — no "unverified device" / "encrypted by a device not verified by its owner" warning, and
Element's history sharing will include it (it only sends bundles to cross-signed devices). The agent **user** stays
unverified from Misha's side (a grey shield, no warning), as anyone he has not verified. Making it green needs Misha's
own user-signing key to sign each agent's master key — an interactive verification per agent from his client; an
appservice cannot do it for him.

## Requirements and limits

- The room must share history: Element → room settings → Security & Privacy → "Who can read history?" → **Members
  (full history)**. Element's default for new encrypted rooms is not to share; the spawner's reply says when nothing
  was shared and why.
- The spawner can share only keys it holds: messages sent while it was in the room.
- Sessions without the flag (clients that do not set it) are withheld, as in Element.
- A bundle is at most 5 MiB (about 10 000 sessions).
- Same-uid caveat: agents run as the same OS user as the spawner, so an agent could read the spawner's crypto store;
  the dedicated container (homelab draft) with a separate user for agents removes that.

## Evidence (local Tuwunel 2.1.0, encrypted room with shared history, senders flagging like Element)

- 10 facts sent before the spawn → a Claude agent (11 keys shared) retold all 10 exactly; a fact sent after the spawn
  was read; after stop + revive a fresh re-read gave facts 3 and 11; a Codex agent spawned later (20 keys) read facts
  1, 10, 11; a second device of the agent user that the spawner did not create read **0** facts (28 events sealed);
  both agents' devices are cross-signed by their own accounts.
- matrix-mcp `tests/test_history_live.py`: nothing readable before sharing, everything after, later messages and a
  fresh session too; an unsigned device refused; a receiver that does not trust the sharer imports nothing.
