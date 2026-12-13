#!/usr/bin/env node
/**
 * Hermes SUBAGENT forwarder: runs next to the Hermes gateway (e.g. on your Mac)
 * and streams sanitized *delegation* (delegate_task subagent) events to a remote
 * Agent Office 3D deployment, so subagents appear as characters too.
 *
 *   node --experimental-transform-types scripts/subagents-forwarder.mjs https://office.nexxoia.com <ingest-token>
 *
 * Why this exists: the gateway bridge (server/hermes/bridge.ts) only sees gateway
 * sessions. Subagents spawned with delegate_task are NOT gateway sessions, so they
 * never show up. This forwarder watches the delegation live transcripts instead:
 *
 *   ~/.hermes/cache/delegation/live/<delegation>/manifest.json + task-N.log
 *
 * and announces one office session per running task:
 *   SessionStart → Activity(tool) … ActivityEnd(tool) → SessionEnd
 *
 * Privacy: exactly the same rules as the gateway bridge. Only whitelisted fields
 * leave the machine (session id, agent name/role, model, source, tool token,
 * end reason). Transcript text, goals, prompts and tool arguments are never
 * forwarded: the current tool is reduced to its leading tool token
 * (e.g. "terminal"), the name is reduced to a short `You are 'X'` label.
 *
 * Optional env:
 *   HERMES_DELEGATION_DIR  (default ~/.hermes/cache/delegation/live)
 *   HERMES_SUBAGENTS_POLL_MS   poll interval, default 2500 (min 1000)
 *   HERMES_SUBAGENTS_IDLE_END_MS  end a session whose log stopped growing while
 *                              the manifest still says "running" (default 900000 = 15 min)
 *   HERMES_SUBAGENTS_HEARTBEAT_MS re-announce the current tool so a long silent
 *                              stretch does not turn "working" into "unknown"
 *                              (default 180000 = 3 min)
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const [officeArg, tokenArg] = process.argv.slice(2);
const OFFICE = (officeArg ?? process.env.HERMES_OFFICE_URL ?? '').replace(/\/$/, '');
const TOKEN = tokenArg ?? process.env.HERMES_OFFICE_TOKEN ?? '';
const IS_MAIN = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (IS_MAIN && (!OFFICE || !TOKEN)) {
  console.error('Usage: node scripts/subagents-forwarder.mjs <https://office.example> <ingest-token>');
  process.exit(2);
}

const LIVE_DIR =
  process.env.HERMES_DELEGATION_DIR || path.join(os.homedir(), '.hermes', 'cache', 'delegation', 'live');
const POLL_MS = Math.max(1000, Number(process.env.HERMES_SUBAGENTS_POLL_MS) || 2500);
const IDLE_END_MS = Math.max(60_000, Number(process.env.HERMES_SUBAGENTS_IDLE_END_MS) || 15 * 60_000);
const HEARTBEAT_MS = Math.max(30_000, Number(process.env.HERMES_SUBAGENTS_HEARTBEAT_MS) || 3 * 60_000);
const RESYNC_MS = 15_000;
const MAX_READ_BYTES = 256 * 1024;
const HEAD_BYTES = 64 * 1024;

const TOKEN_HEADER = 'x-agent-office-token';
const log = (m) => console.log(`[subagents-forwarder] ${m}`);

/* ------------------------------ sanitizing ------------------------------- */

const RE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const RE_TOOL = /^[A-Za-z0-9_.:-]{1,128}$/;
const RE_CATEGORY = /^[a-z_]{1,40}$/;
// eslint-disable-next-line no-control-regex
const RE_UNSAFE = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;

/** Strip control/bidi chars, collapse whitespace, cap the length. */
function cleanString(v, max) {
  if (typeof v !== 'string') return undefined;
  const s = v.slice(0, max * 4).replace(RE_UNSAFE, ' ').replace(/\s+/g, ' ').trim();
  if (!s) return undefined;
  const chars = Array.from(s);
  return chars.length > max ? chars.slice(0, max - 1).join('') + '…' : s;
}

