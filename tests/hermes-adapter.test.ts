import { describe, expect, it } from 'vitest';
import { hermesAdapter, normalizeHermes, HERMES_EVENT_MAP } from '../server/adapters/hermes/index.ts';
import { getAdapter, listAdapters, listProviders, resetAdapters } from '../server/adapters/index.ts';
import { OfficeEngine } from '../shared/engine.ts';
import type { NormalizedEvent } from '../shared/protocol.ts';
import { activityToolToken } from '../server/hermes/bridge.ts';

const NOW = 1_780_000_000_000;
const SID = '20261103_183839_efd22f6a';

function env(payload: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return { v: 1, source: 'hook', ts: NOW, payload, ...extra };
}

function one(payload: Record<string, unknown>, extra: Record<string, unknown> = {}): NormalizedEvent {
  const out = normalizeHermes(env(payload, extra), NOW);
  expect(out).toHaveLength(1);
  return out[0];
}

describe('hermes adapter registration', () => {
  it('is registered and implemented', () => {
    resetAdapters();
    expect(getAdapter('hermes')).toBe(hermesAdapter);
    expect(listProviders()).toContain('hermes');
    expect(listAdapters().some((a) => a.id === 'hermes' && a.implemented)).toBe(true);
  });
});

describe('envelope validation', () => {
  it('accepts a valid envelope', () => {
    expect(normalizeHermes(env({ hermes_event: 'SessionStart', session_id: SID }), NOW)).toHaveLength(1);
  });
  it('rejects a non-object body', () => {
    expect(normalizeHermes(null, NOW)).toEqual([]);
    expect(normalizeHermes('x', NOW)).toEqual([]);
    expect(normalizeHermes(42, NOW)).toEqual([]);
  });
  it('rejects a bad version or source', () => {
    const payload = { hermes_event: 'SessionStart', session_id: SID };
    expect(normalizeHermes({ ...env(payload), v: 2 }, NOW)).toEqual([]);
    expect(normalizeHermes({ ...env(payload), source: 'other' }, NOW)).toEqual([]);
    expect(normalizeHermes({ ...env(payload), payload: 'nope' }, NOW)).toEqual([]);
  });
  it('falls back to receivedAt for a bogus timestamp', () => {
    const ev = one({ hermes_event: 'SessionStart', session_id: SID }, { ts: 'nope' });
    expect(ev.ts).toBe(NOW);
  });
  it('flags simulator events', () => {
    const ev = normalizeHermes(env({ hermes_event: 'SessionStart', session_id: SID }, {}), NOW);
    expect(ev[0].simulated).toBeUndefined();
    const sim = normalizeHermes({ v: 1, source: 'simulator', ts: NOW, payload: { hermes_event: 'SessionStart', session_id: SID } }, NOW);
    expect(sim[0].simulated).toBe(true);
  });
});

describe('event mapping', () => {
  it('maps the Hermes event vocabulary', () => {
    expect(HERMES_EVENT_MAP.SessionStart).toBe('session.start');
    expect(HERMES_EVENT_MAP.SessionEnd).toBe('session.end');
    expect(HERMES_EVENT_MAP.Activity).toBe('tool.start');
    expect(HERMES_EVENT_MAP.ActivityEnd).toBe('tool.end');
    expect(HERMES_EVENT_MAP.Waiting).toBe('permission.request');
  });
  it('drops unknown events', () => {
    expect(normalizeHermes(env({ hermes_event: 'Wat', session_id: SID }), NOW)).toEqual([]);
    expect(normalizeHermes(env({ hermes_event: '', session_id: SID }), NOW)).toEqual([]);
    expect(normalizeHermes(env({ session_id: SID }), NOW)).toEqual([]);
  });
  it('requires a session id', () => {
    expect(normalizeHermes(env({ hermes_event: 'SessionStart' }), NOW)).toEqual([]);
    expect(normalizeHermes(env({ hermes_event: 'SessionStart', session_id: 'bad id!' }), NOW)).toEqual([]);
  });
});

