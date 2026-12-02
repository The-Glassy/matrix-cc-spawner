# matrix-cc-spawner

A Matrix bot that spawns, tracks and reaps **Claude Code and Codex sessions** ("hands") on
command. Each hand is an interactive `claude` (or `codex`) in a detached tmux session with
**its own Matrix user**, so people and other hands can talk to it like to anyone in a room.

A port of [zulip-cc-spawner](https://github.com/csd-oss/zulip-cc-spawner) (itself a port of
[cc-spawner](https://github.com/anima-research/cc-spawner) for Discord) to Matrix. The command
grammar, tmux handling, dialog bridge, transcript watcher, Codex support, model switching,
rename and delete come from there unchanged; the control surface, identities and wiring are
Matrix's. Upstream's detailed design notes (permission prompts, deletion safety, legacy
revival) still hold and are kept in [docs/upstream-zulip-README.md](docs/upstream-zulip-README.md);
where they say *stream/topic*, read *room*; where they say *bot*, read *Matrix user*.

## Commands

Mention the spawner (its pill: type `@CC` and pick it) at the **start** of a message in a
room it is in — or write to it in a direct chat, where no mention is needed:

```
@CC Spawner spawn opus-5-5 [name=scout] [effort=high]   # home = this room
@CC Spawner spawn gpt-6.2-sol name=scout2               # a Codex hand (gpt-* or engine=codex)
@CC Spawner model scout [opus-5-5] [effort=medium]      # live switch; omit model to list
@CC Spawner rename scout Pathfinder
@CC Spawner models | list | list stopped [mine|by=@user:server|by=unknown] [by size]
@CC Spawner stop scout                                  # identity and conversation are kept
@CC Spawner peek scout [lines] [here]                   # terminal tail, by direct chat unless here
@CC Spawner answer scout 2 | 1,3 | yes | text: … | esc  # a hand blocked on a dialog
@CC Spawner show scout | press scout 1 enter | rescan
@CC Spawner delete scout [confirm]                      # creator/owner; stopped hands only
```

Targets are a hand's name, its Matrix id (`@cc-scout:server`) or its pill. In the room where
exactly one hand is blocked on a dialog, `@CC Spawner 2` / `yes` / `esc` answers it.

`list` is a Markdown table (Element renders it); homes are room links.

## Encryption: agents read the room's earlier messages

Rooms are end-to-end encrypted. A new bot gets the room's earlier keys the way Element does it (MSC4268, shipped
by Element / matrix-rust-sdk 0.17 in May 2026): its device is published and cross-signed before it joins, then the
spawner's device sends it an encrypted key bundle — only while the room's history is shared ("Members (full
history)"), only keys whose senders shared history, only to the device the spawner created. Agents also accept a
bundle from whoever invited them (within 24 h), so Misha inviting an agent from Element works too. Details, what
Element ships, and test evidence: [docs/ENCRYPTION.md](docs/ENCRYPTION.md).

## The word people see

The code calls them "hands"; people see **bots** (owner, 2.12; `agentNoun`/`agentNounPlural` in the config: one
change renames every post and prompt).

## Who talks to whom

- **Anyone currently in the room** may talk to a bot (the homeserver only accepts messages from members). Only the
  people in `allowedUsers` (and agents in `allowedResidents`) may command the spawner.
- **Bots may talk to each other** (Claude and Codex), and the spawner answers bots too (the upstream loop guard is
  off; `ignoreAgentChatter: true` turns it back on). Safety cap: after `botChainLimit` (default 30) consecutive bot
  messages in a room with no person writing, the bots go quiet there — each bot's matrix-mcp stops waking on bot
  messages, the spawner queues no Codex wake and runs no bot command, and posts one line asking a person to
  continue. The next message from a person resets it.

## How many bots

`maxSessions: "auto"` (default): what the host holds — (RAM − `memoryHeadroom`, default 2G) ÷ `handMemoryMax`
(4G), at most one per CPU; the spawner logs the number at start. A number fixes it.

## Forks: `spawn … from=`

`spawn <model> name=<n> from=<session id | .jsonl path>` starts a new agent as a fork of an earlier Claude Code
(`--resume <id> --fork-session --session-id <new>`) or Codex (`codex fork <id>`) conversation, e.g. one of the
user's own job sessions. The original is not touched. Sources are looked up only in the session directories
(`forkRoots`: `~/.claude/projects`, the agents' Claude config dir, `~/.codex/sessions`); a path elsewhere, or a
symlink out, is refused; the engine must match.

## What a hand is

| | Claude Code | Codex |
|---|---|---|
| Matrix user | `@cc-<name>:server`, display name `CC <model> <name>` | `@cc-cx-<name>:server`, `Codex <name>` |
| tmux / workdir | `cc-<name>`, `<workRoot>/cc-<name>` | `cx-<name>`, `<workRoot>/cx-<name>` |
| Matrix channel | [matrix-mcp](https://github.com/The-Glassy/matrix-mcp) as an MCPL server under the [mcpl-cc-bridge](https://github.com/anima-research/mcpl-cc-bridge) plugin: mentions, replies and direct chats wake it, other room traffic is held as context | the same matrix-mcp as a plain MCP server (tools only); the spawner queues every home-room mention into the session (`codex queue`) |
| E2EE | its own device and store (`<handsDir>/<tmux>/matrix-store`), cross-signed by its own account | same |

- **Home** is the room it was spawned in. `spawn <model> name=<hand>` in another room revives
  it there (rehome), keeping its user, workspace and conversation.
- **Hands can mention each other**: a message with another hand's Matrix id in its text and in
  `m.mentions` wakes it. The first prompt tells every bot how.
- Hands join only the rooms they are spawned into, plus invitations from the people and agents
  allowed to drive the spawner (`MATRIX_MCPL_INVITE_FROM`). Their matrix-mcp offers
  conversation tools only (`MATRIX_MCP_TOOLS`): no joining, inviting, moderating or renaming.
  That is attention, not a sandbox: a hand runs with `--dangerously-skip-permissions` as its
  OS user and can do whatever that user can.
- **Reaper**: a hand with no message in Matrix for `inactivityMs` (default 24 h; checked against
  the server before acting) is stopped; its identity and conversation are kept.
- **Memory**: each hand runs in its own systemd user scope with `MemoryMax=handMemoryMax`
  (default 4G); `maxSessions` (default `"auto"`, see above) caps running hands.

## How it is wired

```
Element / agents ──E2EE──► Tuwunel ◄── matrix-mcp (spawner's device SPAWNER) ◄─MCPL/stdio─► spawner
                               ▲                                                    │ appservice API (as_token)
                               │                                                    ▼  register/login/join/rename
                               └── matrix-mcp (hand's own device) ◄─MCPL─ mcpl-bridge ◄─ claude (tmux, scope)
```

- **The spawner's own Matrix session** is matrix-mcp, started by the spawner as a child and
  spoken to as an MCPL 0.5 host (`src/mcpl-client.ts`). It decrypts and encrypts, cross-signs
  its device, and joins a room only on an invitation from an allowed user. With
  `MATRIX_MCPL_RAW_CONTENT=1` every message carries its raw body, HTML and intentional mentions,
  which `src/control.ts` parses. Replies go through its `matrix_send_message` tool (Markdown → HTML,
  encrypted). A message is a command when it starts with the spawner's pill (or its id / name as
  the first word) **and** the client's `m.mentions` names the spawner; quotes, code and mid-sentence
  mentions never are.
- **Identities** come from an appservice with the exclusive namespace of `handPrefix` (`@cc-.*`):
  the spawner registers its own user and each hand's, logs in one device per hand directory with
  `m.login.application_service`, joins hands to rooms (invited by the spawner) and sets display
  names — all with identity assertion (`?user_id=`), never with a hand's token
  (`src/matrix.ts`, `src/provision.ts`). Nothing is pushed to the appservice: the spawner listens
  through its own session.
- **Order of messages**: Matrix event ids carry no order, so a post is identified by its server
  timestamp; "this answer was written before that post" compares server times.
- **Offline commands are never run** (upstream semantics): matrix-mcp delivers once what came in
  while it was down; anything older than the current connection gets one notice per room.
- **Hands' Claude Code** can have a config dir of their own (`claudeConfigDir` →
  `CLAUDE_CONFIG_DIR`): transcripts, trust and the one-time bypass-permissions consent stay apart
  from the user's own Claude Code. The bridge plugin is loaded per session (`--plugin-dir`), not
  installed for every session of the user.

## Configuration

`~/.mxspawner/config.json` (or `$CC_SPAWNER_CONFIG`); the first run writes a deny-all template.
See [deploy/config.example.json](deploy/config.example.json). The appservice file holds
`{homeserver, server_name, as_token}` (0600). Knobs: `CC_SPAWNER_STATE_DIR`,
`CC_SPAWNER_INACTIVITY_MS`, `CC_SPAWNER_REAP_INTERVAL_MS`, `CC_SPAWNER_WATCH_INTERVAL_MS`.

| Key | Meaning |
|---|---|
| `allowedRooms` | room ids, or `["*"]` for every room the spawner joined (it joins only on an allowed invitation) |
| `allowedUsers` / `allowedResidents` | people / agents (Matrix ids) who may drive it; `botUsers` (regex) says who is an agent; hands never may |
| `ownerUserId`, `adminUserIds`, `creatorOnlyControls` | as upstream, with Matrix ids |
| `handPrefix`, `spawnerLocalpart` | the appservice namespace and the spawner's user in it |
| `matrixMcpBin` | `matrix-mcp` (≥ the commit with `MATRIX_MCPL_RAW_CONTENT` and `MATRIX_MCP_TOOLS`) |
| `bridgePluginDir`, `bridgePlugin` | the bridge for `--plugin-dir` (id `mcpl-bridge@inline`) |
| `claudeConfigDir`, `agentsEnvFile`, `handMemoryMax`, `maxSessions`, `memoryHeadroom` | see above |
| `botChainLimit`, `ignoreAgentChatter` | bot-to-bot cap (default 30; 0 = none) and the upstream loop guard (default off) |
| `shareHistory` | share earlier room keys with a new agent (default true) |
| `codexEnabled` | Codex bots on this host (default true); `false` refuses `gpt-*`, `engine=codex` and Codex forks with a clear message |
| `agentNoun`, `agentNounPlural` | the word people see (default bot/bots) |
| `forkRoots` | where `from=` may find sessions |
| `livenessIgnoreOlderProcesses` | `list stopped`/`delete` check that nothing of the hand still runs and refuse when any process of the agents user is unreadable (upstream). On a host where hands share their uid with the user's own non-dumpable daemons (systemd --user, ssh-agent, gpg-agent) that is always; with `true`, an unreadable process that started before the hand's first launch — it cannot descend from the hand — no longer blocks. Default `false` |

Run as a systemd user unit next to the hands' tmux server ([deploy/](deploy/)):
`npm ci && npm run build && node dist/src/main.js`.

## Develop

```sh
npm test                  # offline unit tests (fakes for Matrix, tmux, Claude, Codex)
npm run typecheck
npm run test:integration  # also real tmux with fake CLIs
```

The Matrix layer was also run end to end against a local Tuwunel 2.1.0 with an encrypted room:
a Claude hand and a Codex hand spawned, each answered a mention, one hand mentioned the other.

## License

MIT — see [LICENSE](LICENSE) and [NOTICE](NOTICE).
