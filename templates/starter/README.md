# My spaces app

A minimal app on [`spaces-kit`](https://github.com/peetzweg/spaces-kit): shared notes that
work offline, with invite links and no accounts. Copy this folder into a new repo and make it yours.

```sh
npx degit peetzweg/spaces-kit/templates/starter my-app   # or copy this folder by hand
cd my-app && git init
pnpm install
pnpm dev                                 # http://localhost:5173: the Worker and Durable Objects run inside Vite
pnpm run deploy                          # to Cloudflare (`wrangler login` first)
```

The same spaces from a terminal, as the same person: in the app, "Use on another device or CLI" makes a
link; then

```sh
pnpm cli link '<that link>'      # quote it: it contains a #
pnpm cli ls
pnpm cli add Notes buy milk
pnpm cli watch Notes
pnpm cli join '<an invite link>' --name Phil
```

| File | What |
| --- | --- |
| `src/notes.ts` | Your ops: how they fold into state, and who may apply them. No React, no DOM: the Worker, the web app and the CLI all import it |
| `worker/index.ts` | The Worker and the Durable Object class (one object per space) |
| `src/App.tsx` | The screens: my spaces, one space, joining from a link, arriving from another device |
| `cli/index.ts` | A CLI on the same ops module and the same spaces. Keys and data in `~/.my-spaces-app` |
| `wrangler.jsonc` | The Durable Object binding and an optional rate limit. Rename the Worker here |

To rename the Durable Object class, change it in `worker/index.ts` and in both places in `wrangler.jsonc`
before the first deploy. After that, a rename is a migration.

To work on the kit and the app together, check both out side by side and point the dependency at the
kit's folder: `"spaces-kit": "link:../spaces-kit/packages/spaces"`. That uses the kit's
TypeScript source directly, with no build step. Switch back to a version before you deploy from CI.
