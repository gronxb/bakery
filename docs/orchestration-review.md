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

## Direct-to-main comparison

[Poteto's coordinator diagram](https://x.com/poteto/status/2137749795133354178/photo/1) separates direction, feature work and performance work. The sole writer lands a linear history without PRs. The [verification diagram](https://x.com/poteto/status/2137749795133354178/photo/5) shows independent builders and reviewers, batches of at most three, core work alone, and Linux, macOS and Windows gating the exact proposed commit. The [setup guide](https://x.com/poteto/status/2137749795133354178/photo/9) also evaluates changes to skills against a baseline.

Bakery currently anchors verification to a PR. The handoff, evidence and recovery records use a PR number and a head/base pair. The train planner returns a preview of up to eight riders. A GitHub installation token with write permission would leave these differences intact.

For a no-PR pilot, use a separate sandbox branch and the following acceptance criteria.

1. Identify an immutable submission by repository, issue, base, candidate SHA and worker. Keep an optional PR link for existing work. Reserve the same issue and paths across both intake methods.
2. Build a linear candidate on the observed base before testing. Start with one change. Test independent batches of two or three only after single-change recovery works. Isolate core and performance-sensitive changes. Do not rewrite or squash the tested commit after collecting evidence.
3. Require independent review and completed, nonempty test receipts on all three operating systems for the exact candidate. Reject missing, skipped, withdrawn or stale evidence. Compare platform results by candidate, never by branch name.
4. Advance the target only from the expected old tip to the tested descendant. If the response is lost, inspect ancestry and the recorded receipt. A moved base requires a new candidate and fresh results.
5. On failure, isolate subsets and retest each rebuilt candidate. If both halves pass separately, quarantine the interaction. Do not infer a single faulty change or publish an untested combination.

BakeNative currently requires a PR and named checks on main. Its heavy Linux jobs recognize train branches and macOS normally runs after landing. Keep the protected writer in place during the pilot. A PR-free cutover needs a separately reviewed repository policy and equivalent pre-landing workflows. A temporary integration PR can remove manual PR handling from workers while preserving existing branch rules, but remains a PR-based workflow.
