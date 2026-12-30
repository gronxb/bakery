# Operating a Bakery team

The lead owns the objective. Keep one accountable worker on each implementation. Give independent verification checks to available workers, then let one integration writer advance the default branch under repository policy. Another worker can increase throughput only when an independent task is available.

## Why this shape

See the [orchestration review](orchestration-review.md) for scheduler tradeoffs and merge-writer replacement criteria.

- [Linear delegation](https://linear.app/docs/assigning-issues) separates responsibility from delegated execution. Bakery keeps GitHub assignees distinct from worker reservations.
- [pstack autopilot](https://github.com/cursor/plugins/blob/main/pstack/skills/poteto-mode/playbooks/autopilot-full.md) and [swarm](https://github.com/cursor/plugins/blob/main/pstack/skills/swarm/SKILL.md) inform the one-owner rule and separate, revision-specific verification slices.
- [Ready PRs](https://github.com/okwasniewski/skills/blob/15eb7be9c60a955424d3ab7642eecc2e9bf88d3f/skills/ready-prs/SKILL.md) motivates prioritizing work one check from completion. Bakery ranks handed-off PRs that unblock others first, then those with one missing check, then older handoffs. Both the plan and the actual reservation use this order.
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

A worker identity belongs to a named slot on one device. Run `bakery agent NAME --via HOST` on a trusted peer to generate its SSH stdio configuration. Use the local form without `--via` on the designated host. The host needs a signed-in desktop companion or installation authentication, exactly one matching repository marker and the account/repository binding or explicit coordinator environment setting. Registering a slot creates no compute job. The roster shows recorded identities, including idle and disconnected workers.

Keep one lead thread. On each handoff, review `bakery_team` and the current `bakery_swarm` snapshot. Refresh the oldest overlapping PRs first. Age is measured from the last commit, not from approval. Start independent verification as soon as an author hands off. Preserve one integration writer. Never wait to fill a train. Track the exact tested target and head. Reject stale evidence when either changes. A stopped worker can recover a lost fence by its original take request ID. Expiry alone never proves a worker stopped.

For BakeNative, lifecycle updates run on explicit MCP events. A verified delivery requires the current default branch, matching parent and exact PR or train evidence, independent checks and required successful CI. A closed PR with missing evidence stays visible for reconciliation. An independent lead calls `bakery_orchestrate` with the total slot limit. The cycle writes the verified label only after checking the landing. It closes eligible native children. Root issue closure remains with GitHub or a maintainer. Existing labels outside the workflow are preserved. After a partially applied transition, resume with the same identity and original request ID or submission fence. If main has moved beyond the landing or GitHub evidence is incomplete, request manual reconciliation. Do not infer verification from a later green run.

Measure completed verified deliveries per hour, oldest open PR age, rechecks after base changes and blocked slots together. More builders help only when verification and integration keep up. A local fixture drains 16 equal independent tickets in 16, 8, 4 and 2 scheduling rounds with 1, 2, 4 and 8 slots respectively. This measures scheduling capacity only. No paid workers run in this test.

The [Noodle scheduling loop](https://poteto.github.io/noodle/concepts/scheduling) inspired Bakery’s capacity snapshot. Pass the total authorized concurrency to `bakery_swarm`. It subtracts tracked issue, inspection and check reservations, then proposes outstanding checks before new implementation. The lead accounts separately for unreserved work and other processes. The preview limit only bounds proposals. Keep a single scheduler and merge writer for the repository.

When the operator authorizes a shared reservation ceiling, the trusted lead can call `bakery_orchestrate({repo, maxActive: 8, limit: 8})`. This is a live delivery cycle. The coordinator persists `maxActive` per repository across restarts. Omit it to keep the current setting or explicitly pass `null` to remove it. A lower ceiling never cancels active work. Issue reservations, PR inspections and verification slices share the same slots, including expired reservations until a confirmed stop. At capacity, self-accepting workers wait for a change. Direct claims return a capacity error. Read `bakery_team` to reconcile a lost response. This applies to connected clients sharing the coordinator database. It cannot enforce a provider billing limit or control external workers.

## What the lead watches

The comparison below uses [Noodle at 82d2921](https://github.com/poteto/noodle/tree/82d2921c52370f23f29086de81ccfb600939c037). Bakery implements its own scheduling logic. No Noodle service, storage format or provider is required.

| Design reference | Bakery behavior | Failure to avoid |
| --- | --- | --- |
| [Resource snapshot](https://github.com/poteto/noodle/blob/82d2921c52370f23f29086de81ccfb600939c037/mise/types.go) and [dispatch](https://github.com/poteto/noodle/blob/82d2921c52370f23f29086de81ccfb600939c037/internal/dispatch/dispatch.go) | Count active reservations against total slots. Prioritize missing checks on handed-off PRs. | Treating every registered identity as an available worker. |
| [Scheduling cycle](https://github.com/poteto/noodle/blob/82d2921c52370f23f29086de81ccfb600939c037/loop/loop_cycle_pipeline.go) and [completion buffer](https://github.com/poteto/noodle/blob/82d2921c52370f23f29086de81ccfb600939c037/loop/completion_buffer.go) | One lead waits on a per-repository SQLite revision. A burst of committed updates can be read in one refresh. | Polling GitHub separately for every idle worker or losing a completion between reads. |
| [Effect ledger](https://github.com/poteto/noodle/blob/82d2921c52370f23f29086de81ccfb600939c037/internal/reducer/ledger.go) | Preserve request IDs for retries and rotate reservation fences on renewal. | A delayed report releasing a newer owner's reservation. |
| [Session observation](https://github.com/poteto/noodle/blob/82d2921c52370f23f29086de81ccfb600939c037/monitor/observer.go) and [restart recovery](https://github.com/poteto/noodle/blob/82d2921c52370f23f29086de81ccfb600939c037/loop/reconcile.go) | Keep expired reservations visible until the worker confirms stop. Recheck GitHub before resuming. | Assuming a machine is idle after a network partition. |
| [Failure handling](https://github.com/poteto/noodle/blob/82d2921c52370f23f29086de81ccfb600939c037/internal/failure/taxonomy.go) and [scheduler skill](https://github.com/poteto/noodle/blob/82d2921c52370f23f29086de81ccfb600939c037/.agents/skills/schedule/SKILL.md) | Refresh stale inputs, release stopped attempts, return blocked checks to the author, and escalate repeated failures. The lead chooses the runtime. | Spending more compute on a known blocker. |
| [Merge queue](https://github.com/poteto/noodle/blob/82d2921c52370f23f29086de81ccfb600939c037/loop/merger.go) | Leave integration to the repository's one authorized writer. Recheck the tested pair and main after delivery. | A second process merging independently or treating local success as a verified GitHub landing. |

Keep the cursor from `bakery_orchestrate` or `bakery_team` and use `bakery_wait` while workers are busy. New workers and changed capabilities wake the lead. Identical registrations and heartbeats do not. The cursor also advances in the transaction that changes a reservation, inspection, handoff, verification result or landing. A timeout does not indicate success, a stopped worker, or a lack of changes on GitHub. Check deadlines and refresh the repository on external events and at intervals within the host's API budget. If no one is working and all next steps require intervention, summarize blockers and stop.

## Independent approval

On BakeNative, look at `approvals` in the team, swarm or next snapshot. These are requests for an independent review. A candidate needs a complete snapshot, healthy main and an actionable gate. Sensitive changes requiring an impact check stay separate. Bakery keeps the first local observation of each eligible PR, head and target in the account cache. The minutes are elapsed time since that observation, not a GitHub approval timestamp. Unobserved changes between reads are possible. A changed head, target or observed hold resets the clock. Stack blockers retain priority, then older requests go first. Only the repository's authorized reviewer can approve.

## Installation authentication on a dedicated coordinator

For unattended planning on macOS, configure only the coordinator's MCP process. Set `BAKERY_COORDINATOR` to the repository slug and `BAKERY_INSTALLATION_FILE` to the absolute path of a local JSON file. Use a dedicated directory outside the checkout with mode 0700. Keep the JSON and the GitHub App private key named `app.pem` together with mode 0600. Only the coordinator account should have access. The key can authorize other installations of the app, so never distribute it to workers or include it in an MCP config.

```json
{"appId":1,"installationId":2,"repositoryId":3,"repo":"owner/repo"}
```

Replace the example IDs with the numeric GitHub IDs. Restart the MCP process after key rotation. The coordinator requests read access to issues, pull requests, checks, commit statuses, contents and metadata for one repository. It renews through Octokit and retries a rejected token once on HTTP 401. It never falls back to personal credentials. The desktop login remains separate.

Confirm `bakery_swarm` returns a fresh board with local coordinator authority. Use `bakery_take` for a reservation and `bakery_report_check` for independent verification. Implementation starts, GitHub stage changes and landing publication require a separately authorized writer. Keep a single merge writer. If GitHub is unreachable, reconcile current reservations and refresh before starting new work.

## Heterogeneous worker fleets (persistent peers and ephemeral cloud VMs)

One coordinator host runs `bakery host OWNER/REPO` and owns the coordination ledger and single integration writer (`bakery integrate`). Remote workers run `bakery worker` as a lightweight stdio MCP client that never opens SQLite, local keyrings or the GitHub App private key.

Enroll one or multiple worker slots per machine on the coordinator with `bakery slot enroll OWNER/REPO NAME --cap <role>... [--count N]`:

- **Saturating each machine (`--count N` + `--slot-pool`)**: enroll multiple slots per host (at least 2 per OS gate so a machine never deadlocks on self-review) and write the JSON output outside checkouts with `0600` permissions (for example `(umask 077 && bakery slot enroll ... --count 4 > ~/.bakery/pool.json)`). Launch concurrent agents on that machine with `bakery worker --slot-pool <file>` (or `BAKERY_WORKER_POOL`); each process atomically leases a distinct unused slot via local lockfiles (override the lock directory with `BAKERY_WORKER_LOCK_DIR` when the pool file lives in a read-only secret directory) and releases its local lease on exit without bypassing coordinator stop/reconciliation rules. Keep each concurrent worker on the same machine in its own `git worktree` and serialize exclusive devices.

- **Persistent Tailscale peers** (for example Windows or an extra Mac): bind to `--device <Tailscale Node.StableID>` (with or without a per-slot bearer token) and connect to `http://<tailscale-ip>:4388/worker`.
- **Ephemeral, stop-resume or disk-forked cloud VMs** (for example Linux sandbox VMs): enroll a per-slot bearer token without a static device ID. Connect through a coordinator-initiated SSH reverse tunnel (`ssh -R 127.0.0.1:4388:127.0.0.1:4388 <vm>` with `--url http://127.0.0.1:4388/worker`), an operator TLS proxy / Tailscale Serve (`--public-host <hostname>` and `--url https://<hostname>/worker`), or ephemeral Tailscale (`http://<tailscale-ip>:4388/worker`). Plain HTTP to non-loopback, non-Tailscale hosts is rejected.
- **Snapshot and fork safety**: inject `BAKERY_WORKER_SLOT` and `BAKERY_WORKER_TOKEN` (or `--token-file` outside the template image) at launch. Never bake worker tokens into a shared VM snapshot.
- **Stopped or destroyed VMs**: expiry alone never steals an active reservation or candidate check. After confirming a VM or worker stopped, run `bakery slot revoke OWNER/REPO SLOT --release-stopped` (for destroyed ephemeral VMs) or `bakery slot release OWNER/REPO SLOT --stopped` (for persistent machines) on the coordinator. If a destroyed builder's submitted candidate later becomes blocked or unstackable, confirm all checks stopped and run `bakery candidate withdraw OWNER/REPO CANDIDATE_ID --stopped` on the coordinator to free its issue scope for a fresh builder. Remote workers can never invoke integration or coordinator administration commands.

## Direct-to-main batched merge queue

For PR-free linear delivery under a single integration writer (`bakery integrate --watch` with `BAKERY_WRITER_REPO=OWNER/REPO`):

- **Batches of up to 3, core isolated**: normal independent candidates batch up to `maxBatchSize` (default `3`) into one linear commit stack (`0` merge commits) verified across `review`, `linux`, `macos` and `windows`. Candidates touching `corePaths` or exclusive `devices` run in a singleton batch (`1`). When the queue is quiet, the first candidate starts immediately without waiting to fill a batch.
- **Speculative parallel stacking**: the writer prepares up to `pipelineDepth` (default `3`, configurable up to `12`) speculative batches ahead of `main` so additional compute scales verification throughput in parallel. Adding workers immediately drains front-of-queue gates first via `bakery_work`, then deeper speculative batches, then independent builds subject to `maxPendingCandidates` WIP backpressure.
- **Automatic parallel bisection and interaction quarantine**: a failing batch splits in half (`left` and `right`) directly on live `main` in parallel. Passing subsets land immediately; only the faulty candidate is isolated as `blocked` with failing gate evidence. If two changes pass individually on `main` but fail when restacked together, the second is quarantined as `interaction_conflict` without ever landing an untested combination. A merge conflict or invalidated issue is blocked individually without head-of-line stalling clean work behind it.
- **Unattended GitHub App writer (opt-in)**: adding `"directLanding": true` to the owner-only `BAKERY_INSTALLATION_FILE` keeps general coordinator reads read-only while allowing `take` → `candidate_submit` → `bakery integrate` without personal login. Only the designated `BAKERY_WRITER_REPO` writer mints a short-lived single-repository `contents: write` token when pushing over HTTPS, and prunes stale `refs/heads/bakery/check/*` refs after landing or bisection.
- **Throughput diagnostics**: run `bakery status OWNER/REPO` on the coordinator to inspect active batches, landed batch sizes, bisections, per-gate queues (`review`, `linux`, `macos`, `windows`) and the current bottleneck to guide where to add compute next.

## Zero-downtime coordinator upgrades & recovery

- **Graceful daemon shutdown**: `bakery host` drains in-flight HTTP worker requests on `SIGTERM`/`SIGINT`, and `bakery integrate --watch` completes its current cycle (never interrupting an active `--force-with-lease` push) before exiting.
- **Resilient remote workers**: `bakery worker` retries transient transport errors (`ECONNREFUSED`, socket resets) and `502`/`503`/`504` responses with bounded backoff (~13.5s total) using the exact same idempotent `requestId`/`fence`, riding transparently through coordinator restarts while never retrying `400`/`403`/`409`.
- **Atomic macOS upgrade with rollback**: run `pnpm run upgrade:mac` on the coordinator host. It waits for any `publishing` batch in `coordination.sqlite` to drain, builds and signs the new `Bakery App.app` in a same-filesystem staging directory, verifies `codesign --verify --deep --strict`, atomically swaps the bundle, restarts loaded Bakery LaunchAgents (`com.gronxb.bakery-host`, `com.gronxb.bakery-integrate`), reopens the desktop app if it was running, and runs live HTTP healthchecks (`/worker`, `/cli-status`, `/auth`). If any post-swap check fails, it automatically rolls back to the previous signed bundle and restarts the prior services. Existing editor stdio `bakery mcp` sessions stay undisturbed until reopened.
- **Safe Windows / Linux worker upgrade with rollback**: run `pnpm run upgrade:windows -- --pool <pool.json> --url <coordinator-url>` (works on Windows x64 and Linux worker checkouts). It refuses dirty checkouts, fast-forwards `origin/main`, runs `pnpm install --frozen-lockfile` only when `pnpm-lock.yaml` changed, validates `cli/main.ts --help`, the slot pool file, and coordinator reachability without reserving live work, and automatically runs `git reset --hard <previousSha>` if any healthcheck fails.
