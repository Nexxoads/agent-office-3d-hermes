# Hermes Agent integration

Agent Office 3D now understands **Hermes Agent** (the `hermes` CLI gateway) in
addition to Claude Code hooks and demo mode. Every Hermes session/agent of the
user appears live as a character in the office:

| Hermes state | Office behaviour |
| --- | --- |
| session created / active | character enters, takes a desk (`hr-…` short id, role "Hermes Agent") |
| `last_activity_description` changes | character is **working** on that tool (`tool.start`, badge + typing particles) |
| session ends (`ended_at`) | character leaves (`session.end` → disconnected) |
| waiting / permission-like activity | **waiting** badge (permission.request) |

## Architecture

```
Hermes gateway (HTTP API, loopback)
        ▲  GET /api/sessions (header: x-hermes-gateway-ticket, single-use)
        │
server/hermes/bridge.ts   (spawned inside the office server process)
        │  diff → IngestEnvelope POST /api/events/hermes (loopback, token)
        ▼
server/adapters/hermes/normalize.ts  (whitelist + privacy validation)
        ▼
OfficeEngine → WebSocket → 3D office UI
```

Two pieces:

1. **Adapter** (`server/adapters/hermes/`): validates `POST /api/events/hermes`
   envelopes exactly like the Claude Code adapter (whitelisted fields only,
   control/bidi chars stripped, ids/tool names charset-checked). Any external
   forwarder can also POST events itself using the same envelope schema.
2. **Bridge** (`server/hermes/bridge.ts`): polls the gateway's
   `GET /api/sessions` and converts the diff into events. The gateway requires
   single-use tickets: the bridge keeps `hermes gateway tickets --serve` open
   and mints one fresh ticket per request by writing
   `{"id":N,"purpose":"native-http"}` lines to its stdin.

## Privacy

Only whitelisted session fields are forwarded (id, title, model, source, cwd,
end_reason). `last_activity_description` is reduced to its leading tool token
(e.g. `delegate_task`, `terminal`) — everything after the first token is
dropped before leaving the machine. No prompts, messages or file contents are
ever read.

## Configuration (environment variables)

| Variable | Meaning | Default |
| --- | --- | --- |
| `HERMES_GATEWAY_URL` | Gateway API origin, e.g. `http://127.0.0.1:54650`. Empty/absent = bridge disabled | — |
| `HERMES_GATEWAY_TOKEN` | Static ticket (overrides the tickets subprocess) | — |
| `HERMES_GATEWAY_TICKETS_CMD` | Ticket-minting command | `hermes gateway tickets --serve` |
| `HERMES_BRIDGE_POLL_MS` | Poll interval (min 2000) | 4000 |
| `HERMES_OFFICE_URL` / `HERMES_OFFICE_TOKEN` | Self-POST target (used when the bridge runs outside the server process) | `http://127.0.0.1:4317` |
| `AGENT_OFFICE_TOKEN` | Pins the office ingest token (hex, 32-128 chars) | generated |
| `OFFICE_ALLOWED_HOSTS` | Comma-separated public hostnames (Docker entrypoint → `--allowed-host`) | `office.nexxoia.com` |

## Running locally on the Mac (gateway and office on the same machine)

```bash
export HERMES_GATEWAY_URL=http://127.0.0.1:54650   # from: hermes gateway attach
npm run build && npm start
```

The bridge starts automatically, and every Hermes session (Telegram, TUI, cron,
kanban workers…) shows up as a character.

## Remote deployment (Dokploy on 95.111.232.163) watching the Mac

The gateway binds to loopback only (by design). Two options:

1. **SSH reverse tunnel** (recommended): run on the Mac
   `ssh -N -R 54650:127.0.0.1:54650 root@95.111.232.163`, then set
   `HERMES_GATEWAY_URL=http://127.0.0.1:54650` in the Dokploy service.
   The tickets command must also exist on the VPS (or use `HERMES_GATEWAY_TOKEN`).
