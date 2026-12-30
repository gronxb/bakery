# From issue triage to a verified landing

Bakery should optimize the number of independent changes verified on the default branch per day. A larger fleet helps when the next bottleneck can be split. Starting more work during an approval backlog increases the number of branches that can go stale.

## What to adopt

| Reference | Use in Bakery | Boundary |
| --- | --- | --- |
| [Noodle scheduler](https://github.com/poteto/noodle/blob/82d2921c52370f23f29086de81ccfb600939c037/docs/concepts/scheduling.md) | Give the lead a fresh view of ready work, reservations, capacity, recent outcomes and warnings. Validate each proposed stage against live evidence before granting it. | Keep GitHub as the shared record. Join checks per PR so one blocked PR cannot stall unrelated work. |
| [Noodle completion handling](https://github.com/poteto/noodle/blob/82d2921c52370f23f29086de81ccfb600939c037/loop/cook_completion.go) and [recovery tests](https://github.com/poteto/noodle/blob/82d2921c52370f23f29086de81ccfb600939c037/loop/loop_merge_reconcile_test.go) | Drain completions together. Retain the identity and revision of an interrupted integration before attempting another. | A local worktree merge cannot prove remote protected-branch delivery. Recover the GitHub train and its receipt first. |
| [Ready PRs](https://github.com/okwasniewski/skills/blob/15eb7be9c60a955424d3ab7642eecc2e9bf88d3f/skills/ready-prs/SKILL.md) | Shortlist before spending compute. Check acceptance proof and downstream impact separately. | A blanket draft or red-check filter excludes valid BakeNative work. Only the repository adapter can recognize the deliberately deferred gate. |
| [Orchestrate](https://github.com/okwasniewski/skills/blob/15eb7be9c60a955424d3ab7642eecc2e9bf88d3f/skills/orchestrate/SKILL.md) and [review loop](https://github.com/okwasniewski/skills/blob/15eb7be9c60a955424d3ab7642eecc2e9bf88d3f/skills/review-loop/SKILL.md) | Send confirmed defects to the existing owner. Give a fresh reviewer the failing scenario, prior objections and changed SHA. | Limit review rounds. Escalate repeated ambiguity to the lead. Avoid a fixed panel of models for every ticket. |

## Decision order for one lead

1. Recover ambiguous writes and identify the single integration writer. Drain completed checks and reconcile reservations before allocating more workers.
2. Diagnose a failing main once. While main CI is pending, continue independent review against its exact SHA. Keep landing blocked. A new base invalidates that pair.
3. Unblock stacks and finish approved work. When an overlap appears, inspect callers and the actual diff. File overlap alone cannot prove two fixes are duplicates.
4. Use spare capacity on outstanding checks, then independent ready leaves. Route platform checks by capability and reserve exclusive devices separately. Count workers with confirmed assignments, including interrupted ones pending reconciliation.
5. Recompute after a GitHub change or worker completion. Local reservation notifications alone cannot detect a remote push, withdrawal or new CI result.

## Replacement criteria

The current Bakery train command is a preview. It passes no trusted approvals to the planner. A hypothetical train is never eligible for publication. Before switching the writer, require all of the following.

- Bind the implementation and independent reviewer to distinct verified worker identities and the exact revision. A shared GitHub login cannot identify the worker. Invalidate approval on withdrawal or a changed head. Decide explicitly whether to preserve approval after a proven identical-tree base update.
- Persist a unique train identity, ordered riders, base, tested tree and expected head. Respect pause windows, repair-only rules and platform gates. Recheck the exact combination immediately before landing. Follow the repository's protected integration path.
- Reconcile a lost response from GitHub before retrying. Finish rider receipts, retarget stacked children and verify main before closing work. Isolate failing subsets so unrelated changes can progress.
- Demonstrate competing writers, approval withdrawal, moving base, restart during publication and rollback in a sandbox. Drain the incumbent before enabling the replacement. A rollback stops the new writer and reconciles any in-flight train first.

Measure verified landings per day, review wait, time from approval to green main, duplicate starts, invalidated checks and regressions. Compare similar risk and size cohorts. A single queue snapshot can expose missed work but cannot establish a throughput improvement.
