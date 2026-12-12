# Contributing

spaces-kit is a small project with one maintainer, and it is experimental: the API, the wire protocol and the stored schema may still change. Bug reports, questions and small fixes are welcome.

## Before you write code

- **A bug:** open an issue with the version, what you did, what happened and what you expected. A failing test in `packages/spaces/test` is the best report there is.
- **A feature, or a change to the protocol or the stored schema:** open an issue first. Such a change reaches every app on the kit, and `docs/NEXT.md` says what is planned and in which order.
- **A security problem:** not in an issue. See [SECURITY.md](SECURITY.md).

## Setup

Node 24 (the published package supports 22 and later) and pnpm 10; `corepack enable` picks the pnpm version from `package.json`. The UI suites drive an installed Google Chrome.

```sh
pnpm install
pnpm typecheck
pnpm -r test          # unit tests; no server and no Cloudflare account needed
pnpm dev              # the todo app on http://localhost:5173
pnpm e2e              # with the dev server running
pnpm ui
```

The README's "This repo" section has the rest (the cross-origin suite, the starter check). CI runs all of it on every pull request, and every step blocks.

## Pull requests

- One change per pull request, with a test that fails without it. The kit's behaviour is tested in `packages/spaces/test`; what only shows through a Worker or a browser, in `apps/todo/scripts`.
- Add a line under an "Unreleased" heading at the top of `packages/spaces/CHANGELOG.md` (add the heading if it is not there) for anything a user of the package can notice, and say so when it is breaking.
- If the wire changes, change `docs/protocol.md` in the same pull request: clients in other languages are written from it.
- The kit has two runtime dependencies. A new one needs a good reason.

Contributions are licensed under the [MIT license](LICENSE), like the rest of the repository.
