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

Rooms are end-to-end encrypted. A new agent gets the room's earlier keys the way Element does it (MSC4268, shipped
by Element / matrix-rust-sdk 0.17 in May 2026): its device is published and cross-signed before it joins, then the
spawner's device sends it an encrypted key bundle — only while the room's history is shared ("Members (full
history)"), only keys whose senders shared history, only to the device the spawner created. Agents also accept a
bundle from whoever invited them (within 24 h), so Misha inviting an agent from Element works too. Details, what
Element ships, and test evidence: [docs/ENCRYPTION.md](docs/ENCRYPTION.md).

## The word people see

The code calls them "hands"; people see **agents** (`agentNoun`/`agentNounPlural` in the config, one change
renames every post, prompt and brief).

## Forks: `spawn … from=`

`spawn <model> name=<n> from=<session id | .jsonl path>` starts a new agent as a fork of an earlier Claude Code
(`--resume <id> --fork-session --session-id <new>`) or Codex (`codex fork <id>`) conversation, e.g. one of the
user's own job sessions. The original is not touched. Sources are looked up only in the session directories
(`forkRoots`: `~/.claude/projects`, the agents' Claude config dir, `~/.codex/sessions`); a path elsewhere, or a
symlink out, is refused; the engine must match.

## Seeds (standing roles)

A hand can start from a **seed**: a versioned Markdown file with front matter that gives it a standing role.

```
@CC Spawner seeds                               # list: name, version, what it does, model, who may spawn it
@CC Spawner seed qa                             # show one; `seed common` shows the rules every hand gets
@CC Spawner spawn name=qa1 seed=qa              # model/effort from the seed (qa: opus-5-5, effort high)
@CC Spawner spawn gpt-6.2-sol name=qa2 seed=qa  # the pair's other half: an explicit model wins
@CC Spawner reseed qa1 release-operator         # a running hand takes a new or updated seed
```

```markdown
---
name: qa                         # = file name
description: one line            # shown by `seeds`
version: 1                       # bump when the brief changes (git keeps the history)
model: opus-5-5                  # or `models: [opus-5-5, gpt-6.2-sol]` for a pair (first = default)
effort: high                     # optional; engine: claude|codex optional
home: "#cc-qa:smartie.team"      # optional: the home when spawned from a direct chat
spawners: ["@mk:smartie.team"]   # optional: only these may spawn or reseed with it
---
The brief: role, rules, what to post where, stop conditions.
```

- **Where seeds live**: the repo's [`seeds/`](seeds/) (defaults: `qa`, `release-operator`, `devops`,
  `data-sources`, `research`) and the operator's `seedsDir` (ours), which overrides a default of the
  same name. Files are read on every use: edits apply without a restart.
- **Common rules**: every brief starts with [`seeds/_common.md`](seeds/_common.md) — no contact outside
  our Matrix rooms or with third parties, no production change without the human gate, check every
  claim, never print secrets, report in the home room — plus the operator's `_common.md` appended. An
  operator file can add rules, never drop these.
- **What the hand gets**: the composed brief (common rules + the seed's) is written to
  `<handDir>/brief.md`. A Claude hand gets it as system instructions (`--append-system-prompt-file`,
  on every launch) and its first turn points at it; a Codex hand gets its text in its first prompt.
  The registry records seed, version, source and the brief's digest; `list` shows each hand's seed.
- **Revival** keeps the hand's seed and brief; `spawn … name=<hand> seed=<other>` replaces them.
- **`reseed <hand> <seed>`** (running hands): the brief file is replaced, then the hand is told by a
  message — typed into its own pane (Claude) or queued (Codex) — to re-read it and follow it from
  then on, and to say in one line what changes. Its conversation stays; what it did under the old
  brief is not undone. A Claude hand's system instructions show the new file from its next launch.
  If the message cannot be delivered, the old brief is restored and nothing is recorded. A blocked
  hand (dialog open) must be answered first. Follows `creatorOnlyControls` and the seed's `spawners`.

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
  `m.mentions` wakes it. The seed tells every hand how.
- Hands join only the rooms they are spawned into, plus invitations from the people and agents
  allowed to drive the spawner (`MATRIX_MCPL_INVITE_FROM`). Their matrix-mcp offers
  conversation tools only (`MATRIX_MCP_TOOLS`): no joining, inviting, moderating or renaming.
  That is attention, not a sandbox: a hand runs with `--dangerously-skip-permissions` as its
  OS user and can do whatever that user can.
- **Reaper**: a hand with no message in Matrix for `inactivityMs` (default 24 h; checked against
  the server before acting) is stopped; its identity and conversation are kept.
- **Memory**: each hand runs in its own systemd user scope with `MemoryMax=handMemoryMax`
  (default 4G); `maxSessions` (default 4) caps running hands.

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
| `claudeConfigDir`, `agentsEnvFile`, `handMemoryMax`, `maxSessions` | see above |
| `seedsDir` | our seeds (override the repo's by name; `_common.md` there adds rules) |
| `shareHistory` | share earlier room keys with a new agent (default true) |
| `agentNoun`, `agentNounPlural` | the word people see (default agent/agents) |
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