2. **Forwarder on the Mac**: a small loop on the Mac polls the gateway and POSTs
   sanitized envelopes to the public office:

   ```bash
   OFFICE=https://office.nexxoia.com
   TOKEN=<AGENT_OFFICE_TOKEN of the deployment>
   while true; do
     node --experimental-strip-types scripts/hermes-forwarder.mjs "$OFFICE" "$TOKEN" || true
     sleep 2
   done
   ```

   (`scripts/hermes-forwarder.mjs` reuses the same bridge code with
   `HERMES_OFFICE_URL` pointing at the public URL.)

Without any of these, the deployed office simply runs in demo / Claude Code
hook mode — it never breaks.

## Envelope schema for external forwarders

`POST /api/events/hermes` (header `x-agent-office-token`, JSON):

```json
{
  "v": 1,
  "source": "hook",
  "ts": 1734096000000,
  "payload": {
    "hermes_event": "SessionStart",       // SessionStart|SessionEnd|Activity|ActivityEnd|Waiting|Done
    "session_id": "20261103_183839_efd22f6a",
    "session_title": "Optional title",
    "model": "z-ai/glm-5.3",
    "cwd": "/Users/daser/project",
    "source": "telegram",                 // session.start only
    "reason": "startup_orphan_reap",      // session.end only
    "tool_name": "delegate_task",         // Activity/ActivityEnd
    "notification_type": "waiting_user"   // Waiting
  }
}
```

Everything else is dropped by the adapter.

## Subagent visibility (delegate_task children)

The gateway bridge only sees **gateway sessions**. Subagents spawned with
`delegate_task` are not gateway sessions, so they never appear in the office.
`scripts/subagents-forwarder.mjs` closes that gap: it runs next to the gateway
(on the Mac) and watches the delegation live transcripts

```
~/.hermes/cache/delegation/live/<delegation>/manifest.json + task-N.log
```

polling every ~2.5 s, and announces **one office session per delegation task**:

| Transcript signal | Office event |
| --- | --- |
| delegation dir detected (log may not even exist yet) | `SessionStart` — the character is visible immediately, `agent_name` = the subagent's name from `You are 'X'` in the goal / kickoff context (never the `sa-…` id), role `subagent`, session id `sa-<delegation>` |
| new `tool \| -> name(args)` line | `ActivityEnd` (previous tool) + `Activity` with the new tool token — the process shown on the character is always the latest one |
| transcript quiet for 90 s while still running | `ActivityEnd` + `Done` → the character stays **visible but idle** (sitting, waiting) |
| manifest `status != running`, a `final \| end status=…` line, or the dir disappearing | idle, then `SessionEnd` **after a 60 s linger** — a finished subagent stays visible at least a minute before leaving |
| silent for 3 min while still working | heartbeat `Activity` so the character does not decay into `unknown` |

Run it (same style as the gateway forwarder, no extra dependencies):

```bash
node --experimental-transform-types scripts/subagents-forwarder.mjs \
  https://office.nexxoia.com <ingest-token>
```

Restart: kill the process and run the same command again (or wrap it in a
`while true; do … || true; sleep 2; done` loop). The forwarder re-announces any
session the office lost after a restart (it diffs against `GET /api/state`).

Privacy is identical to the gateway bridge: only the session id, the short
agent name/role, the model, the source (`subagent`), the end reason and the
**leading tool token** (e.g. `terminal`, `read_file`) leave the machine. Goals,
prompts, transcript text and tool arguments are never forwarded — the adapter
re-validates everything (`agent_name` / `agent_role` must match a short, safe
charset, everything else is dropped).

Env overrides: `HERMES_DELEGATION_DIR`, `HERMES_SUBAGENTS_POLL_MS`,
`HERMES_SUBAGENTS_IDLE_MS` (default 90 s), `HERMES_SUBAGENTS_LINGER_MS`
(default 60 s), `HERMES_SUBAGENTS_HEARTBEAT_MS`.