/** Only tool-like tokens may be forwarded (never arguments). */
function toolToken(raw) {
  if (typeof raw !== 'string') return undefined;
  const m = /^([A-Za-z][A-Za-z0-9_.:-]{0,60})/.exec(raw.trim());
  if (!m) return undefined;
  return RE_TOOL.test(m[1]) ? m[1] : undefined;
}

function category(raw) {
  if (typeof raw !== 'string') return undefined;
  const s = raw.trim().toLowerCase().replace(/[^a-z_]/g, '');
  return RE_CATEGORY.test(s) ? s : undefined;
}

/** Agent display name declared in a goal / kickoff context ("You are 'Berni'"). */
export function extractAgentName(text) {
  if (typeof text !== 'string') return undefined;
  const m = /You are\s+['"\u2018\u2019]([^'"\u2018\u2019\n]{1,40})['"\u2018\u2019]/.exec(text);
  if (!m) return undefined;
  const name = cleanString(m[1], 40);
  if (!name) return undefined;
  // Names are labels, not free text: keep them short and simple.
  return /^[A-Za-z0-9 À-ÿ._-]{1,40}$/.test(name) ? name : undefined;
}

/** Parse one transcript line: "16:44:08 tool     | -> terminal(git status)". */
export function parseTranscriptLine(line) {
  const m = /^\d{2}:\d{2}:\d{2}\s+([a-z]+)\s*\|\s?(.*)$/.exec(line);
  if (!m) return null;
  return { kind: m[1], rest: m[2] ?? '' };
}

