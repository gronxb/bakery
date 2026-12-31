<div align="center">

<img src="assets/desktop.png" width="76" alt="Bakery App">

# Bakery App

**Agent-first project management and direct-to-main orchestration for GitHub.**

Coordinate heterogeneous workers (macOS, Windows, and ephemeral cloud Linux VMs) from one coordinator. Triage issues, verify exact commits in parallel, and land linear batches directly onto `main`.

[Get started](#get-started) · [Direct-to-main fleet](#direct-to-main-batched-fleet) · [Run a swarm](#run-a-swarm) · [Agent queue & Fleet UI](#agent-queue) · [MCP](#mcp) · [Sync](#what-syncs)

<p>
  <img src="docs/images/mac.png" width="73%" alt="Bakery on Mac showing the open issues in bake-native">
  <img src="docs/images/iphone.png" width="22%" alt="Issue details with Markdown on iPhone">
</p>

</div>

Bakery helps a fleet of independent agents decide **what can start, what must wait, what needs verification, and what has actually landed**. Open any repository on macOS, Windows or iOS. GitHub Issues and native sub-issues own identity, scope and shared state. The native desktop UI, CLI, and portable stdio MCP server share the exact same TypeScript domain.

Imagine three issues touching `src/editor`, `src/editor/menu.ts` and `docs`. The editor and docs run in parallel while the menu waits for the editor. Completed changes batch into linear commit stacks (up to 3 normal changes, or 1 isolated `core` change), verify across the repository's configured gates (for example `review`, `linux`, `macos`, `windows`, or a single-platform `["review", "web"]`) on the exact candidate SHA, automatically bisect on failure, and advance the target branch through a single `--force-with-lease` writer with zero merge commits.

> **Safety boundary** · Browsing and planning work with read-only GitHub access. Issue editor drafts stay in local SQLite. Paid dispatch, label mutations, per-repository policies (`gates`, `requiredMainWorkflows`, `workflowLifecycle`, `statusWrite`, `priorityWrite`), and direct-to-main publishing are strictly opt-in and require explicit coordinator/policy configuration (`BAKERY_COORDINATOR`, `BAKERY_FLEET_FILE`, `BAKERY_REPO_POLICY_FILE` or `<dataDir>/policies/<owner>__<repo>.json`, `BAKERY_WRITER_REPO`). Remote workers never hold merge authority or GitHub App keys.

## The workspace

| View | What you see |
| --- | --- |
| Open | Backlog and Todo |
| Active | In Progress, Blocked and Review |
| Closed | Done, regardless of labels |
| Agent queue → Next / Fleet | Default-branch CI, speculative direct-to-main batches, configured verification gate status, throughput bottlenecks, enrolled compute slots, and open PRs |

Each top-level issue appears once. Search includes children and matches issue numbers, titles, labels and assignees. Open an issue to read Markdown, checklists, code, tables, recent comments and up to 100 direct children.

Status labels accept a `status:` prefix, spaces, hyphens and underscores. When labels disagree, Blocked takes precedence over Review, In Progress and Todo, in that order. Priorities run from P0 to P4.

Signed-in desktop users can inspect up to 20 closing PR references, review decisions, CI, queue positions and merge commit ancestry on the default branch. Missing evidence stays unknown.

## Get started

### Download a release

Get the signed macOS desktop app (`Bakery-App-0.1.3-macos-arm64.zip`) or standalone CLI tarball (`gronxb-bakery-0.1.3.tgz`) with SHA-256 checksums from [GitHub Releases](https://github.com/gronxb/bakery/releases/latest).

**Already have Bakery App?** Choose **Settings → Skills, MCP & CLI → Install CLI** on desktop. Add `~/.local/bin` (Windows `%USERPROFILE%\.local\bin`) to your `PATH` if needed. Run `bakery --help`. The installer preserves an existing command at that location.

See [CLI setup](cli/README.md) for standalone terminal installation on macOS, Windows, and Linux.

### Build from source

Install Node.js 24 and pnpm. Apple builds require an Apple silicon Mac with Xcode and Swift. For iOS, also install XcodeGen.

```sh
git clone https://github.com/gronxb/bakery.git
cd bakery
pnpm install --frozen-lockfile
```

### macOS

```sh
pnpm run build
pnpm start
```

### Windows x64

Run these commands on Windows x64 from the repository root.

```powershell
pnpm run build:windows
pnpm start
```

Remote Windows workers only need Node.js 24, pnpm and `node cli/main.ts worker` (no desktop build or local keyring required).

### Opening a repository

Configured desktop builds start with GitHub sign-in. Use **Copy code & open GitHub**, paste the code and approve Bakery. Subsequent launches reuse the OS credential store. On either desktop, enter `owner/repo` in the picker, or start directly with `pnpm start owner/repo`. Run `pnpm test` for the local suite.

### iPhone simulator

```sh
pnpm run build:ios
```

Install `dist/standalone/ios-simulator/Bakery.app` on an Apple silicon iOS Simulator. The iPhone app connects directly to GitHub. It works independently of the Mac companion.

## Direct-to-main batched fleet

Bakery supports a PR-free linear landing pipeline designed so **adding compute directly increases verified landings per day**:

```text
          Designated Coordinator (bakery host · single writer bakery integrate)
                                       │
        ┌──────────────────────────────┼──────────────────────────────┐
        ▼                              ▼                              ▼
  Persistent Tailscale peers     Ephemeral cloud Linux VMs      Local coordinator slots
  (Windows / Mac · device ID)    (SSH -R / HTTPS · token)       (127.0.0.1 · token)
        └────────────── Unified bakery_work pull loop ────────────────┘
                                       │
         Finish-First: front-batch verify → speculative verify → new builds (WIP cap)
                                       │
                                       ▼
          Batched Speculative Merge Queue (≤3 normal · core alone · parallel bisect)
                       review · linux · macos · windows (Exact SHA)
                                       │
                                       ▼
                        main (--force-with-lease · 0 merge commits)
```

### How it scales

- **Batches of ≤3, core isolated**: Independent normal candidates stack linearly (up to `maxBatchSize`, default `3`) and verify together across `review`, `linux`, `macos` and `windows`. Candidates touching `corePaths` or exclusive `devices` run alone (`1`). When the queue is quiet, the first candidate starts immediately without waiting to fill a batch.
- **Speculative parallel stacking**: The writer stages up to `pipelineDepth` (default `3`, up to `12`) batches ahead of `main` so extra compute verifies multiple batches simultaneously.
- **Automatic parallel bisection & interaction quarantine**: A failing front batch splits in half (`left` and `right`) directly on live `main` in parallel. Passing halves land immediately while only the faulty change is isolated as `blocked`. If two changes pass individually on `main` but fail together, the second is quarantined as `interaction_conflict` without ever landing an untested combination. Merge conflicts and invalidated issues block individually without head-of-line stalling clean work.
- **Unified finish-first pull loop (`bakery_work`)**: Every worker runs `bakery worker` (zero SQLite, keyring or GitHub App key imports) and calls `bakery_work({ requestId })`. The coordinator assigns the front-of-queue verification gate first, then deeper speculative checks, then independent builds subject to `maxPendingCandidates` WIP backpressure.
- **Dual authentication & fork-safe ephemeral VMs**:
  - Persistent Tailscale machines authenticate by `tailscale whois` `Node.StableID` (`--device`) and/or a per-slot bearer token.
  - Ephemeral/forked cloud Linux VMs authenticate with SHA-256 hashed per-slot bearer tokens (`Authorization: Bearer`, `timingSafeEqual`) over `https://` (`--public-host`), `ssh -R 127.0.0.1:4388:127.0.0.1:4388`, or ephemeral Tailscale. Tokens are injected at runtime (`BAKERY_WORKER_SLOT` / `BAKERY_WORKER_TOKEN` or `--token-file`) and never baked into disk snapshots.
  - Plain HTTP to non-loopback, non-Tailscale hosts is rejected. Remote workers can never call `integrate`, `slot *`, or operator `candidate withdraw`.
- **Stopped / destroyed VM recovery**: Expiry alone never steals work. After confirming a VM or worker stopped, run `bakery slot revoke OWNER/REPO SLOT --release-stopped` (or `bakery slot release OWNER/REPO SLOT --stopped`), and `bakery candidate withdraw OWNER/REPO CANDIDATE_ID --stopped` if a destroyed builder's candidate later becomes blocked.

### Coordinator & worker commands

```sh
# On the designated coordinator host (enroll multiple slots per machine with --count N; store outside checkouts with 0600)
bakery host owner/repo --port 4388 --bind both --public-host coordinator.example
(umask 077 && mkdir -p ~/.bakery && bakery slot enroll owner/repo win --cap build --cap windows --cap review --device <tailscale-stable-id> --no-token --count 4 > ~/.bakery/win-pool.json)
(umask 077 && mkdir -p ~/.bakery && bakery slot enroll owner/repo linux --cap build --cap linux --cap review --count 4 > ~/.bakery/linux-pool.json)
bakery slot list owner/repo
bakery status owner/repo

# Single designated merge writer (never run two writers for one repository)
BAKERY_WRITER_REPO=owner/repo bakery integrate owner/repo --watch

# On any worker machine: concurrent agents auto-lease distinct slots from --slot-pool (or pin one with --slot)
bakery worker --url http://<tailscale-ip>:4388/worker --slot-pool ~/.bakery/win-pool.json
BAKERY_WORKER_POOL=~/.bakery/linux-pool.json bakery worker --url https://coordinator.example/worker
```

See [docs/operations.md](docs/operations.md) for the complete fleet runbook, `BAKERY_FLEET_FILE` schema, and unattended GitHub App `"directLanding": true` configuration.

## GitHub sign-in & unattended GitHub App auth

<img src="docs/images/welcome.png" width="840" alt="Bakery desktop sign-in with an illustrated bakery storefront">

All three native apps use the same [GitHub App device flow](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app#using-the-device-flow-to-generate-a-user-access-token). A build without a Client ID opens in public mode.

1. [Register a GitHub App](https://github.com/settings/apps/new). Enable **Device Flow** and disable webhooks. Bakery needs no callback server.
2. Grant **read-only** repository access to **Issues**, **Metadata**, **Pull requests**, **Contents**, **Checks** and **Commit statuses** for browsing and planning. Enable **Issues** read/write for optional priority/stage label updates, and **Contents** read/write only if using the opt-in direct-to-main writer.
3. Install the app on your account or organization and select the repositories to share.
4. Put the app's public **Client ID** on one line in `ios/App/GitHubClientID.txt` (ignored by Git). Never put a client secret, private key or access token in this file.

```sh
printf '%s\n' 'YOUR_PUBLIC_CLIENT_ID' > ios/App/GitHubClientID.txt
pnpm run build:ios
```

5. Tokens stay in Apple Keychain or Windows Credential Manager and auto-refresh once on HTTP 401 under a shared lock without blocking on macOS Keychain dialogs.

For **24/7 unattended coordinator operation** without personal sign-in, configure an owner-only (`0700`/`0600`) directory with `app.pem` and `config.json` referenced by `BAKERY_INSTALLATION_FILE`:

```json
{"appId":1,"installationId":2,"repositoryId":3,"repo":"owner/repo","directLanding":true}
```

Omit `"directLanding"` for strictly read-only planning. With `"directLanding": true`, general API reads remain read-only while `candidate_submit` mints a short-lived `contents: read` token and `BAKERY_WRITER_REPO` `bakery integrate` mints a short-lived single-repository `contents: write` token.

## What syncs

| Data | Where it lives |
| --- | --- |
| Published issues, state, labels and relationships | GitHub. Each device downloads its own copy. |
| Previously opened details and lists | Local SQLite, available offline after the first successful load. |
| Pending edits | Local SQLite on the editing device. Desktop and local MCP share a database. |
| Coordination ledger, batches & enrolled slots | Local `coordination.sqlite` on the one designated coordinator (`0700`). Only SHA-256 token hashes are stored. |
| Sign-in | Local OS credential store (or owner-only GitHub App key on the coordinator). |

Bakery reads SQLite first and refreshes deltas incrementally. Claims, verification gates and landing decisions always require live evidence.

## Run a swarm

After [installation](#get-started), configure MCP and skills on the coordinator or worker:

```sh
pnpm mcp:setup
```

On desktop, open **Settings → Skills, MCP & CLI**. Choose **Codex**, **Claude Code**, **Antigravity**, or all available clients:

- **Bakery MCP server → Set up** registers the local stdio server through the client's CLI.
- **Bakery skill → Add** installs both bundled skills — **[bakery-triage](skills/bakery-triage/SKILL.md)** and **[bakery-swarm](skills/bakery-swarm/SKILL.md)** — without overwriting conflicting skills.

### Workflow order

1. **Triage & decompose (`bakery-triage`)**: Classify open issues, deduplicate against open PRs and closed work, split large trackers into independent leaf sub-issues, and attach a machine-readable scope block + `bakery:ready`:
   ````markdown
   ```bakery
   {"paths":["src/Editor.tsx"],"devices":[],"dependsOn":[42]}
   ```
   ````
2. **Execute & land (`bakery-swarm`)**:
   - In **Direct-to-main fleet mode**, workers loop on `bakery_work` → `bakery_candidate_submit` / `bakery_candidate_report` while `bakery integrate --watch` batches, bisects and lands verified commits directly onto `main`.
   - In **PR mode**, workers use `bakery_accept` → `bakery_submit` → `bakery_report_check` → `bakery_verify_main` under one lead calling `bakery_orchestrate`.

### Bakery CLI

The TypeScript CLI uses [Optique](https://github.com/dahlia/optique) and Node.js 24. Inspection commands print JSON; MCP mode uses stdout strictly for JSON-RPC.

```sh
bakery --help
bakery next owner/repo
bakery swarm owner/repo --limit 4
bakery status owner/repo
bakery gate owner/repo 42
bakery train owner/repo --if-approved 42 --if-approved 43
bakery host owner/repo --port 4388 --bind both
bakery worker --url http://127.0.0.1:4388/worker --slot worker-1@<uuid>
bakery slot enroll|list|revoke|release ...
bakery candidate withdraw owner/repo <candidate-id> --stopped
bakery integrate owner/repo --watch
bakery mcp
```

On Windows use `node cli/main.ts` in place of `bakery`.

## Agent queue

Open **Agent queue → Next** for default-branch CI, direct merge queue overview, active team workers, open PRs, and prioritized issue tracks.

Open **Agent queue → Fleet** on the coordinator to inspect:
- **Direct-to-main throughput & bottleneck**: landed commits, landed batches, average batch size, bisections, queued/blocked counts, per-gate (every configured gate) waiting/active/slot counts, and the current bottleneck recommendation.
- **Speculative batches**: ordered chain from `main` with `Front` / `Spec #N` / `Bisect` / `Ready to land` / `Landing` / `Stale · restage` labels, `core` badges, configured gate status pills (`✓`, `•`, `✕`, expired `!` + `Confirm stop`), and failure evidence.
- **Direct candidates & compute fleet slots**: queued/blocked/landed candidates (clickable to open issue details) and all enrolled slots with capabilities, auth mode (`device`, `token`, `device+token`), active assignments, and `Confirm stop` warnings for stale or revoked busy slots.

**Plan** previews the same scheduling logic as `bakery_swarm`. **Issues** supports dragging priority flags (P0–P4 / None) to publish confirmed priority updates on repositories with `priorityWrite: true` configured in per-repo policy (or `BAKERY_PRIORITY_REPOS`).

| GitHub label | Meaning |
| --- | --- |
| `bakery:ready` | Eligible for planning after scope and dependency checks |
| `bakery:running` · `bakery:blocked` | In progress or waiting for a decision |
| `bakery:review` · `bakery:train` | Awaiting review or integration |
| `bakery:verify` · `bakery:verified` | Awaiting or finished verification on the default branch |
| `bakery:assign:verification` | Request a capability. The orchestrator chooses the worker. |
| `bakery:manual` | Manual maintainer workflow; excludes a pull request (for example a release PR) from agent assignment |

### One coordinator per repository

1. On the designated machine, run `pnpm mcp:setup --coordinator`. Keep its local identity file on that machine.
2. Create exactly one unattached repository label with the printed `bakery:coordinator:<id>` name.
3. Set `BAKERY_COORDINATOR=owner/repo` and confirm `bakery next owner/repo` reports `local-coordinator-only`.
4. Before changing coordinators, stop workers and reconcile outstanding claims. Never run two merge writers for one repository.

## MCP

### Direct-to-main fleet & worker tools

| Tool | Use |
| --- | --- |
| `bakery_work` | Unified pull-loop step: assigns front-of-queue verification first, then speculative verification, then independent builds with WIP backpressure. |
| `bakery_candidate_status` | Inspect active speculative batches, stale checks, queued/blocked candidates, and throughput/bottleneck metrics. |
| `bakery_candidate_submit` | Hand off one linear, scoped commit built on an ancestor of the target branch (no PR). |
| `bakery_candidate_take` · `bakery_candidate_report` · `bakery_candidate_recover` | Reserve an exact-commit verification gate (`ref`, `parent`, `head`, `issues`, `scope`), report nonzero evidence, or release a lost check after stopping. |
| `bakery_candidate_withdraw` | Withdraw your own unmerged candidate after all active checks stop. |

### Planning, PR workflow & local drafts

| Tool | Use |
| --- | --- |
| `bakery_swarm` · `bakery_next` | Get a bounded set of briefs or inspect live candidates, fleet state, owners and waits. |
| `bakery_orchestrate` | Reconcile exact deliveries on the designated coordinator and return next steps. |
| `bakery_accept` · `bakery_take` · `bakery_register` · `bakery_team` | Register a worker, inspect the roster, or reserve/start an assignment. |
| `bakery_start` · `bakery_submit` · `bakery_refresh_handoff` | Start an issue, hand off a linked PR, or refresh a changed head. |
| `bakery_report_check` · `bakery_verify_main` · `bakery_wait` · `bakery_recover` | Report PR verification slices, reconcile verified delivery, wait on coordinator changes, or recover a stopped reservation. |
| `bakery_gate` · `bakery_claim_pull` · `bakery_finish_pull` | Inspect a PR gate and reserve/finish read-only PR inspections. |
| `bakery_claim` · `bakery_renew` · `bakery_release` | Manage fenced issue reservations (15-minute lease; expiry alone never frees a scope). |
| `bakery_labels` · `bakery_assign` | Preview or apply (`apply: true` + `BAKERY_LABEL_REPO`/`BAKERY_ASSIGN_REPO`) workflow labels. |
| `bakery_search` · `bakery_get` · `bakery_get_priority` · `bakery_update` · `bakery_set_priority` | Search issues/sub-issues and stage local SQLite drafts. |

## Build notes

Desktop builds use [BakeNative](https://github.com/gronxb/bake-native) 0.15.0 with native overlay title bars and Tailwind CSS v4 via PostCSS. Release macOS builds (`Bakery App.app`) bundle the native GPUI/Hermes app, local Node 24 companion, and `BakeryAuth` helper signed with an Apple Development certificate (not notarized for third-party Gatekeeper distribution). Both desktop builds use the loopback API on port `4387` which rejects browser origins and requires the app header.

The GitHub and Claude marks come from [Simple Icons](https://simpleicons.org/). Codex and Antigravity use [Lobe Icons](https://github.com/lobehub/lobe-icons) under the [MIT license](licenses/LobeHub-MIT.txt). The iOS starter is adapted from create-bake-app under [Apache-2.0](licenses/BakeNative-Apache-2.0.txt). Preserve generated third-party notices when redistributing builds, including Geist, Geist Mono, Hermes, React and marked. The Node companion uses the official MCP SDK, `@octokit/auth-app`, `@optique/core`, Zod and `@napi-rs/keyring` (MIT) on Windows.
