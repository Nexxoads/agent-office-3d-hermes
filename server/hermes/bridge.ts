/**
 * Hermes gateway bridge: a server-side poller that subscribes to the user's
 * Hermes Agent gateway and feeds every Hermes session into the office as
 * (privacy-sanitized) events, so Hermes agents appear as characters.
 *
 * How it works:
 *   1. Tickets: the gateway's HTTP API is guarded by single-use tickets. The
 *      bridge spawns `hermes gateway tickets --serve` once and keeps it open:
 *      every poll mints a fresh single-use ticket by writing one JSON line
 *      ({"id": N, "purpose": "native-http"}) and reading the ticket from
 *      stdout. A static token can be provided instead via HERMES_GATEWAY_TOKEN
 *      (useful when a forwarder keeps a long-lived credential).
 *   2. Poll: GET {HERMES_GATEWAY_URL}/api/sessions?limit=100 with header
 *      `x-hermes-gateway-ticket`. Returns the session list (id, title, model,
 *      source, is_active, ended_at, last_activity_at, last_activity_description).
 *   3. Diff → events: each diff becomes one IngestEnvelope POSTed to this very
 *      service at /api/events/hermes, which validates it through the Hermes
 *      adapter (same hardened path as every other provider).
 *
 * Privacy: the bridge forwards ONLY whitelisted fields. Free-form
 * `last_activity_description` text is reduced to a leading tool-like token
 * (e.g. "delegate_task", "terminal") — everything after the first token is
 * dropped before it ever leaves this machine.
 *
 * Enable (server-side env):
 *   HERMES_GATEWAY_URL      e.g. http://127.0.0.1:54650 (empty/absent = disabled)
 *   HERMES_GATEWAY_TOKEN    optional static ticket (overrides tickets subprocess)
 *   HERMES_GATEWAY_TICKETS_CMD  override the ticket-minting command
 *   HERMES_BRIDGE_POLL_MS   poll interval, default 4000 (min 2000)
 *
 * When the gateway is not reachable the bridge stays silent and the office
 * keeps working with its other sources (Claude Code hooks, demo mode).
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';

export const HERMES_TICKET_HEADER = 'x-hermes-gateway-ticket';
const DEFAULT_POLL_MS = 4000;
const MAX_SESSIONS = 100;
/** Only sessions active in the last N ms appear as characters. */
const ACTIVE_WINDOW_MS = 6 * 60 * 60 * 1000;
/**
 * How often the office state is read to re-announce sessions it does not know
 * (e.g. after the office service restarted): without this, a restart would leave
 * already-seen sessions invisible until their current tool changes.
 */
const RESYNC_MS = 15_000;

interface BridgeOptions {
  gatewayUrl: string;
  officeUrl: string;
  officeToken: string;
  staticToken?: string;
  ticketsCmd?: string;
  pollMs?: number;
  log?: (msg: string) => void;
}

interface SessionRow {
  id: string;
  title?: string;
  model?: string;
  source?: string;
  cwd?: string | null;
  is_active?: boolean;
  ended_at?: number | null;
  end_reason?: string | null;
  last_activity_at?: number | null;
  last_activity_description?: string | null;
}

interface SeenSession {
  toolToken: string;
  active: boolean;
}

/** Extract a privacy-safe tool token from a Hermes activity description. */
export function activityToolToken(description: string | null | undefined): string | undefined {
  if (typeof description !== 'string') return undefined;
  const m = /^([a-z][a-z0-9_]{1,40})/.exec(description.trim().toLowerCase());
  return m ? m[1] : undefined;
}

/** Map one gateway session row into an ingest envelope payload (or null). */
export function sessionToPayload(
  row: SessionRow,
  event: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  const payload: Record<string, unknown> = { hermes_event: event, session_id: row.id };
  // Map the gateway source to a human-readable agent name for the office.
  // Subagent forwarders set their own agent_name; this only covers the main gateway sessions.
  if (row.source) {
    const names: Record<string, string> = { telegram: 'Hermes Agent', tui: 'Terminal', cron: 'Cron' };
    payload.agent_name = row.source in names ? names[row.source] : row.source;
  }
  if (row.title) payload.session_title = row.title;
  if (row.model) payload.model = row.model;
  if (row.cwd) payload.cwd = row.cwd;
  if (row.source) payload.source = row.source.replace(/[^a-z_]/g, '') || undefined;
  if (row.end_reason) payload.reason = row.end_reason.replace(/[^a-z_]/g, '') || undefined;
  return { ...payload, ...extra };
}