/** Tool token of a "tool | -> name(args)" line. */
export function toolFromLine(line) {
  const parsed = parseTranscriptLine(line);
  if (!parsed || parsed.kind !== 'tool') return undefined;
  const m = /^->\s*([^\s(]+)/.exec(parsed.rest.trim());
  return m ? toolToken(m[1]) : undefined;
}

/** True when the transcript recorded the end of the child process. */
export function isEndLine(line) {
  const parsed = parseTranscriptLine(line);
  if (!parsed || parsed.kind !== 'final') return false;
  return /^end\s+status=/.test(parsed.rest.trim());
}

/* -------------------------------- state ---------------------------------- */

/** @type {Map<string, {sessionId: string, name: string, model?: string, tool?: string, offset: number, size: number, lastGrowthAt: number, lastPostAt: number, announced: boolean, ended: boolean}>} */
const sessions = new Map();
let officeKnown = null;
let lastResyncAt = 0;
let polling = false;
let stopped = false;
/** Monotonic poll counter: a session announced during poll N must not be
 *  re-announced by the resync snapshot taken at the start of that same poll. */
let pollSeq = 0;

/** Hard timeout so one hanging request can never freeze the poll loop. */
const FETCH_TIMEOUT_MS = 8000;

async function post(payload) {
  try {
    const res = await fetch(`${OFFICE}/api/events/hermes`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [TOKEN_HEADER]: TOKEN,
        authorization: `Bearer ${TOKEN}`,
      },
      body: JSON.stringify({ v: 1, source: 'hook', ts: Date.now(), payload }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) log(`office rejected an event (${res.status})`);
    return res.ok;
  } catch (err) {
    log(`cannot reach the office service: ${err.message}`);
    return false;
  }
}

function basePayload(session, event, extra = {}) {
  const payload = { hermes_event: event, session_id: session.sessionId };
  if (session.name) {
    payload.agent_name = session.name;
    payload.session_title = session.name;
  }
  payload.agent_role = 'subagent';
  payload.source = 'subagent';
  if (session.model) payload.model = session.model;
  return { ...payload, ...extra };
}

async function announce(session) {
  await post(basePayload(session, 'SessionStart'));
  if (session.tool) await post(basePayload(session, 'Activity', { tool_name: session.tool }));
  session.announced = true;
  session.announcedPoll = pollSeq;
  session.lastPostAt = Date.now();
}

async function setTool(session, tool) {
  if (tool === session.tool) return;
  if (session.tool) await post(basePayload(session, 'ActivityEnd', { tool_name: session.tool }));
  session.tool = tool;
  if (tool) await post(basePayload(session, 'Activity', { tool_name: tool }));
  session.lastPostAt = Date.now();
  log(`session ${session.sessionId} tool → ${tool}`);
}

async function endSession(session, reason) {
  if (session.ended) return;
  session.ended = true;
  if (session.tool) await post(basePayload(session, 'ActivityEnd', { tool_name: session.tool }));
  await post(basePayload(session, 'SessionEnd', reason ? { reason } : {}));
  session.tool = undefined;
  log(`session ${session.sessionId} (${session.name}) ended${reason ? `: ${reason}` : ''}`);
}

/* ------------------------------- scanning -------------------------------- */

async function readManifest(dir) {
  try {
    const raw = await fsp.readFile(path.join(dir, 'manifest.json'), 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

async function readHead(file) {
  try {
    const fh = await fsp.open(file, 'r');
    try {
      const buf = Buffer.alloc(HEAD_BYTES);
      const { bytesRead } = await fh.read(buf, 0, HEAD_BYTES, 0);
      return buf.subarray(0, bytesRead).toString('utf8');
    } finally {
      await fh.close();
    }
  } catch {
    return '';
  }
}

/** Read new bytes of a transcript, returning the complete lines they contain. */
async function readNewLines(session, file, size) {
  if (size < session.offset) session.offset = 0; // truncated / rotated
  if (size === session.offset) return [];
  let from = session.offset;
  if (size - from > MAX_READ_BYTES) from = size - MAX_READ_BYTES; // never read a huge backlog at once
  let text;
  try {
    const fh = await fsp.open(file, 'r');
    try {
      const len = size - from;
      const buf = Buffer.alloc(len);
      const { bytesRead } = await fh.read(buf, 0, len, from);
      text = buf.subarray(0, bytesRead).toString('utf8');
      session.offset = from + bytesRead;
    } finally {
      await fh.close();
    }
  } catch {
    return [];
  }
  const lines = text.split('\n');
  // The last chunk may be a partial line: keep it for the next poll by rewinding.
  if (!text.endsWith('\n')) {
    const partial = lines.pop() ?? '';
    session.offset -= Buffer.byteLength(partial, 'utf8');
  }
  return lines;
}

function resolveName(goal, head, sessionId) {
  return (
    extractAgentName(goal) ||
    extractAgentName(head) ||
    cleanString(sessionId, 40) ||
    sessionId
  );
}

async function scanDir(dir, name, now, live) {
  const manifest = await readManifest(dir);
  const tasks = Array.isArray(manifest?.tasks) ? manifest.tasks : [];
  const files = new Set();
  try {
    for (const f of fs.readdirSync(dir)) if (/^task-\d+\.log$/.test(f)) files.add(f);
  } catch {
    return;
  }
  for (const task of tasks) {
    if (typeof task?.log === 'string') files.add(path.basename(task.log));
  }
  if (files.size === 0) return;

  const model = cleanString(manifest?.model ?? tasks[0]?.model, 100);
  const goal = typeof tasks[0]?.goal === 'string' ? tasks[0].goal : '';

  let index = 0;
  for (const file of [...files].sort()) {
    const full = path.join(dir, file);
    const taskIndex = Number(/^task-(\d+)\.log$/.exec(file)?.[1] ?? index);
    index += 1;
    let stat;
    try {
      stat = await fsp.stat(full);
    } catch {
      continue;
    }
    const short = name.replace(/^deleg_/, '');
    const sessionId = taskIndex > 0 ? `sa-${short}-${taskIndex}` : `sa-${short}`;
    if (!RE_ID.test(sessionId)) continue;

    let session = sessions.get(sessionId);
    if (!session) {
      const head = await readHead(full);
      session = {
        sessionId,
        name: resolveName(goal, head, sessionId),
        model,
        tool: undefined,
        offset: 0,
        size: 0,
        lastGrowthAt: now,
        lastPostAt: 0,
        announced: false,
        announcedPoll: -1,
        ended: false,
      };
      sessions.set(sessionId, session);
    }

    const task = tasks.find((t) => t?.index === taskIndex) ?? tasks[taskIndex];
    const status = typeof task?.status === 'string' ? task.status : undefined;
    const manifestDone =
      status !== undefined && status !== 'running' ? status : manifest?.completed ? 'completed' : undefined;

    const grew = stat.size !== session.size;
    if (grew) session.lastGrowthAt = now;
    session.size = stat.size;

    const lines = await readNewLines(session, full, stat.size);
    let sawEnd = false;
    let tool;
    for (const line of lines) {
      if (isEndLine(line)) sawEnd = true;
      const t = toolFromLine(line);
      if (t) tool = t;
    }

    // A delegation whose manifest is still "running" but whose log went silent
    // for a long time is treated as finished (crashed / killed child).
    const idleTooLong = now - session.lastGrowthAt >= IDLE_END_MS;

    if (manifestDone || sawEnd || idleTooLong) {
      if (session.announced) await endSession(session, category(task?.exit_reason ?? manifestDone) ?? 'completed');
      continue;
    }

    live.add(sessionId);
    if (!session.announced) {
      session.tool = tool;
      await announce(session);
      log(`session ${sessionId} announced as "${session.name}"${tool ? ` (tool: ${tool})` : ''}`);
      continue;
    }
    if (tool) await setTool(session, tool);

    // Keep a long silent stretch from decaying into "unknown".
    if (now - session.lastPostAt >= HEARTBEAT_MS) {
      await post(basePayload(session, 'Activity', { tool_name: session.tool ?? 'thinking' }));
      session.lastPostAt = now;
    }
  }
}

async function poll() {
  if (polling || stopped) return;
  polling = true;
  pollSeq += 1;
  try {
    const now = Date.now();
    let dirs = [];
    try {
      dirs = (await fsp.readdir(LIVE_DIR, { withFileTypes: true }))
        .filter((d) => d.isDirectory() && d.name.startsWith('deleg_'))
        .map((d) => d.name);
    } catch {
      return; // no delegation dir yet: stay silent
    }

    // Resync: which sessions does the office currently know about?
    let resynced = false;
    if (now - lastResyncAt >= RESYNC_MS) {
      lastResyncAt = now;
      resynced = true;
      try {
        const res = await fetch(`${OFFICE}/api/state`, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
        if (res.ok) {
          const snap = await res.json();
          officeKnown = Array.isArray(snap?.agents)
            ? new Set(snap.agents.map((a) => a?.sessionId).filter((id) => typeof id === 'string'))
            : null;
        }
      } catch {
        // keep the previous knowledge; never re-announce blindly
      }
    }

    const live = new Set();
    for (const name of dirs) {
      if (stopped) return;
      await scanDir(path.join(LIVE_DIR, name), name, now, live);
    }

    for (const [id, session] of sessions) {
      if (live.has(id)) {
        // The office lost it (restart): announce again instead of staying invisible.
        // Only right after a fresh /api/state read, otherwise the snapshot taken
        // before this session was announced would re-announce it on every poll.
        if (
          resynced &&
          session.announced &&
          session.announcedPoll < pollSeq &&
          officeKnown !== null &&
          !officeKnown.has(id)
        ) {
          await announce(session);
          log(`session ${id} re-announced (office had lost it)`);
        }
        continue;
      }
      if (session.announced && !session.ended) {
        await endSession(session, 'completed');
      }
      sessions.delete(id);
    }
  } catch (err) {
    log(`poll failed: ${err.message}`);
  } finally {
    polling = false;
  }
}

if (IS_MAIN) {
  log(`watching ${LIVE_DIR} → ${OFFICE} (poll ${POLL_MS}ms)`);
  poll();
  const timer = setInterval(poll, POLL_MS);

  const shutdown = () => {
    stopped = true;
    clearInterval(timer);
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
