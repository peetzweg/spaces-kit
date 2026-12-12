# Security

## Reporting a vulnerability

Please don't open a public issue. Report it privately on GitHub: **Security → Report a vulnerability** on this repository, which opens an advisory only you and the maintainer can see.

Say what you found, how to reproduce it, and which version or commit you looked at. This is one person's project: expect an answer in days, not hours.

## What counts

The package (`packages/spaces`), the wire protocol (`docs/protocol.md`) and the install guide (`packages/install-guide`): anything that lets someone read or change a space they aren't in, act as another member, get past a role or a limit, or use a link for more than it was made for.

What the design does and doesn't promise is in `docs/protocol.md` ("Security notes"), and the README names a known gap at the end of "Not in 1.0".

Fixes go into the latest release only. A problem in an app built on the kit belongs in that app's repository.
