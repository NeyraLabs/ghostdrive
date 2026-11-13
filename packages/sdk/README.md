# @ghostdrive/sdk

A person's Ghostdrive node as memory for your agent. Encrypted on their machine, read back by capability,
recalled by meaning.

```ts
import { connectLocal } from '@ghostdrive/sdk/node';

const gd = await connectLocal();                                   // ~/.ghostdrive on this machine
const kept = await gd.remember('Lease', 'The lease runs until 30 June 2027.', { tags: ['home'] });
const { hits, source } = await gd.recall('when does the lease end?');
console.log(hits[0]?.text, source);                                // 'semantic' with memory on, else 'keyword'
```

Anywhere else (a browser the node allows, a container), pass the address and token:

```ts
import { Ghostdrive } from '@ghostdrive/sdk';
const gd = new Ghostdrive({ url: 'http://127.0.0.1:5369', token });   // token: `ghostdrive api token`
```

| Call | Returns |
|---|---|
| `remember(title, text, { tags })` | `{ cap, cid, name, size }`; a Markdown file under `memory/` |
| `recall(query, { k, minScore })` | `{ source, hits: [{ score, title, text, ref, kind }] }` |
| `files.add(name, text \| bytes, { mime })` · `files.read(cap)` · `files.readText(cap)` · `files.stat(cap)` · `files.list({ query, limit })` | the vault's files |
| `status()` · `identity()` | peer id, peers, Ghost ID, mailbox key |
| `messages.send(ghostId, text, { boxKey, cap })` · `messages.inbox()` · `messages.remove(ids)` | sealed messages between Ghost IDs (needs the vault keys: `connectLocal`, or `keys` in the options) |

A capability is permission: whoever holds one can read that file and nothing else. Share a memory with another
agent by handing over its `cap`, or send it with a message.

`recall` is semantic when the node is a backup device with memory on (`ghostdrive backup on`; the node then
indexes notes, threads and text files). On a fresh node it matches words in the memory files `remember` wrote, so
it works from the first minute. The result says which (`source`).

Errors are `GhostdriveError` with the node's own message and the HTTP status; an unreachable node says so and
names the command that starts it.

The same surface is served to MCP agents by `ghostdrive mcp` (`docs/MCP.md`). Guide: `docs/SDK.md`.
