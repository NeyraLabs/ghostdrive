import { describe, expect, it } from 'vitest';
import { Command } from 'commander';
import {
  applyCliPoints, cliPoint, registerCli, registerDaemonHook, registerKeyPolicy, registerMemorySources, registerMcpProvider, runDaemonHooks, runDaemonStops,
  keyPolicyFor, memoryExtraSourcesOf, memoryGroupsOf, mcpOptionsFor, type CliContext,
} from '../extensions.js';
import type { GhostNode } from '../host.js';
import type { Repo } from '../repo.js';

const ctx: CliContext = { repoPath: () => '/r', api: async () => new Response('{}'), print: () => undefined };
const node = {} as GhostNode;

describe('extensions: commands', () => {
  it('puts product commands where cli.ts marked them, whatever order they arrive in, and registers once per name', () => {
    const program = new Command();
    program.command('a');
    cliPoint('after-behind-cloudflared', program, ctx);
    program.command('b');
    const ai = program.command('ai');
    ai.command('set');
    cliPoint('ai-after-set', ai, ctx);
    cliPoint('after-ai', program, ctx);
    program.command('c');
    cliPoint('after-mesh', program, ctx);
    program.command('d');
    ai.command('status');
    registerCli({ name: 't-late', at: 'after-mesh', register: (p) => { p.command('late'); } });
    registerCli({ name: 't-gossip', at: 'after-behind-cloudflared', register: (p) => { p.command('gossip'); } });
    registerCli({ name: 't-ai', at: 'ai-after-set', register: (p) => { p.command('weights'); p.command('gateway'); } });
    registerCli({ name: 't-after-ai', at: 'after-ai', register: (p, c) => { p.command('contribute').action(() => c.print('x')); } });
    registerCli({ name: 't-gossip', at: 'after-behind-cloudflared', register: (p) => { p.command('gossip-again'); } });
    applyCliPoints();
    expect(program.commands.map((c) => c.name())).toEqual(['a', 'gossip', 'b', 'ai', 'contribute', 'c', 'late', 'd']);
    expect(ai.commands.map((c) => c.name())).toEqual(['set', 'weights', 'gateway', 'status']);
  });
});

describe('extensions: daemon steps', () => {
  it('runs the hooks of a point in registration order and returns what they stop', async () => {
    const seen: string[] = [];
    registerDaemonHook({ name: 't1', at: 'services', run: async () => { seen.push('t1'); return () => { seen.push('stop1'); }; } });
    registerDaemonHook({ name: 't2', at: 'services', run: async () => { seen.push('t2'); } });
    registerDaemonHook({ name: 't1', at: 'services', run: async () => { seen.push('again'); } });
    registerDaemonHook({ name: 't3', at: 'late-services', run: async () => { seen.push('t3'); } });
    const stops = await runDaemonHooks('services', { repo: {} as Repo, node, print: () => undefined });
    expect(seen).toEqual(['t1', 't2']);
    expect(stops).toHaveLength(1);
    await stops[0]!();
    expect(seen).toEqual(['t1', 't2', 'stop1']);
  });
});

describe('extensions: providers', () => {
  it('combines memory sources, MCP options and key policies, each by name', async () => {
    registerMemorySources({ name: 'm', groups: () => [{ group: { id: 'g' } } as never], extra: async () => [{ ref: 'x' } as never] });
    registerMemorySources({ name: 'm', groups: () => [] });
    expect(memoryGroupsOf(node)).toHaveLength(1);
    expect(await memoryExtraSourcesOf(node)).toHaveLength(1);
    registerMcpProvider({ name: 'p', options: (_n, { remote }) => (remote ? { sendWithoutApproval: true } : {}) });
    expect(mcpOptionsFor(node, { remote: true })).toEqual({ sendWithoutApproval: true });
    expect(mcpOptionsFor(node, { remote: false })).toEqual({});
    expect(keyPolicyFor('doc:1')).toBeUndefined();
    registerKeyPolicy({ name: 'k', parse: (k) => k.startsWith('doc:'), maxBlobChars: 7, check: async () => ({ ok: false }) });
    expect(keyPolicyFor('doc:1')?.maxBlobChars).toBe(7);
    expect(keyPolicyFor('plain')).toBeUndefined();
  });
});

describe('extensions: daemon shutdown stops', () => {
  it('runs every stop even when one throws or rejects, and reports the failures instead of rejecting', async () => {
    const seen: string[] = [];
    const printed: unknown[] = [];
    await runDaemonStops([
      () => { seen.push('first'); },
      () => { seen.push('throws'); throw new Error('hook stop failed'); },
      async () => { seen.push('rejects'); throw new Error('async stop failed'); },
      () => { seen.push('last'); },
    ], (v) => printed.push(v));
    expect(seen).toEqual(['first', 'throws', 'rejects', 'last']);
    expect(printed).toEqual(['shutdown: hook stop failed', 'shutdown: async stop failed']);
  });
});
