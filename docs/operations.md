# Operating a Bakery team

The lead owns the objective. Keep one accountable worker on each implementation. Give independent verification checks to available workers, then let one integration writer advance the default branch under repository policy. Another worker can increase throughput only when an independent task is available.

## Why this shape

- [Linear delegation](https://linear.app/docs/assigning-issues) separates responsibility from delegated execution. Bakery keeps GitHub assignees distinct from worker reservations.
- [pstack autopilot](https://github.com/cursor/plugins/blob/main/pstack/skills/poteto-mode/playbooks/autopilot-full.md) and [swarm](https://github.com/cursor/plugins/blob/main/pstack/skills/swarm/SKILL.md) inform the one-owner rule and separate, revision-specific verification slices.
- [Symphony](https://github.com/openai/symphony/blob/main/SPEC.md) describes reconciling tracker state with running work. Bakery rereads GitHub before granting work and keeps an expired reservation blocked until the previous worker stops.
- [Scaling agent systems](https://arxiv.org/abs/2512.08296) and [multi-agent failure modes](https://arxiv.org/abs/2503.13657) motivate selective parallelism and explicit handoffs. Neither study measures this repository.
- [Uber SubmitQueue](https://www.uber.com/jp/en/blog/bypassing-large-diffs-in-submitqueue/) and [Mergify batches](https://docs.mergify.com/merge-queue/batches/) motivate testing likely combinations early. A speculative result covers only that combination.

## Triage

Each fresh queue read reclassifies work. A visible desktop queue periodically refreshes. There is no inbound webhook requirement. A new issue with no usable scope goes to Triage. A verified dependency, unowned scope, no conflicting open PR and an explicit ready signal are required before dispatch. An existing PR routes work to its current delivery path. A verification assignment or exclusive device requirement gets its own track.

PR size is an initial review estimate. S covers at most 3 files and 100 changed lines, M 10 and 400, L 25 and 1,000. Larger changes are XL. Risk is a separate file-path heuristic. A small change to a release workflow still needs impact checks. Never skip acceptance, regression, independent approval or required CI based on size.

## BakeNative adoption boundary

The train tool is a read-only preview. The production merge service remains the only writer. The proposed policy starts with the first approved change without waiting to fill a batch. Honor dependencies then approval time. Freeze the combination. Verify the exact current base and heads, all required platform evidence, independent authorized approvals, withdrawals, and the integration result again before landing. Late approvals join a future batch. Never infer approval from an agent verdict or identity on a shared account.

The documented shared-device exclusion can produce smaller batches than the existing planner. A newly merged main commit on a PR requires fresh approval in this preview. Historical train failures remain blocking until reconciled. These are conservative differences. Only repository-specific post-merge macOS jobs and optional diagnostics may follow integration. Missing mandatory Mac evidence keeps completion pending.

Run `pnpm test` for local Git compare-and-swap, process interruption, conflicting content, stale refs and competing writers. This models a transaction on local Git refs. Before cutover, reproduce the same cases in an authorized GitHub sandbox with protection rules, approvals, Actions, Mac checks and remote competition. Pause intake, drain workers, reconcile all outstanding trains, disable the old writer, then enable exactly one new writer. On failure, stop the new writer first, reconcile actual GitHub refs and receipts and restore the prior writer alone.

## Measure the result

Compare equivalent work over two seven-day periods. Count unique issues with verified default-branch delivery per day. Exclude duplicate requests, verification-only PRs and train wrappers. Track p50 and p90 from verification to approval, approval to integration, and integration to green main. Report oldest unfinished work, blocked approval time, duplicate compute minutes, regressions and reopens. Compare by size, risk and platform. Do not infer wasted capacity from partially filled batches.

## Coordinating several machines

A worker identity belongs to a named slot on one device. Run `bakery agent NAME --via HOST` on a trusted peer to generate its SSH stdio configuration. Use the local form without `--via` on the designated host. The host needs a signed-in desktop companion, exactly one matching repository marker and the account/repository binding or explicit coordinator environment setting. Registering a slot creates no compute job. The roster shows recorded identities, including idle and disconnected workers.

Keep one lead thread. On each handoff, review `bakery_team` and the current `bakery_swarm` snapshot. Refresh the oldest overlapping PRs first. Age is measured from the last commit, not from approval. Start independent verification as soon as an author hands off. Preserve one integration writer. Never wait to fill a train. Track the exact tested target and head. Reject stale evidence when either changes. A stopped worker can recover a lost fence by its original take request ID. Expiry alone never proves a worker stopped.

For BakeNative, lifecycle updates run on explicit MCP events. A verified delivery requires the current default branch, matching parent and exact PR or train evidence, independent checks and required successful CI. A closed PR with missing evidence stays visible for reconciliation. A maintainer controls the verified workflow label. If main has moved beyond the landing or GitHub evidence is incomplete, request manual reconciliation. Do not infer verification from a later green run.

Measure completed verified deliveries per hour, oldest open PR age, rechecks after base changes and blocked slots together. More builders help only when verification and integration keep up. A local fixture drains 16 equal independent tickets in 16, 8, 4 and 2 scheduling rounds with 1, 2, 4 and 8 slots respectively. This measures scheduling capacity only. No paid workers run in this test.

The [Noodle scheduling loop](https://poteto.github.io/noodle/concepts/scheduling) inspired Bakery’s capacity snapshot. Pass the total authorized concurrency to `bakery_swarm`. It subtracts tracked issue, inspection and check reservations, then proposes outstanding checks before new implementation. The lead accounts separately for unreserved work and other processes. This limit bounds proposals. It is not an execution quota. Keep a single scheduler and merge writer for the repository.
