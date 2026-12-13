/**
 * Hermes adapter: IngestEnvelope (POSTed by server/hermes/bridge.ts, or by any
 * external forwarder that can reach this service) -> NormalizedEvent[].
 *
 * The bridge already whitelists fields, but this module re-validates everything
 * (defense in depth): only the whitelisted, validated fields below can reach the
 * engine. Prompts, messages, transcript contents and raw error texts are never
 * read. `last_activity_description` is reduced to a tool-like token
 * (e.g. "delegate_task") before it is forwarded, so free-form descriptions with
 * user data are dropped.
 */
import { basename } from '../../../shared/engine.ts';
import type { NormalizedEvent, NormalizedEventKind } from '../../../shared/protocol.ts';

/** Accepted clock skew between the hook timestamp and the time of receipt. */
export const MAX_CLOCK_SKEW_MS = 24 * 60 * 60 * 1000;

/**
 * Hermes event kinds, produced by the bridge from the gateway's session list
 * (GET /api/sessions) or sent by an external forwarder.
 */
export const HERMES_EVENT_MAP: Readonly<Record<string, NormalizedEventKind>> = Object.freeze({
  SessionStart: 'session.start',
  SessionEnd: 'session.end',
  Activity: 'tool.start',
  ActivityEnd: 'tool.end',
  Waiting: 'permission.request',
  Done: 'turn.stop',
});

const RE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const RE_TOOL = /^[A-Za-z0-9_.:-]{1,128}$/;
const RE_CATEGORY = /^[a-z_]{1,40}$/;
/** Short display label (agent name / role): letters, digits, spaces and a few safe punctuation marks. */
const RE_NAME = /^[A-Za-z0-9 À-ÿ._-]{1,40}$/;
const RE_NOTIFICATION = /^[a-z_]{1,64}$/;
// eslint-disable-next-line no-control-regex
const RE_UNSAFE_CHARS = /[\u0000-\u001f\u007f-\u009f\u202A-\u202E\u2066-\u2069]/g;

type Obj = Record<string, unknown>;

function isPlainObject(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Strip control/bidi characters, collapse whitespace, truncate to `max` code points. */
export function cleanString(v: unknown, max: number): string | undefined {
  if (typeof v !== 'string') return undefined;
  const s = v.slice(0, max * 4).replace(RE_UNSAFE_CHARS, ' ').replace(/\s+/g, ' ').trim();
  if (!s) return undefined;
  const chars = Array.from(s);
  return chars.length > max ? chars.slice(0, max - 1).join('') + '…' : s;
}

function matching(v: unknown, re: RegExp): string | undefined {
  return typeof v === 'string' && re.test(v) ? v : undefined;
}

/** Validates the envelope and returns the timestamp to use, or null when invalid. */
function validateEnvelope(body: unknown, receivedAt: number): { ts: number; payload: Obj; simulated: boolean } | null {
  if (!isPlainObject(body)) return null;
  if (body.v !== 1) return null;
  if (body.source !== 'hook' && body.source !== 'simulator') return null;
  if (!isPlainObject(body.payload)) return null;
  const now = Number.isFinite(receivedAt) ? receivedAt : Date.now();
  const raw = body.ts;
  const ts = typeof raw === 'number' && Number.isFinite(raw) && Math.abs(raw - now) <= MAX_CLOCK_SKEW_MS ? raw : now;
  return { ts, payload: body.payload, simulated: body.source === 'simulator' };
}

/**
 * Convert one envelope into zero or one NormalizedEvent.
 * Never throws; returns [] for anything it cannot understand.
 */
export function normalizeHermes(body: unknown, receivedAt: number): NormalizedEvent[] {
  try {
    const env = validateEnvelope(body, receivedAt);
    if (!env) return [];
    const p = env.payload;

    const eventName = typeof p.hermes_event === 'string' ? p.hermes_event : '';
    const kind = Object.prototype.hasOwnProperty.call(HERMES_EVENT_MAP, eventName) ? HERMES_EVENT_MAP[eventName] : undefined;
    if (!kind) return [];

    const sessionId = matching(p.session_id, RE_ID);
    if (!sessionId) return [];

    const ev: NormalizedEvent = { provider: 'hermes', kind, ts: env.ts, sessionId };

    if (kind === 'session.start') {
      const source = matching(p.source, RE_CATEGORY);
      if (source) ev.reason = source;
    } else if (kind === 'session.end') {
      const reason = matching(p.reason, RE_CATEGORY);
      if (reason) ev.reason = reason;
    } else {
      const reason = matching(p.reason, RE_CATEGORY);
      if (reason) ev.reason = reason;
    }

    const cwd = cleanString(p.cwd, 1024);
    if (cwd) {
      ev.projectPath = cwd;
      const name = cleanString(basename(cwd), 80);
      if (name) ev.projectName = name;
    }

    const toolName = matching(p.tool_name, RE_TOOL);
    if (toolName) ev.toolName = toolName;

    const model = cleanString(p.model, 100);
    if (model) ev.model = model;
    const title = cleanString(p.session_title, 80);
    if (title) ev.sessionTitle = title;
    const sessionSource = matching(p.source, RE_CATEGORY);
    if (sessionSource) ev.source = sessionSource;

    // Display name / role overrides (used by the subagent forwarder, which
    // announces delegate_task children as their own characters). Only short,
    // charset-restricted labels are accepted — never free-form text.
    const agentName = matching(p.agent_name, RE_NAME);
    if (agentName) ev.agentName = agentName;
    const agentRole = matching(p.agent_role, RE_NAME);
    if (agentRole) ev.agentRole = agentRole;

    if (kind === 'tool.start' || kind === 'tool.end') {
      // A synthetic tool-use id equal to the tool token: lets the bridge end
      // the previous activity by name before starting the next one.
      const token = matching(p.tool_name, RE_TOOL);
      if (token) ev.toolUseId = token;
    }

    if (kind === 'permission.request') {
      const nt = matching(p.notification_type, RE_NOTIFICATION);
      if (nt) ev.notificationType = nt;
    }

    if (env.simulated) ev.simulated = true;
    return [ev];
  } catch {
    return [];
  }
}
