// Unit tests for the pure helpers of the subagent forwarder
// (scripts/subagents-forwarder.mjs). Importing the module must NOT start the
// poller: the script only starts watching when it is the process entrypoint.
import { describe, expect, it } from 'vitest';
import {
  displayName,
  extractAgentName,
  isEndLine,
  parseTranscriptLine,
  toolFromLine,
} from '../scripts/subagents-forwarder.mjs';

describe('agent name extraction', () => {
  it('reads a quoted "You are X" label from a goal', () => {
    expect(extractAgentName("You are 'Berni'. Develop a fork of Agent Office 3D")).toBe('Berni');
    expect(extractAgentName('You are "Elisa". Do the thing')).toBe('Elisa');
  });

  it('reads an unquoted capitalized "You are X" label', () => {
    expect(extractAgentName('You are Berni. Build the watcher')).toBe('Berni');
  });

  it('ignores unquoted or malformed declarations', () => {
    expect(extractAgentName('You are a helpful assistant')).toBeUndefined();
    expect(extractAgentName('no declaration here')).toBeUndefined();
    expect(extractAgentName(undefined)).toBeUndefined();
    expect(extractAgentName(42)).toBeUndefined();
  });

  it('rejects names with unsafe characters and caps the length', () => {
    expect(extractAgentName("You are '<script>'")).toBeUndefined();
    expect(extractAgentName(`You are '${'x'.repeat(80)}'`)).toBeUndefined();
  });
});

describe('display name', () => {
  it('prefers the declared name from the goal, then the transcript head', () => {
    expect(displayName("You are 'Berni'. Task", '', 'a7464940')).toBe('Berni');
    expect(displayName('no name here', "context: You are 'Elisa'.", 'a7464940')).toBe('Elisa');
  });

  it('never falls back to the raw sa- session id', () => {
    const name = displayName('nothing', '', 'a7464940');
    expect(name).toBe('Subagent a7464940');
    expect(name.startsWith('sa-')).toBe(false);
    expect(displayName('', '', '')).toBe('Subagent');
  });
});

describe('transcript parsing', () => {
  it('parses a timestamped line into kind + rest', () => {
    expect(parseTranscriptLine('16:44:05 user     | kickoff: hello')).toEqual({ kind: 'user', rest: 'kickoff: hello' });
    expect(parseTranscriptLine('not a transcript line')).toBeNull();
  });

  it('reduces a tool line to its leading tool token', () => {
    expect(toolFromLine('16:44:08 tool     | -> terminal(git status --short + 3 comandos)')).toBe('terminal');
    expect(toolFromLine('16:44:11 tool     | -> read_file(/Users/daser/secret/project/file.ts)')).toBe('read_file');
    expect(toolFromLine('16:44:11 tool     | -> browser_exec(code)')).toBe('browser_exec');
  });

  it('never returns arguments, results or non-tool lines', () => {
    expect(toolFromLine('16:44:08 result   | terminal ok 0.1s: {"output": "secret"}')).toBeUndefined();
    expect(toolFromLine('16:44:05 user     | kickoff: You are \'Berni\'')).toBeUndefined();
    expect(toolFromLine('16:44:08 tool     | -> <script>(x)')).toBeUndefined();
  });

  it('detects the final end-of-child line', () => {
    expect(isEndLine('16:41:43 final    | end status=completed exit_reason=completed')).toBe(true);
    expect(isEndLine('16:41:43 final    | status=completed duration=869.43s summary: {}')).toBe(false);
    expect(isEndLine('16:41:43 tool     | -> terminal(x)')).toBe(false);
  });
});
