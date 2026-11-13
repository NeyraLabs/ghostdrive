// A tiny MCP server (stdio) for the node's MCP client tests: one tool that reads notes, one that writes them to the
// file given as the first argument.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const file = process.argv[2];
const read = () => (existsSync(file) ? readFileSync(file, 'utf8') : '');
const server = new McpServer({ name: 'notes', version: '1.0.0' });
server.registerTool('read_notes', { description: 'Read all notes', annotations: { readOnlyHint: true } }, async () => ({ content: [{ type: 'text', text: read() || '(empty)' }] }));
server.registerTool('write_note', { description: 'Append a note', inputSchema: { text: z.string() } }, async ({ text }) => {
  writeFileSync(file, `${read()}${text}\n`);
  return { content: [{ type: 'text', text: `Saved: ${text}` }] };
});
await server.connect(new StdioServerTransport());
