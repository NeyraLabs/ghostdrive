# Moving a vault to new recovery words

When someone may have seen your 24 words (a screenshot, a photo, a shared screen), `moveVault` (the protocol package)
moves the vault to 24 new ones. A client drives it: it shows the new words and asks for some of them back. This page
explains what the move does, what it cannot do, and how it stays safe if the client stops half way.

## Why it changes your Ghost ID

The 24 words are the vault root. Every key comes from them through HKDF: the document keys, the sealed file index,
the convergent salt, the sync ring, the mailbox key and the Ghost ID's Ed25519 key. Anyone holding the old words can
derive all of them, so a move that kept any of them would protect nothing. A move therefore makes a new root, which
means new keys and a new Ghost ID.

## What a move does

| Step | What happens | Where |
| --- | --- | --- |
| 1 | You get 24 new words, write them down and type four of them back. Nothing has changed yet. | the client |
| 2 | `move:v1` in the **new** vault says `copying` (it is written first). | protocol `moveVault` |
| 3 | Every sealed file record is opened with the old keys and sealed again with the new ones. A record carries its own content key, so file blocks are not touched or uploaded again. Every vault document (every document the vault holds) is exported and merged into the new vault, which writes it as a fresh snapshot under the new keys. This is `rekeyVault`: idempotent, and nothing is deleted. | protocol |
| 4 | The old Ghost ID and the new one both sign a **succession statement** `{from, to, at}`. It is kept in the new vault's `move:v1` history. | protocol |
| 5 | `move:v1` in the new vault says `done`. | protocol |
| 6 | `move:v1` in the **old** vault records `movedTo` (new Ghost ID, key id, time, the succession). This is the commit point. | protocol |
| 7 | The client opens the new vault on this device and forgets the old vault's wrapped keys here. | the client |

## If the client stops half way

The old vault stays exactly as it was until step 6. While a move runs, a client should keep the new root on the device, sealed
under the **old** vault's keys, and delete it the moment the move is done. If
the client stops, opening the vault with the old words finds a move that is not done (`moveStatus`), and running
`moveVault` again repeats the same steps. Every step is idempotent. Restoring the new words elsewhere before then finds
`move:v1` = `copying`, and a client should say the move has not finished instead of opening a partial vault as if it
were whole.

`packages/protocol/src/__tests__/move.test.ts` cuts a move off half way, checks the old vault is untouched and the new
one reports itself incomplete, then finishes the move and checks everything arrived.

## What other devices and nodes see

- **Your other devices** still open with the old words. The old vault's `move:v1` syncs to them, and `moveStatus`
  reports `moved` there. A client should tell the person to open the vault with the new words.
- **Your node** still holds the old words. It mirrors `move:v1`, takes no part in the mesh (a mesh tunnel is refused
  with a message that names the fix). Stop it, run
  `ghostdrive init --restore --replace`, type the new words, and start it again. The command refuses to run while the
  daemon is up. It keeps the node's own peer id, ports and API token, so a client and the CLI still reach it, and what
  the node held under the old words stays on disk, unopened.
- **Documents signed by the old Ghost ID** still verify for a verifier that accepts any Ghost ID in the verified
  chain of successions that ends at the current one (`previousGhostIds`).

## Revoking a device is not a move

Revoking a device takes it off the device list and the mesh. The person's other devices and
backup nodes then refuse it: doc sync answers it like a stranger, and block exchange answers "not found", so the
blocks of every change made after the revoke never reach it (packages/swarm exchange.ts `refuse`, node backup.ts).

It still holds the vault root. It still opens the sealed presence entries, so it learns that heads changed, and it
can start again under a new peer id that nobody has revoked. Only a move to new words locks out a device that may be
in someone else's hands. A client should offer the move right after a revoke.

## What a move cannot do

- **The past stays open to whoever saw the old words.** Everything sealed under them before the move can still be
  opened by that person, including copies already on your other devices, your nodes and the network. No cryptography
  undoes that. A move protects what you write from then on.
- **Contacts and groups** still know your old Ghost ID. The signed succession is the proof that the new one is you,
  but sending it to contacts and group members, so their apps follow you automatically, is not built yet. Until it is,
  tell them your new Ghost ID yourself. Groups you belong to keep working for you: their keys are random and move with
  your vault.
- **Your alias on Base and linked wallets** belong to the old Ghost ID. Register the alias again and link the wallets
  again.
- **Data a node sealed under the old words** stays sealed under them, and restoring the node with the new words does
  not seal it again. Import it again after restoring the node.
- **Two successions.** Whoever has the old words can also sign a succession from your old Ghost ID to a key of their
  own. Contacts who see two different successions for the same Ghost ID should treat both as suspect and confirm with
  you in person.

## Later: a vault v2 key hierarchy

A vault could keep random data keys in epochs, wrapped by the words, instead of deriving everything from the words.
New words would then re-wrap the current epoch and start a new one, without re-sealing every document. It would not
change any of the limits above (the old words still open the old epochs), so it is a speed-up for very large vaults,
not a safety change. It is not built.