class TicketMinter {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private pending: ((ticket: string | undefined) => void) | null = null;
  private queue: string[] = [];

  constructor(private cmd: string, private log: (m: string) => void) {}

  start(): void {
    if (this.proc) return;
    try {
      const parts = this.cmd.split(/\s+/).filter(Boolean);
      this.proc = spawn(parts[0], parts.slice(1), { stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (err) {
      this.log(`hermes bridge: cannot spawn tickets command: ${(err as Error).message}`);
      this.proc = null;
      return;
    }
    const rl = createInterface({ input: this.proc.stdout });
    rl.on('line', (line) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        return;
      }
      const ticket = (parsed as { ticket?: string })?.ticket;
      const cb = this.pending;
      this.pending = null;
      if (cb) cb(typeof ticket === 'string' && ticket ? ticket : undefined);
      else if (typeof ticket === 'string' && ticket) this.queue.push(ticket);
    });
    this.proc.on('exit', () => {
      this.proc = null;
      const cb = this.pending;
      this.pending = null;
      if (cb) cb(undefined);
    });
    this.proc.stderr?.on('data', () => {});
  }

  async mint(): Promise<string | undefined> {
    if (this.queue.length) return this.queue.shift();
    if (!this.proc) this.start();
    const proc = this.proc;
    if (!proc) return undefined;
    return new Promise<string | undefined>((resolve) => {
      const timer = setTimeout(() => {
        if (this.pending) {
          this.pending = null;
          resolve(undefined);
        }
      }, 10_000);
      this.pending = (ticket) => {
        clearTimeout(timer);
        resolve(ticket);
      };
      try {
        proc.stdin.write(`${JSON.stringify({ id: this.nextId++, purpose: 'native-http' })}\n`);
      } catch {
        clearTimeout(timer);
        resolve(undefined);
      }
    });
  }

  stop(): void {
    this.proc?.kill();
    this.proc = null;
  }
}

export interface HermesBridge {
  stop(): void;
}

export function startHermesBridge(opts: BridgeOptions): HermesBridge {
  const pollMs = Math.max(2000, opts.pollMs ?? DEFAULT_POLL_MS);
  const log = opts.log ?? (() => {});
  const seen = new Map<string, SeenSession>();
  let lastResyncAt = 0;
  let officeKnown: Set<string> | null = null;
  const minter = opts.staticToken ? null : new TicketMinter(opts.ticketsCmd ?? 'hermes gateway tickets --serve', log);
  let stopped = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  let polling = false;

  const post = async (payload: Record<string, unknown>): Promise<void> => {
    try {
      const res = await fetch(`${opts.officeUrl}/api/events/hermes`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-agent-office-token': opts.officeToken },
        body: JSON.stringify({ v: 1, source: 'hook', ts: Date.now(), payload }),
      });
      if (!res.ok) log(`hermes bridge: office rejected an event (${res.status})`);
    } catch (err) {
      log(`hermes bridge: cannot reach the office service: ${(err as Error).message}`);
    }
  };

