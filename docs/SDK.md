# Ghostdrive for agent builders: `@ghostdrive/sdk`

The person runs a Ghostdrive node. Your agent gets memory on it: encrypted on their machine, read back by
capability, recalled by meaning, shared one file at a time, and sealed messages to other Ghost IDs. The SDK is
the same surface `ghostdrive mcp` gives MCP agents (`docs/MCP.md`), as a typed library for code you write.

## Ten lines

```ts
import { connectLocal } from '@ghostdrive/sdk/node';

const gd = await connectLocal();                     // ~/.ghostdrive on this machine: API port, token, keys
const kept = await gd.remember('Lease', 'The lease runs until 30 June 2027; notice is 60 days.', { tags: ['home'] });

const { hits, source } = await gd.recall('when do I have to give notice on the lease?');
console.log(source, hits[0]?.text);                  // keyword on a fresh node; semantic once memory is on

const again = await gd.files.readText(kept.cap);     // the capability is the permission to read this file
```

Run it: `ghostdrive init && ghostdrive daemon`, then, from the `packages/` directory of this repository (the npm workspace root),
`npm run example --workspace=@ghostdrive/sdk`.

## Where the agent runs

| Setting | How to connect |
|---|---|
| Same machine as the node (Node.js) | `connectLocal()`; reads `api.token` and `config.json` from the repository and opens the node's sealed key (`secret.sealed` with the OS keychain, Secret Service or `GHOSTDRIVE_NODE_KEK`; `secret.key` where there is none). `connectLocal({ withoutKeys: true })` for files and recall only. |
| Browser the person allows | `ghostdrive api allow https://your.app` on the node, then `new Ghostdrive({ url: 'http://127.0.0.1:5369', token })` with the token the person pastes. |
| Another process or container | `new Ghostdrive({ url, token, keys? })`. The API binds to 127.0.0.1 by default; `apiHost` in `config.json` widens it, on the person's decision. |

## What each call does

| Call | Behaviour |
|---|---|
| `remember(title, text, { tags })` | Writes `memory/<slug>-<id>.md` through `POST /v1/add`; the node chunks, encrypts and indexes it. Returns `{ cap, cid, name, size }`. |
| `recall(query, { k, minScore })` | `POST /v1/search` on the node's memory index (notes, threads, text files; needs `ghostdrive backup on`). When the node answers 503 because memory is off, the SDK reads the newest 200 `memory/` files and scores them by word overlap (function words ignored). `source` is `semantic` or `keyword`. |
| `files.add(name, content, { mime, policy })` | Any file up to 1 GB per call. Random file keys by default; `policy: 'convergent'` deduplicates equal files of the same owner. |
| `files.read(cap)` · `files.readText(cap)` · `files.stat(cap)` · `files.list({ query, limit })` | By capability; `list` is the vault index, newest first. |
| `status()` · `identity()` | Peer id, addresses, peer count; Ghost ID and mailbox key. |
| `messages.send(ghostId, text, { boxKey, cap })` | Looks up the recipient's record on the network unless `boxKey` is given, seals with the vault keys in this process, hands the envelope to the node, which delivers now or retries while they are offline. State `delivered` or `pending`. |
| `messages.inbox()` · `messages.remove(ids)` | Envelopes received for this Ghost ID, opened here; the node only ever held ciphertext. |

Errors are `GhostdriveError` with the node's message and HTTP status. A node that is not running gives
"cannot reach the Ghostdrive node at …; start it with `ghostdrive daemon`".

## What the agent can and cannot do

- It can read every file in the vault the node holds, because the node decrypts for anyone with the token. The
  token is the person's trust in the agent, like a password manager's unlock.
- It cannot read a file it has no capability for on another person's node. A capability shared in a message
  opens exactly that file, fetched from the swarm and decrypted with the key inside the capability.
- It cannot send without the vault keys. In Node, `connectLocal` reads them from the repository (the same trust
  as `ghostdrive mcp`); elsewhere the person's app must pass `keys`.
- Nothing leaves the machine except what the node's network settings already allow: blocks to peers, sealed
  envelopes, DHT records with opaque keys.

## Two agents, one memory

Agent A remembers, Agent B recalls, on the same node: both call `recall` and get the same hits. Different nodes:
A sends B a capability in a message, B reads that one file.

## Next

- Streaming `recall` with passages as they come, and `remember` of structured records with a schema.

Code: `packages/sdk/src/client.ts`, `packages/sdk/src/node.ts`; tests `packages/sdk/src/__tests__/sdk.test.ts`
(two nodes, a real message, a shared file).
