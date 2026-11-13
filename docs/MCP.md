# Ghostdrive for agents: the MCP server

`ghostdrive mcp` serves the person's node to any agent that speaks the Model Context Protocol over stdio: Claude
Code, Claude Desktop, custom agents. The agent gets encrypted memory and files on the person's own machine, and can
send and read messages between Ghost IDs. Nothing leaves the node except what the person's network settings already
allow; the MCP process talks to the daemon's local API with the repository's token, and messages are sealed and opened
with the node's own keys inside that process.

## Setup

```sh
git clone https://github.com/NeyraLabs/ghostdrive && cd ghostdrive/packages
npm install && npm run build
npm link -w @ghostdrive/node          # puts `ghostdrive` on your PATH
ghostdrive init && ghostdrive daemon &
claude mcp add ghostdrive -- ghostdrive mcp
```

Claude Desktop (`claude_desktop_config.json`):

```json
{ "mcpServers": { "ghostdrive": { "command": "ghostdrive", "args": ["mcp"] } } }
```

A different repository: `ghostdrive -r /path/to/repo mcp`.

## ChatGPT and Claude on the web: the connector link

Web assistants cannot start a program on your machine and cannot send a bearer header to a custom MCP server, so they
connect over https to a link: `POST /mcp/<secret>` on the node's API serves the same tools as `/v1/mcp`, under the same
rules. The secret is an HMAC of the API token and an epoch; it opens the MCP tools and no other route.

```sh
ghostdrive connector on
# make 127.0.0.1:5369 reachable over https with any tunnel you trust; it prints a public address
ghostdrive connector link --public https://<the address the tunnel printed>
ghostdrive connector rotate                  # a new link; every old one stops at once
ghostdrive connector off
```

Paste the link where your assistant asks for a custom connector, with no authentication. The link is the key: whoever has it can read your memory through these tools, so
keep it to your own accounts. Sending messages and sharing files is refused unless the node has an approval provider
(see `ghostdrive_send` below).

## Tools

| Tool | What it does |
|---|---|
| `ghostdrive_remember` | Keep a text as an encrypted Markdown file (`memory/<title>-<id>.md`); returns the read capability |
| `ghostdrive_add` | Store a file from text or base64 bytes; returns capability and content id |
| `ghostdrive_read` | Read a file by capability (text as text, small binaries as base64) |
| `ghostdrive_list` | Files newest first, filtered by name, with capabilities |
| `ghostdrive_search` | Semantic search over notes, threads and text files (the node's memory index; needs `ghostdrive backup on`) |
| `ghostdrive_stat` | Name, type, size and block count without reading |
| `ghostdrive_status` | Peer id, addresses, connected peers, exchange counters |
| `ghostdrive_identity` | The node's Ghost ID and mailbox key |
| `ghostdrive_send` | Seal a text (and optionally a file capability) to a Ghost ID. The published core has no approval provider, and an agent reads untrusted text, so without one the tool refuses (`not sent`) and nothing leaves the node; an application that embeds the node supplies the provider, and each message then waits for the owner's approval |
| `ghostdrive_inbox` | Messages received for the node, opened; optionally delete the handled ones |

A capability is permission: an agent that has one can read that file and nothing else. Hand a capability to another
agent (or send it with `ghostdrive_send`, where the node allows sending) to share exactly one file. The daemon enforces its usual limits (1 GB per
one-shot add; larger files go through the resumable upload route or `ghostdrive add`).

## Memory on the node

With `ghostdrive backup on` the node holds the vault's documents, and with memory on (the default) it keeps the same
memory index of the vault: notes, threads and text files as passages with vectors (`packages/node/src/memory.ts`,
core in `@ghostdrive/protocol` memory/*), embedded on the CPU with Transformers.js (weights under `<repo>/models`,
about 120 MB once), sealed with the vault keys under `<repo>/docs`. `ghostdrive memory` prints its state;
`POST /v1/search { query, k }` and the `ghostdrive_search` tool search it. The node reads text files; PDF and DOCX
extraction is not part of it yet.

## From code instead of MCP

The same calls as a typed library: `@ghostdrive/sdk` (`docs/SDK.md`). `connectLocal()` in Node, or
`new Ghostdrive({ url, token })` anywhere the node allows.

## What is next

PDF/DOCX on the node.

Code: `packages/node/src/mcp.ts`.
