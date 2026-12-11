# Source of `ghcr.io/craftgenie-agent/craftgenie-mailflare:sha-78ec46b6be0ddc5b0df043b4151501637866b387`

This tree is the complete corresponding source of that container image: Mailflare
**0.5.5** ([hieunc229/mailflare](https://github.com/hieunc229/mailflare)) with
CraftGenie's changes, released under the GNU Affero General Public License v3
(see `LICENSE`).

- **What CraftGenie changed:** this is CraftGenie's fork of upstream Mailflare, not the
  upstream release; these are exactly the files the image was built from.
- **Build:** `docker build -t craftgenie-mailflare .` (see `Dockerfile`); run it as
  `docs/self-hosting.md` describes.
- **Left out:** `.github/` (CI and GitHub configuration; the Docker build ignores it
  too), `FORK.md` and `.claude/` (CraftGenie's internal development process). None of
  them is needed to build, run or modify the program.

CraftGenie commit: `78ec46b6be0ddc5b0df043b4151501637866b387`.