  const poll = async () => {
    if (polling || stopped) return;
    polling = true;
    try {
      const token = opts.staticToken ?? (await minter?.mint());
      if (!token) {
        log('hermes bridge: no gateway ticket available (is the Hermes gateway running?)');
        return;
      }
      const res = await fetch(`${opts.gatewayUrl.replace(/\/$/, '')}/api/sessions?limit=${MAX_SESSIONS}&archived=exclude`, {
        headers: { [HERMES_TICKET_HEADER]: token },
      });
      if (!res.ok) {
        log(`hermes bridge: gateway answered ${res.status}`);
        return;
      }
      const data = (await res.json()) as { sessions?: unknown };
      if (!Array.isArray(data.sessions)) return;
      const now = Date.now();

      // Resync: which sessions does the office currently know about?
      if (now - lastResyncAt >= RESYNC_MS) {
        lastResyncAt = now;
        try {
          const stateRes = await fetch(`${opts.officeUrl.replace(/\/$/, '')}/api/state`);
          if (stateRes.ok) {
            const snap = (await stateRes.json()) as { agents?: unknown };
            const ids = Array.isArray(snap.agents)
              ? snap.agents.map((a) => (a as { sessionId?: unknown })?.sessionId).filter((id): id is string => typeof id === 'string')
              : [];
            officeKnown = new Set(ids);
          }
        } catch {
          // keep the previous knowledge; never re-announce blindly
        }
      }
      const live = new Set<string>();
      for (const raw of data.sessions) {
        if (stopped) return;
        const row = raw as SessionRow;
        if (typeof row?.id !== 'string' || !row.id) continue;
        const active = Boolean(row.is_active) && (row.ended_at ?? null) === null;
        const last = row.last_activity_at ?? null;
        // Only show sessions that are live or were active recently.
        if (!active && (!last || now - last * 1000 > ACTIVE_WINDOW_MS)) continue;
        live.add(row.id);
        const prev = seen.get(row.id);
        const token = activityToolToken(row.last_activity_description);
        // A session the office lost (restart) must be announced again, otherwise it stays invisible.
        const lostByOffice = officeKnown !== null && !officeKnown.has(row.id);
        if (!prev || lostByOffice) {
          await post(sessionToPayload(row, 'SessionStart'));
          if (token) await post(sessionToPayload(row, 'Activity', { tool_name: token }));
          seen.set(row.id, { toolToken: token ?? '', active });
          continue;
        }
        if (prev.active && !active) {
          if (prev.toolToken) await post(sessionToPayload(row, 'ActivityEnd', { tool_name: prev.toolToken }));
          await post(sessionToPayload(row, 'SessionEnd'));
          seen.delete(row.id);
          continue;
        }
        if (token && token !== prev.toolToken) {
          if (prev.toolToken) await post(sessionToPayload(row, 'ActivityEnd', { tool_name: prev.toolToken }));
          await post(sessionToPayload(row, 'Activity', { tool_name: token }));
          prev.toolToken = token;
        }
        prev.active = active;
      }
      for (const [id, prev] of seen) {
        if (!live.has(id)) {
          if (prev.toolToken) await post({ hermes_event: 'ActivityEnd', session_id: id, tool_name: prev.toolToken });
          await post({ hermes_event: 'SessionEnd', session_id: id });
          seen.delete(id);
        }
      }
    } catch (err) {
      log(`hermes bridge: poll failed: ${(err as Error).message}`);
    } finally {
      polling = false;
    }
  };

  log(`hermes bridge: watching ${opts.gatewayUrl}`);
  poll();
  timer = setInterval(poll, pollMs);
  return {
    stop() {
      stopped = true;
      if (timer) clearInterval(timer);
      minter?.stop();
    },
  };
}

/** Read the bridge configuration from the environment. Returns null when disabled. */
export function hermesBridgeConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): { gatewayUrl: string } & Partial<Omit<BridgeOptions, 'gatewayUrl'>> | null {
  const gatewayUrl = (env.HERMES_GATEWAY_URL ?? '').trim();
  if (!gatewayUrl) return null;
  const officeUrl = (env.HERMES_OFFICE_URL ?? '').trim();
  const officeToken = (env.HERMES_OFFICE_TOKEN ?? '').trim();
  if (officeUrl && !officeToken) return null; // a remote target was requested without its token
  return {
    gatewayUrl,
    officeUrl: officeUrl || undefined,
    officeToken: officeToken || undefined,
    staticToken: (env.HERMES_GATEWAY_TOKEN ?? '').trim() || undefined,
    ticketsCmd: (env.HERMES_GATEWAY_TICKETS_CMD ?? '').trim() || undefined,
    pollMs: Number(env.HERMES_BRIDGE_POLL_MS) || undefined,
  };
}
