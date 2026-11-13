# Size buckets for sealed updates

Anyone who carries Ghostdrive sync traffic sees how long each sealed update is: a relay, a peer, a provider holding
change blocks. Without padding, that length says how much changed. With size buckets, the length says only which
bucket the update fell into.

## Format

The padding lives inside the authenticated encryption (`packages/protocol/src/padding.ts`):

```
plaintext = 00 47 50 01 ‖ payload ‖ 80 ‖ 00 …   (to the bucket, minus the IV and tag)
```

Because the length and the padding bytes are inside AES-GCM, a holder can neither shorten a block nor change its
padding without failing the tag. A reader tells the formats apart by the first byte:

- `0x00` means padded;
- `{` means a JSON frame or message from before padding existed;
- `0x85` means an Automerge block from before padding existed.

## Buckets

- **Size ladder.** Buckets are powers of two up to 256 KiB, then Padmé size classes above that (as file chunks
  already use). A length tells at most which of 11 powers of two it is.
- **Smallest bucket.** 1 KiB for sync frames and mail. 256 bytes for document blocks, because most change blocks are
  a few hundred bytes.
- **Channel limits.** A docsync frame never grows past 256 KiB, a rendezvous presence blob never past 32 KiB, and a
  message never past 64 KiB + 64 bytes. A payload that only fits at the limit is grown to exactly the limit.

## What it costs

Measured with `npx tsx packages/protocol/bench/padding.ts` on real Automerge edits:

| channel | samples | mean bytes, unpadded | mean bytes, padded | overhead | distinct lengths before → after |
| --- | ---: | ---: | ---: | ---: | ---: |
| doc change blocks (typing, 400 edits) | 400 | 148 | 256 | +73% | 16 → 1 |
| doc snapshots (10 → 100 notes) | 10 | 865 | 1280 | +48% | 10 → 3 |
| docsync frames (1–6 docs, inline changes) | 200 | 1936 | 2888 | +49% | 136 → 3 |
| mail messages (20–4000 chars) | 60 | 3313 | 4983 | +50% | 60 → 3 |

Across all four channels the bytes go from 638.5 KiB to 968.5 KiB, which is +52%. In absolute terms that is about
100 bytes more per keystroke-sized edit.

## Not padded here

- **File blocks.** They are already padded to Padmé size classes (`ContentCipher.encryptChunkPadded`).
- **Small signed documents.** Public records such as heads and gossip, and signed requests, are signed, not sealed. The sizes a request lists are of blocks that are already padded: file blocks by Padmé, doc blocks by the buckets above.
- **Filecoin segments.** They are grown to 1 MiB with a filler block (`segments.ts`) and mix many people's blocks.

## Rollout: readers first, then writers

Every current reader opens both formats on every channel. Older builds do not: they parse the opened plaintext
directly and fail on a padded one. So writers pad only where the reader is known to read padding.

| channel | written padded |
| --- | --- |
| docsync frames | Now, per link. Every announcement says `pad: 1`. A device sends padded frames to a sibling once that sibling's announcement said so, so the first frame of a new link is unpadded. A sibling on an older build keeps getting unpadded frames. |
| document blocks (`sealDoc`) | When `paddedWrites.doc` is on. Every device of the vault, and every member of a group, reads these. |
| mail (`sealMessage`) | When `paddedWrites.mail` is on. The sender cannot ask the recipient's build first. |
| rendezvous presence blob | When `paddedWrites.presence` is on. Every device of the ring reads it. |

For now `GHOSTDRIVE_PAD_WRITES=1` turns all three on for a node or a test.

A later release turns them on by default, once the builds people run all read padding. To check, look
at the presence of `pad: 1` in sibling announcements. To roll back, turn the flags off: readers keep reading both
formats either way.
