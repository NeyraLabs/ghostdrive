# Contributing to Ghostdrive

Thank you for helping. Ghostdrive keeps people's memory private, so the bar is simple: a change must never let
anyone but the user read the user's data, and every claim we make must be reproducible.

## Before you start

- **Security problems:** do not open an issue. Report privately (see [SECURITY.md](SECURITY.md)).
- **Bigger changes** (protocol formats, keys, the network, contracts): open an issue first and describe the
  problem. Format changes need a version bump and new test vectors in `docs/test-vectors/`.
- **Small fixes** (a bug, a typo, a test): send a pull request directly.

## Set up

Node.js 22.12 or newer on an even-numbered release (22, 24, 26).

```sh
cd packages && npm install       # protocol, swarm, node, sdk
npm run build
```

## Before you open a pull request

```sh
(cd packages && npm test)                       # protocol, swarm and node tests
(cd packages/contracts && npm test)             # only if you touched contracts
gitleaks git --log-opts="origin/main..HEAD"     # no secrets in your commits
```

- **TypeScript only**, strict. No `any` without a reason in a comment.
- **Tests with the change.** A bug fix comes with the test that would have caught it.
- **Numbers are measured.** Do not write a figure into the docs or the README by hand.
- **No tracking, no analytics.** Nothing leaves the device without the user's action, and the node and the protocol give
  no account or key special rights over a user's data. The contracts do have admin and guardian roles; what they can
  and cannot do is in [SECURITY.md](SECURITY.md).

## Commits and pull requests

- One topic per pull request. Write what changed and why, and how you checked it.
- Commit messages in the imperative ("Add erasure repair to the provider loop").
- By contributing, you agree that your contribution is licensed under the project's terms: Apache-2.0 or MIT, at
  the user's choice (`LICENSE`).

## Where things are

See the repository map in the [README](README.md#what-is-in-this-repository) and the document index in
[docs/](docs/README.md).
