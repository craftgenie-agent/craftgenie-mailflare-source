<!-- craftgenie-standing-rules v2 -->

## CraftGenie standing rules

- Everything is config as code. Infrastructure, settings, users, DNS, mail routing, alerts and tokens are changed through Git and applied by Terraform, the deploy pipeline or an in-cluster job. No manual console clicks or hand-run commands as a step for a person; read-only checks (`kubectl get`, `kubectl logs`, `gcloud describe`, `SELECT`) are fine, and a change goes through Git. Break-glass: in an outage the coordinator may act by hand, then records it in Git (an issue and a follow-up PR) the same day.
- Secrets live only in Google Secret Manager. Code creates them where possible (for example ntfy tokens from the publisher list in craftgenie-platform-deploy). If code cannot create a secret, the docs name it and the owner adds it with the documented one-line command (see the owner-step rule below). Never put a secret in Git, logs, CI output, PRs or chat.
- If a person must do something once (a vendor sign-up, a first login), write it in the repo docs as an owner step with the exact reason, and keep everything after it in code.
- Claude Code does not load AGENTS.md on its own. CLAUDE.md must import it with an `@AGENTS.md` line. Where AGENTS.md is a symlink to CLAUDE.md there is nothing to import; where CLAUDE.md is a symlink to AGENTS.md it is loaded already.
- Review: when you own the PR, ask with "@codex review", fix, and repeat until clean on the head commit. A new push makes the head un-reviewed, so request "@codex review" again; an earlier review or check run on an older commit does not count. Never merge your own PR unless told; told means an explicit instruction from the owner or the coordinator's brief.
- Agents: no `docker prune`; work only in your own clone. Do not run heavy local tests when the brief says CI only; the brief takes precedence. Heavy local tests are anything that starts containers or browsers, builds images or runs a full test suite; targeted unit tests are fine.
- Simple English in docs and UI. No em dashes in either.

<!-- /craftgenie-standing-rules -->
