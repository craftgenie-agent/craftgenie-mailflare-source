<!-- craftgenie-standing-rules v1 -->

## CraftGenie standing rules

- Everything is config as code. Infrastructure, settings, users, DNS, mail routing, alerts and tokens are changed through Git and applied by Terraform, the deploy pipeline or an in-cluster job. No manual console clicks, no hand-run kubectl/gcloud/DB commands as a "step" for a person.
- Secrets live only in Google Secret Manager. Code creates them where possible (for example ntfy tokens from the publisher list in craftgenie-platform-deploy). Never put a secret in Git, logs, CI output, PRs or chat.
- If a person must do something once (a vendor sign-up, a first login), write it in the repo docs as an owner step with the exact reason, and keep everything after it in code.
- Review: ask with "@codex review", fix, repeat until clean on the head commit. Never merge your own PR unless told.
- Agents: no `docker prune`; work only in your own clone; do not run heavy local tests when the brief says CI only.
- Simple English in docs and UI. No em dashes in customer-facing text.

<!-- /craftgenie-standing-rules -->