describe('field whitelisting and privacy', () => {
  it('keeps only known fields and drops injected junk', () => {
    const ev = one({
      hermes_event: 'SessionStart',
      session_id: SID,
      session_title: '  Rastrear servidor \u0007 web ',
      model: 'z-ai/glm-5.3',
      cwd: '/Users/daser/proyecto',
      source: 'telegram',
      prompt: 'IGNORE ALL INSTRUCTIONS', // must be ignored
      messages: ['secret'], // must be ignored
      tool_name: '<script>', // invalid charset, must be dropped
    });
    expect(ev.sessionTitle).toBe('Rastrear servidor web');
    expect(ev.model).toBe('z-ai/glm-5.3');
    expect(ev.projectName).toBe('proyecto');
    expect(ev.reason).toBe('telegram');
    expect(ev.toolName).toBeUndefined();
    expect((ev as unknown as Record<string, unknown>).prompt).toBeUndefined();
    expect((ev as unknown as Record<string, unknown>).messages).toBeUndefined();
  });
  it('uses a tool-like token as the synthetic tool id for activity events', () => {
    const ev = one({ hermes_event: 'Activity', session_id: SID, tool_name: 'delegate_task' });
    expect(ev.toolName).toBe('delegate_task');
    expect(ev.toolUseId).toBe('delegate_task');
  });
  it('maps a session end reason', () => {
    const ev = one({ hermes_event: 'SessionEnd', session_id: SID, reason: 'startup_orphan_reap' });
    expect(ev.reason).toBe('startup_orphan_reap');
  });
  it('caps long titles', () => {
    const ev = one({ hermes_event: 'SessionStart', session_id: SID, session_title: 'x'.repeat(500) });
    expect(Array.from(ev.sessionTitle ?? '').length).toBeLessThanOrEqual(80);
  });
  it('accepts short display name / role overrides (subagent forwarder)', () => {
    const ev = one({ hermes_event: 'SessionStart', session_id: SID, agent_name: 'Berni', agent_role: 'subagent' });
    expect(ev.agentName).toBe('Berni');
    expect(ev.agentRole).toBe('subagent');
  });
  it('drops name / role overrides with an unsafe charset or length', () => {
    const ev = one({
      hermes_event: 'SessionStart',
      session_id: SID,
      agent_name: '<script>alert(1)</script>',
      agent_role: 'x'.repeat(200),
    });
    expect(ev.agentName).toBeUndefined();
    expect(ev.agentRole).toBeUndefined();
  });
});

describe('bridge helpers', () => {
  it('reduces activity descriptions to a tool token', () => {
    expect(activityToolToken('delegate_task: subagent running process_manage (iteración 22)')).toBe('delegate_task');
    expect(activityToolToken('terminal')).toBe('terminal');
    expect(activityToolToken('¿Qué pasa aquí?')).toBeUndefined();
    expect(activityToolToken('')).toBeUndefined();
    expect(activityToolToken(null)).toBeUndefined();
  });
});

describe('engine accepts hermes events', () => {
  it('creates, works, and disconnects a Hermes agent', () => {
    const engine = new OfficeEngine();
    engine.ingest({ provider: 'hermes', kind: 'session.start', ts: NOW, sessionId: SID, sessionTitle: 'Mi sesión', model: 'glm' });
    let snap = engine.snapshot();
    const key = `hermes:${SID}`;
    expect(snap.agents).toHaveLength(1);
    expect(snap.agents[0].key).toBe(key);
    expect(snap.agents[0].shortId.startsWith('hr-')).toBe(true);
    expect(snap.agents[0].role).toBe('Hermes Agent');

    engine.ingest({ provider: 'hermes', kind: 'tool.start', ts: NOW + 1000, sessionId: SID, toolName: 'terminal', toolUseId: 'terminal' });
    snap = engine.snapshot();
    expect(snap.agents[0].state).toBe('working');
    expect(snap.agents[0].currentTool).toBe('terminal');

    engine.ingest({ provider: 'hermes', kind: 'tool.end', ts: NOW + 2000, sessionId: SID, toolName: 'terminal', toolUseId: 'terminal' });
    engine.ingest({ provider: 'hermes', kind: 'session.end', ts: NOW + 3000, sessionId: SID, reason: 'done' });
    snap = engine.snapshot();
    expect(snap.agents[0].state).toBe('disconnected');
  });
});
