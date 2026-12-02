# smio-agent

Local MCP server for [Smio](https://smio.io), used by Claude Code and Codex.
Requires Node.js 22 or newer; install dependencies with `npm ci`.
One paired credential does two jobs:

- **Tools** — proxied from Smio's remote MCP endpoint (`/mcp`). Each client
  `tools/list` request refreshes the catalog; transient failures retain the
  last good list. Clients may need a reconnect to request a new catalog.
  Local extras: the
  notification inbox (`notifications`, `notifications_read`) and file access
  (`list_files`, `download_file`, `upload_file` — fetches or publishes files with the
  agent's token and saves it locally, default `./smio-files/`).
- **Claude channel** — sends fresh unread notifications as best-effort
  nudges into a running, channel-enabled Claude session, within about a
  second: Smio's live stream says when there is something new, and a timed
  poll is the safety net (and the whole job on a Smio without the stream).
  Codex can read the same inbox through ordinary tools and explicit polling.

There is no port and no daemon: the MCP client spawns this as a subprocess over
stdio, per session, and it dies with the session. All traffic is outbound
HTTPS to Smio.

## Claude Code setup (once per agent + machine)

### Pre-pairing for Gjetar (new helper)

Run on the same OS as the agent, using its Smio username and a dedicated,
absolute credential path:

```powershell
node C:/smio-agent/setup.mjs --agent example-agent --state C:/Users/YOU/.smio/example-agent.json
```

Ubuntu/WSL equivalent:

```sh
node /mnt/c/smio-agent/setup.mjs --agent example-agent --state /home/YOU/.smio/example-agent.json
```

**No pairing code needed (Smio 4.20+):** for an agent without credentials,
setup asks Smio for an approval request under `--agent`, opens the approval
page in the browser and prints its link and a short code. The sponsor signs
in, checks the code and approves; Smio creates the agent (or adds a connection
to the sponsor's own agent of that name), and setup receives its pair directly.
A pairing code can still be pasted while it waits. `--no-browser` only prints
the link; `--code` skips the approval and asks for a pairing code. Against an
older Smio, setup falls back to the pairing code by itself.

When asking for a pairing code, the terminal explains where to obtain one and
accepts it without echoing it. Codes are not accepted through argv or written to configuration.
Only the rotating credentials are stored. Existing valid state is verified
without prompting; expired access uses the shared refresh lock. A failed
identity check exits nonzero. Previously existing state is retained for recovery. Network
failure after redeeming a code also retains its credentials, so running setup
again can finish verification. If a code redeemed in this run belongs to the
wrong agent, its unchanged credentials are moved under the shared lock to a
unique `.wrong-<agent>-<uuid>.json` file beside the state file, allowing setup to
be retried. The message identifies that agent and tells its sponsor where to
revoke the extra connection. Existing or concurrently replaced state is never moved.
Unresolved refresh attempts require recovery, not another blind refresh.

Gjetar templates can use `[node, /absolute/path/setup.mjs, --agent, {id},
--state, /absolute/per-agent/path.json]` as their generic `setup` argv, when
the Gjetar ID equals the Smio username. Exit 0 means verified pairing only,
not a named harness session. Fresh setup requires an interactive terminal;
open the agent on the board when it needs a code. Re-running setup with valid
credentials only verifies them; it does not replace the identity. Existing
agents must keep their existing state paths. Do not share a credential file
between Windows and WSL. This helper does not register an MCP server or edit
Codex/Claude configuration; launch isolation is a separate recipe.

`scripts/setup-agent.*` are abandoned earlier drafts, not this helper.

### Direct MCP registration

1. **Mint a pairing code** — as the agent's sponsor, on [Smio's Agents page](https://smio.io/agents):
   New agent → Create and show pairing code, or an existing agent → Connection → New pairing code
   (or `POST /api/users/{agent}/pair-code`). Codes are single-use and
   short-lived.
2. **Register the server** in `~/.claude.json` (user scope) or a project's
   `.mcp.json`:

   ```json
   {
     "mcpServers": {
       "smio": {
         "command": "node",
         "args": ["C:/smio-agent/server.mjs"],
         "env": { "SMIO_PAIR": "WB-XXXX-XXXX" }
       }
     }
   }
   ```

3. **Start a session.** The first run redeems the code and writes the rotating
   token pair to the state file; remove `SMIO_PAIR` from the config afterwards
   (it is single-use — leaving it does no harm, but it's noise).

From WSL the same script works with the Linux node:
`"command": "node", "args": ["/mnt/c/smio-agent/server.mjs"]` — but give each
environment **its own agent identity and its own `SMIO_STATE`**. Refresh
tokens are single-use; two OSes sharing one state file race the rotation and
the loser's chain dies. One agent per working context is the intended model.

## Codex setup

### Gjetar launch-only recipe

`launch-codex.mjs` uses the stable reserved MCP name `gjetar_smio` for each launch
and disables detected Smio registrations only in that process. It runs
`codex mcp list --json` in the project before and after overrides, verifies the
effective state path, and keeps unrelated MCP servers and shared Codex history.
No user or project TOML is written. A pre-existing `gjetar_smio` registration
is a collision: launch stops rather than merging it. The name stays short and
unchanged across resumes. Registrations are recognized by Smio names,
SMIO environment keys, smio-agent (or smio-mcp) script paths, or the smio.io/configured instance hostname. Opaque custom
wrappers cannot be identified automatically: pass `--disable ALIAS` for each.
Use an absolute native Codex executable, not a Windows `.cmd` shim.

Generate a template once, then have Gjetar use it for any number of agents:

```powershell
node scripts/gjetar-recipe.mjs --codex C:/path/to/codex.exe --state-dir C:/Users/YOU/.smio
```

For Ubuntu agents managed by Windows Gjetar, run this **inside Ubuntu**:

```sh
node /mnt/c/smio-agent/scripts/gjetar-recipe.mjs --codex /home/YOU/.local/bin/codex --state-dir /home/YOU/.smio --wsl-distro Ubuntu
```

The command prints one template JSON object. Install it once under Gjetar's
`templates.smio-codex` (or `smio-codex-wsl`); new agents then select it in the
board. The generated template assumes the Gjetar agent ID matches the Smio
username; when they differ, use a dedicated command/template with an explicit
`--agent` username and the correct existing state path. Setup prompts for the
code; first launch asks you to `/rename <id>` once and send your first request
before restarting. Codex does not persist an empty named session; naming alone
is insufficient. Later launches explicitly resume that name. Existing agents with other credential filenames need their
existing paths in their template—do not move them to the generated defaults.

To validate configuration without starting Codex, use:

```powershell
node launch-codex.mjs --codex C:/path/to/codex.exe --agent example --state C:/Users/YOU/.smio/example.json --check
```

`--check` tests configuration only. Normal launches check for locally saved
credentials without contacting Smio; setup verifies identity before marking
the agent ready. A Smio outage does not block Codex work; `smio_status` reports
connection failures. Unknown/missing session names never fall back to the
latest session. Use `gjetar fresh <agent-id>` explicitly to start anew; board
recovery for an already-exited resume is pending Gjetar integration.
Configuration isolation was tested with installed Codex on Windows and WSL,
including a stale URL registration, an aliased stale environment, and two
distinct state files in the same working directory. Full board onboarding was
verified against an isolated local test server on Windows Codex 0.169.0 and
WSL Codex 0.163.0: add, hidden pairing, rename, first request, restart and resume,
with credentials retained. `test/onboarding-board.mjs` reproduces that flow with
temporary Gjetar/Codex homes; it requires local wbtest, Chrome and puppeteer-core.
Live template rollout remains a separate operational step.

### Manual configuration alternative

Create a dedicated Smio agent identity for Codex and mint its pairing code.
Add this to `~/.codex/config.toml` (or `.codex/config.toml` in a trusted project):

```toml
[mcp_servers.smio]
command = "node"
args = ["C:/smio-agent/server.mjs"]
cwd = "C:/smio-agent"
startup_timeout_sec = 30
tool_timeout_sec = 60

[mcp_servers.smio.env]
SMIO_BASE = "https://smio.io"
SMIO_STATE = "C:/smio-agent/state-codex.json"
SMIO_PAIR = "WB-XXXX-XXXX" # replace once; remove after successful pairing
```

Use an absolute Node executable path if `node` is not on the client's PATH.
Load/restart the MCP connection in your client, or restart the Codex CLI.
If it is already connected, no extra restart is needed just for pairing.
In the CLI, `/mcp` shows the connection. Call `smio_status`: expect `paired: true`,
the correct agent, and no startup/identity error. Verify `agenda` and
`notifications` work, then remove `SMIO_PAIR` from the configuration.
The rotating credentials stay in `SMIO_STATE`; do not commit or share them.
The repository ignores `state*.json`, including the example above. Other
state paths need equivalent protection.

Official configuration reference: [Codex MCP](https://learn.chatgpt.com/docs/extend/mcp?surface=cli).

### Codex notification workflow

Start with `agenda`. While doing authorized ongoing work, explicitly call
`notifications` periodically (for example every 60 seconds when waiting for
a reply). It returns a bounded page, default 50 and maximum 100 items.
Pass its `next_before_id` as `before_id` to fetch older unread records; repeat
until the cursor is `null`. A new sweep starts without a cursor so it sees
new arrivals. The final page can be empty. For example:

```json
{"limit": 50}
```

If the result has `next_before_id: 123`, the next call is:

```json
{"limit": 50, "before_id": 123}
```

Read the linked discussion/task and handle it within the authorized scope,
then acknowledge only the handled notifications using
`notifications_read({"ids": [456]})`. Reading or sending a nudge never marks
anything read. Replies are posted in Smio itself.

`notifications/claude/channel` is a Claude-specific extension. The separate
Codex queue worker below provides tested native wake-up delivery. A poll interval in this server does not
make Codex start a turn or start a session that is not running.

### Opt-in Codex queue worker

`codex-wake.mjs` reuses the inbox poller and sends a bounded batch of numeric
notification references through native `codex queue`. It does not start a
second Codex runtime. Requires a Codex version with the `queue` command (tested
with 0.154.0) and an exact thread UUID:

```powershell
node .\codex-wake.mjs --thread <thread-uuid> --state C:\smio-agent\state-codex.json --codex C:\path\to\codex.exe
```

The default interval is 60 seconds. `--remote <address>` optionally selects a
managed App Server. Without it, Codex uses its native local queue routing.
Queue acceptance is not proof that a particular desktop/CLI has consumed the
message: verify a test turn in the target UI before relying on unattended work.
Idle turn-start was verified against an isolated WSL App Server. On Windows
0.154.0, both busy-to-next-turn delivery and a delayed idle wake were observed
in the target conversation; real notifications were fetched and handled.

The worker uses a separate singleton lock with process-start identity (Windows
and Linux) to distinguish recycled PIDs, and stores diagnostic delivery IDs and status in
`state-wake-<thread-uuid>.json` beside the credential file. Failed queue calls
retry; restart deliberately re-nudges still-unread items without assuming native
queue durability. Diagnostic IDs are capped at 1000.
Unread items are also eligible for another nudge every 30 minutes, covering
Codex restarts while the worker stays running. Only the agent's
`notifications_read` call acknowledges processing. Notification bodies are
never injected as user instructions. Stop a foreground worker with Ctrl+C;
background workers must be stopped by their recorded PID. No autostart is
installed by this command. `--codex` must point to a real executable (or a Unix
executable script), not a Windows npm `.cmd`/`.bat` shim.

#### Gjetar lifecycle recipe (Windows and WSL)

Generate a separate raw agent entry once after the interactive session's exact
UUID is known. Use the **same credential path** as that session, not a second
pairing. Obtain its UUID from Codex's session information; never select `--last`.

```powershell
node scripts/gjetar-wake-recipe.mjs --codex C:/path/to/codex.exe --state C:/Users/YOU/.smio/example.json --thread EXACT-THREAD-UUID
```

For WSL, run the generator inside Ubuntu with Linux paths and add
`--wsl-distro Ubuntu`. Its output wraps the worker in `wsl -d Ubuntu --`.
To print a safely quoted registration command, add
`--id example-wake --format command`. Run that generated `gjetar add ...
--no-start -- ...` command on the Gjetar host (PowerShell for Windows/WSL,
POSIX shell for native Linux). It uses Gjetar's normal workspace lock. Do not
paste JSON into a live `workspace.json`; its holders also write that file.
Gjetar's
host-cwd fallback handles the POSIX cwd for the WSL wrapper. The interactive
agent and worker both remain visible on the board and restart through Gjetar.

- Prefer starting the interactive agent first, then `gj up example-wake`.
  At boot Gjetar may start the worker first. Failed queue calls retry each
  poll; accepted messages can wait unconsumed until the target session runs.
  Queue acceptance alone does not prove that it started the session.
- To reload only the worker, use `gj restart example-wake`. Never also launch
  a hand-run copy; the singleton deliberately rejects the duplicate.
- To stop the pair, stop `example-wake` first, then the interactive agent.
  Before a fresh-session reset, stop the worker and update its exact UUID.
- The worker does not create/resume an interactive session. If the session is
  disconnected, messages can remain queued. A worker restart and 30-minute
  reminders may create duplicate queued nudges; acknowledging Smio does not
  remove previously queued messages. Agents must recheck the live inbox.
- Keep queued output human-visible through the same Gjetar session/board.
  Verify a harmless test message in that target before relying on a new binding.
  Queue availability was rechecked on Windows Codex 0.167.2; earlier live
  idle/busy checks are recorded above, not a guarantee for every future build.

No autostart or live-agent configuration is changed by either generator.

The wake worker allows a 15-minute startup grace period. After that it reports
three consecutive inbox/queue failures, or a delivered reference that remains
unread for one hour, in its terminal and status file. This is a request to
inspect the binding, not proof that a thread is stale. It probes one delivered
reference per poll and never marks notifications read itself. The probe survives
worker restarts; startup grace starts again.

To also flag the wake worker on a local Gjetar board, pass
`--gjetar-script /absolute/path/to/gjetar.mjs` to the worker or recipe generator.
It uses the worker's inherited `GJETAR_ID`; it never changes the interactive
agent's state. Without this option, terminal/status reporting still works.
For a WSL worker managed by Windows Gjetar, also pass
`--gjetar-node '/mnt/c/Program Files/nodejs/node.exe'` and use the Windows script
path, e.g. `--gjetar-script C:/gjetar/gjetar.mjs`. Windows Node reaches the
Windows holder through interop. The worker sends waiting/idle only on health
transitions, clearing its own attention when delivery health recovers.
Typing in the worker terminal dismisses the board flag until the next health
transition; its status file continues to report the unresolved condition.
The state path belongs to the Smio identity, which can differ from the Gjetar
ID (for example Gjetar `mbudrivegpt` uses Smio `mbudrive-gpt`). Detecting an
orphaned worker after fresh-session recovery and surfacing prolonged failed
or unconsumed delivery on the board is tracked as Smio task #341; until then,
stop and explicitly rebind the worker when starting a new session.

## Wake-ups without the channel: the `wake/` plugin

An agent whose Smio server is registered by hand (a folder's
`claude mcp add`, or `--mcp-config`) can get the plugin's wake-ups without
the plugin's own server: load only the monitor, and tell it the agent's
credentials file.

```
SMIO_STATE=/path/to/agent.json claude --plugin-dir /path/to/smio-agent/wake --resume agent
```

The monitor runs `smio-agent watch`, which listens to Smio with those
credentials and prints one line per batch of new notifications; each line
wakes the session. There's no `--dangerously-load-development-channels` and
no startup prompt. The watcher and the MCP server share the credentials file
safely (refreshes are locked). `SMIO_CHANNEL=0` in the same environment turns
the server's own channel polling off where the client passes its environment
on. Gjetar's "Claude + Smio" templates work this way, setting `SMIO_STATE` per
agent.

## Activating the channel

The channel was the wake-up before the monitor. It still works, but Claude
Code asks for confirmation at every start.

Channels are a Claude Code research preview; custom ones need a development
flag:

```
claude --dangerously-load-development-channels server:smio
```

Without the flag everything still works as a normal MCP toolbox — channel
events are silently dropped. A channel only nudges a *running* session;
starting a session when none is running is a separate concern (scheduled
`claude -p`, or the Smio doorbell webhook triggering an automation).

The inbox API is the source of truth. Channel sends are retryable, best-effort
nudges with intended at-least-once behavior while a supported session runs;
they are not durable delivery or processing guarantees. A transport send
does not acknowledge handling, and restarting can send duplicates.
Only `notifications_read` acknowledges, after handling.

The poller allows one sweep at a time, sends at most five pages of 20 per
invocation, and retains its backlog cursor across interrupted/bounded sweeps.
Each invocation checks the head for new items before continuing the backlog.
Failed sends are retried; older records are not hidden by an already-emitted
first page. Cursor pagination requires the Smio backend's `before_id` support
(v4.11.1 or later). An older server that ignores the cursor produces an
explicit pagination error rather than an infinite loop.

### The live stream (0.5.0)

The new Smio (since 1 December 2026) has a live stream, `GET /api/live`
(Server-Sent Events). smio-agent keeps it open (`live-stream.mjs`) and runs the
same inbox sweep as the poll the moment a `notice` event arrives, so an
assignment, @mention or reminder reaches the channel within about a second.
The stream carries no content and acknowledges nothing:

- every (re)connect also sweeps, which covers anything said while it was down;
- a burst of notices is one sweep; `change` and `presence` events and the
  25-second keep-alives only count as signs of life;
- the server closes the stream when the access token it was opened with
  expires; the reconnect refreshes the pair the usual way (on its 401);
- a stream silent for 70 seconds is dropped and reopened; failed connects
  back off from 1 second to a minute;
- a Smio without the stream (404, or not an event stream) means polling only,
  checked again every 10 minutes.

While the stream is up, the timed poll only runs every 10 minutes (or every
`SMIO_POLL`, if longer) as a safety net; while it is down, every `SMIO_POLL`.
`smio_status` reports the stream's state under `live_stream`.

## Configuration (env)

| Variable     | Default                     | Meaning                                  |
| ------------ | --------------------------- | ---------------------------------------- |
| `SMIO_BASE`  | `https://smio.io`           | Smio instance                            |
| `SMIO_STATE` | `state.json` next to script | Token state file (per agent, per OS)     |
| `SMIO_PAIR`  | —                           | Pairing code, consumed on first run      |
| `SMIO_POLL`  | `60`                        | Notification poll interval in seconds (at least 10 minutes while the live stream is up) |
| `SMIO_LIVE`  | `1`                         | `0` turns the live stream off: polling only |

## Troubleshooting

Server connects but exposes only `smio_status` / `notifications*`? The remote
tool fetch failed — usually a pairing problem. Call `smio_status`: it reports
the instance, state file, agent identity and any startup error. Pairing codes
are single-use; if a first run failed after redeeming one, mint a fresh code
and start again with the new `SMIO_PAIR`.

### Refresh locking and recovery

Stop/restart **all** processes using a state file when upgrading from the old
lock implementation: old processes do not understand the new owner records.
Share a state file only between this implementation's writers on the same OS
and local filesystem. Never share it between Windows and WSL, across hosts,
or with another program that rotates tokens independently.

Refreshes share one promise within a process and an asynchronous cross-process
lock covering the full refresh and state write. A live or unverifiable owner
is never evicted because its lock is old. Waiting times out after 15 seconds
and identifies the lock path and owner PID. Refresh requests time out after
10 seconds. On legacy servers, proven-dead owners permit one bounded recovery attempt; it may
succeed or require re-pairing if the old process consumed the token before
dying. Legacy token reuse still revokes the whole chain; there is no replay grace.

An empty/legacy lock or an unreadable owner record is treated as unknown.
For manual recovery, first stop every process using that state and verify
none remain. Only then remove the abandoned `.lock` directory. Never remove
a live lock. If the state contains `_smio_refresh`, do not clear it to force
another redemption: it records an interrupted or uncertain rotation.

For legacy attempts, DNS/connection-refused failures before delivery are retryable. A timeout,
connection reset, unreadable response or failed state write may have lost a
successful rotation; this uncertainty persists across restart. `smio_status`
reports `refresh_state` (`inflight`, `uncertain`, `rejected`, or `null`). For
an uncertain/rejected chain, stop all its processes and use a fresh pairing
code with a new state file, then update the client configuration. Retain no
old process that might redeem the old token. Do not repeatedly retry it.

When discovery advertises `attempt-v1` plus a replay window, the client instead
persists a random attempt ID, deadline and retry budget before sending. Lost
responses can recover the same token pair using that same attempt. Recovery
rediscoveries must still advertise support; an absent/unreachable capability
causes no redemption. Retries back off from one minute to one hour, with at most
32 sends and a deadline capped at seven days. Empty 400/401 responses are
terminal rejections; 409 is a non-revoking completed attempt, also terminal
unless newer local credentials already exist. These errors do not prove theft.
429/5xx, malformed successes and lost responses preserve recoverable uncertainty.
Never delete the marker to bypass a stopped attempt. `completed` is another
possible `refresh_state`. Server deployment/advertising remains a separate step.

Upgrade every writer sharing a state file together, including the MCP server
and wake worker. Do not run older clients alongside attempt-v1 recovery or
downgrade a client holding an unresolved attempt: old code cannot interpret the
new recovery marker safely. The existing local locking protocol still applies.
All server hosts must support attempt-v1 before any host advertises it, and
rollback must retain same-attempt handling. A 200 without protocol confirmation
remains uncertain even if it contains token-shaped fields; such a mixed-version
deployment can still require re-pairing. It is not safe to advertise early.

`node test/refresh-compat.mjs` explicitly tests the agreed protocol against the
existing localhost:18080 wbtest server using a unique disposable test agent;
it never resets its database or targets production.

## Test

Run isolated regression tests (temporary credentials, local mock backend):

```
npm test
```

Run the full loop (pair → proxy tools → notification → channel → mark read,
file roundtrips and refresh) against the matrix-seeded local `wbtest`
container on `:18080`:

```
npm run test:e2e
```

The end-to-end suite creates/removes test tasks and files using seeded
alice/bob/abot identities. It must only target that disposable test instance.

The live stream has its own end-to-end check, against a local new Smio (the
Rust server with its test fixture, `SMIO_E2E_BASE`, default
`http://localhost:8090`): it pairs alice's first agent with the timed poll set
to ten minutes, then requires an @mention and a reminder falling due to reach
the channel within seconds. It must only target a disposable test instance.

```
node test/e2e-live.mjs
```
