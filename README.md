<div align="center">

<img src="assets/desktop.png" width="76" alt="Bakery App">

# Bakery App

**Agent-first project management for GitHub.**

Coordinate many agents from one thread. Finish open PRs and run independent issues in parallel.

[Get started](#get-started) · [Run a swarm](#run-a-swarm) · [Agent queue](#agent-queue) · [MCP](#mcp) · [Sync](#what-syncs)

<p>
  <img src="docs/images/mac.png" width="73%" alt="Bakery on Mac showing the open issues in bake-native">
  <img src="docs/images/iphone.png" width="22%" alt="Issue details with Markdown on iPhone">
</p>

</div>

Bakery helps a team of agents decide **what can start, what must wait, and what has actually landed**. Open any repository on macOS, Windows or iOS. GitHub Issues and native sub-issues are the source of truth. The desktop agent queue and the stdio MCP server use the same TypeScript planner.

Imagine three issues touching `src/editor`, `src/editor/menu.ts` and `docs`. The editor and docs can run together. The menu waits for the editor. A green PR still needs review, integration and verification on the default branch.

> **Preview** · Browsing and planning work with read-only GitHub access. Issue editor drafts stay on the device. The desktop agent queue can publish a confirmed priority label change to one explicitly configured repository. Signed-in users can also change open leaf sub-issue statuses in `gronxb/bake-native`. Selecting **Done** closes the issue. Bakery never starts paid workers, approves PRs or merges changes.

## The workspace

| View | What you see |
| --- | --- |
| Open | Backlog and Todo |
| Active | In Progress, Blocked and Review |
| Closed | Done, regardless of labels |

Each top-level issue appears once. Search includes children and matches issue numbers, titles, labels and assignees. Open an issue to read Markdown, checklists, code, tables, recent comments and up to 100 direct children.

Status labels accept a `status:` prefix, spaces, hyphens and underscores. When labels disagree, Blocked takes precedence over Review, In Progress and Todo, in that order. Priorities run from P0 to P4.

Signed-in desktop users can inspect up to 20 closing PR references, review decisions, CI, queue positions and merge commit ancestry on the default branch. Missing evidence stays unknown.

## Get started

**Already have Bakery App?** Choose **Settings → Skills, MCP & CLI → Install CLI** on desktop. Add `~/.local/bin` (Windows `%USERPROFILE%\.local\bin`) to your PATH if needed. Run `bakery --help`. The installer preserves an existing command at that location.

For a separate terminal installation, get the package and SHA-256 checksum from [GitHub Releases](https://github.com/gronxb/bakery/releases/latest). See [CLI setup](cli/README.md) for installation and sign-in.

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

The Windows UI bundle builds and the device login logic has mock coverage. Native packaging, Credential Manager and launch still need verification on Windows. BakeNative’s prebuilt executable keeps its host icon. The custom ICO is for installer and Cargo source builds.

### Opening a repository

Configured desktop builds start with GitHub sign-in. Use **Copy code & open GitHub**, paste the code and approve Bakery. Subsequent launches reuse the OS credential store. On either desktop, enter `owner/repo` in the picker, or start directly with `pnpm start owner/repo`. Run `pnpm test` for the local suite.

### iPhone simulator

```sh
pnpm run build:ios
```

Install `dist/standalone/ios-simulator/Bakery.app` on an Apple silicon iOS Simulator. The iPhone app connects directly to GitHub. It works independently of the Mac companion.

## GitHub sign-in

<img src="docs/images/welcome.png" width="840" alt="Bakery desktop sign-in with an illustrated bakery storefront">

All three platforms use the same [GitHub App device flow](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app#using-the-device-flow-to-generate-a-user-access-token). A build without a Client ID opens in public mode. Public mode uses GitHub Search and supports repositories with up to 1,000 issues, subject to anonymous rate limits.

1. [Register a GitHub App](https://github.com/settings/apps/new). Choose a unique name and use this repository as the homepage. Enable **Device Flow** and disable webhooks. Bakery needs no callback server.
2. Grant **read-only** repository access to **Issues** and **Metadata**. For desktop delivery checks, also grant read-only **Pull requests**, **Contents**, **Checks** and **Commit statuses**. These permissions cover browsing and planning. Only enable Issues read and write for the optional label workflows below.
3. Install the app on your account or organization and select the repositories to share. Organization policies may require an administrator to approve the installation.
4. From the app's General page, copy the public **Client ID**. Put it on one line in the ignored file below, shared by all three builds. Never put a client secret, private key or access token in this file.

```sh
printf '%s\n' 'YOUR_PUBLIC_CLIENT_ID' > ios/App/GitHubClientID.txt
# Rebuild for iOS after changing the Client ID.
pnpm run build:ios
```

On Windows, save the same file as plain UTF-8 text in your editor.

5. Restart the desktop companion or reinstall the iOS build. Choose **Sign in with GitHub** on each device. Enter the displayed code at [github.com/login/device](https://github.com/login/device), approve access and return to Bakery. The picker lists repositories accessible to both the user and the app installation.

Tokens stay in Apple Keychain or Windows Credential Manager. Sign out in **Settings** to remove the local credential. After a GitHub API 401, Bakery refreshes the device-flow grant under a shared lock and retries the request once. Network failures and rate limits never trigger a write replay. If you signed in with an older build that discarded the refresh token, sign in again once. Revoked grants or expired refresh tokens require a new sign-in. To revoke the app, use [GitHub settings](https://github.com/settings/apps/authorizations).

## What syncs

| Data | Where it lives |
| --- | --- |
| Published issues, state, labels and relationships | GitHub. Each device downloads its own copy. |
| Previously opened details and lists | Local SQLite, available offline after the first successful load. |
| Pending edits | Local SQLite on the editing device. The desktop app and its local MCP server share a database. |
| Sign-in | Local OS credential store. Each device authorizes separately. |

Bakery reads SQLite first. Signed-in issue lists fetch changes since the last GitHub update, overlapping one second. Desktop commits changed rows atomically. iOS merges the delta into its local snapshot. A full refresh every six hours of use reconciles deletions and transfers. Claims and PR checks always require live evidence. Opening a view refreshes snapshots older than one minute. The selected repository refreshes on foreground and every five minutes while active. Refresh manually for a fresh list. If a remote revision changes under a pending edit, Bakery shows both versions. Discarding the draft restores the GitHub value.

Signed-in caches are partitioned by GitHub account ID. Signing out leaves the local cache and drafts on disk. The database has no application-level encryption. Keep devices protected, especially when working with private repositories.

## Run a swarm

After [installation](#get-started), run the following from the checkout. On macOS, run `pnpm run build:auth` first if you skipped the desktop build. Use a current Node.js 24 release with native TypeScript support.

```sh
pnpm mcp:setup
```

On desktop, open **Settings → Skills, MCP & CLI**. Choose a row, then select **Codex**, **Claude Code**, **Antigravity**, or all available clients. Checkmarks indicate existing registrations.

- **Bakery MCP server → Set up** registers the local stdio server through the selected client's CLI. For another client, copy the MCP config or use the output above.
- **Bakery skill → Add** links the bundled `bakery-swarm` skill for that client. Keep the app or checkout in place.

Start a new session and check for `bakery_swarm`. Sign in on desktop for private repositories. Registration alone grants no scheduling or GitHub write privileges.

### Bakery CLI

The TypeScript CLI uses [Optique](https://github.com/dahlia/optique) and Node.js 24. All commands use the same GitHub session and domain as the app. Inspection commands print JSON. Only the MCP protocol uses stdout in server mode.

```sh
pnpm install --frozen-lockfile
pnpm run build:cli
export PATH="$PWD/dist:$PATH"
bakery --help
bakery next owner/repo
bakery swarm owner/repo --limit 4
bakery gate owner/repo 42
bakery mcp
```

On Windows use `node cli/main.ts` in place of `bakery`. Run `pnpm mcp:setup` for the local client configuration. Start the desktop app once and sign in before querying private repositories.

For BakeNative, `bakery train gronxb/bake-native --if-approved 42 --if-approved 43` simulates independent approval of two open PRs. It reads fresh GitHub evidence and returns proposed batches, excluded PRs and each deferral reason. This preview never grants approval or merges. A label alone cannot prove who approved which commit.

Use [bakery-triage](skills/bakery-triage/SKILL.md) to review a backlog before running a swarm. It identifies existing PRs, proposes native sub-issues and keeps acceptance checks in the issue body. It works with any agent that can read Bakery MCP. Try “Triage this tracker, reuse existing issues and show the first independent wave without publishing.”

```sh
npx skills add gronxb/bakery --skill bakery-triage
```

For manual setup, install [bakery-swarm](skills/bakery-swarm/SKILL.md) alongside [pstack swarm](https://github.com/cursor/plugins/blob/main/pstack/skills/swarm/SKILL.md). For Codex on macOS, link the skill once from the checkout.

```sh
mkdir -p "${CODEX_HOME:-$HOME/.codex}/skills"
ln -s "$PWD/skills/bakery-swarm" "${CODEX_HOME:-$HOME/.codex}/skills/bakery-swarm"
```

Other clients can copy the entire skill directory into their skills folder. Start a fresh session in the target project and try this prompt.

> swarm — inspect this repository with Bakery. Use up to four read-only workers. Report the first blocker on main, independent issues and the next PR to review.

1. **Frame.** Fetch live issues, default-branch checks and PRs. Stale data produces no briefs.
2. **Fan out.** The orchestrator selects workers. Observer machines get read-only briefs. A writer needs a successful claim on the coordinator.
3. **Aggregate.** Compare evidence against the exact PR head and base. Recheck changed commits. Keep one integration writer and pause integration on unhealthy main.
4. **Report.** Show the owner, verdict, tested commits and next action for each item.

## Agent queue

Open **Agent queue → Next** to see default-branch checks, the first PRs to inspect and independent issues. **Pull requests** includes drafts, unlinked work and PRs targeting other branches. Inspect the named checks on GitHub. A failed gate can mean a train is waiting, and passing checks alone never authorize merging.

**Plan** previews the same scheduling logic as `bakery_swarm`. Pick a slot count. One lead should assign each read-only inspection once per head and target SHA, then reconcile before the next wave. Only a designated coordinator can reserve writes. **Issues** shows owners, workflow labels and reasons for waiting. Linked PRs hold their issues and overlapping scopes during planning, claim and renewal.

GitHub owns each issue's status. Use the chevron beside a parent to expand native sub-issues and see their GitHub statuses inline. Only top-level issues count toward the sidebar totals. Search lists matches individually, and the parent’s detail view includes linked sub-issues from other repositories. Only leaf issues can be reserved. **Not planned** and **Duplicate** closures do not count as completed work. Unassigned legacy issues without a declared scope do not reserve the whole repository. Open PRs hold matching paths even without a closing reference.

Any repository works without configuration. To propose work, set the native status to **Todo** when available, add `bakery:ready` to an unassigned leaf issue and include one scope block in its body.

````markdown
```bakery
{"paths":["src/Editor.tsx"],"devices":[],"dependsOn":[42]}
```
````

Use literal repository-relative files or directories. Shared paths and named devices serialize work. Issue #42 must be closed and marked `bakery:verified`. Use an empty array for no dependencies. Before a claim, Bakery checks live scope, ownership, native blockers and linked PR history again.

| GitHub label | Meaning |
| --- | --- |
| `bakery:ready` | Eligible for planning after scope and dependency checks |
| `bakery:running` · `bakery:blocked` | In progress or waiting for a decision |
| `bakery:review` · `bakery:train` | Awaiting review or integration |
| `bakery:verify` · `bakery:verified` | Awaiting or finished verification on the default branch |
| `bakery:assign:verification` | Request a capability. The orchestrator chooses the worker. |

Keep one workflow stage per issue. Conflicting stages, missing scopes and unresolved dependencies appear under **On hold**. Publishing a label never launches a worker.

### Change a priority from the desktop

To opt in, put a single `owner/repo` on one line in `data/priority-repo` in the checkout, restart the companion and sign in. This file stays out of Git. Restrict the GitHub App installation to the intended repository and grant Issues read and write.

In **Agent queue → Issues**, drag an issue’s priority flag onto P0–P4 or None, or click the flag and then the target. Review the repository, issue and change in the system dialog. Only confirmation writes to GitHub. A missing priority label is created when needed. The planner reads the new priority on refresh. Offline snapshots cannot publish.

GitHub adds and removes individual labels in separate requests. If a change stops halfway, refresh and select which of the two priorities to keep. The queue holds conflicting issues until resolved. Concurrent changes from another machine may require reconciliation. Local editor and MCP drafts remain separate.

### One coordinator per repository

Planning is available everywhere. Reservations live in SQLite on one designated machine. Route all writers through that machine. Other devices see published GitHub state and cannot see its local reservations.

1. On that machine, run `pnpm mcp:setup --coordinator`. Keep its local identity file on that machine.
2. Have a repository administrator create exactly one repository label with the printed `bakery:coordinator:<id>` name. Leave the label unattached.
3. Set `BAKERY_COORDINATOR=owner/repo` in that MCP server's environment and restart it. Confirm `bakery_next` reports `local-coordinator-only`. Missing, mismatched or multiple markers disable new claims.
4. Before changing coordinators, stop workers and reconcile outstanding claims. Never clone a coordinator database or identity to run a second writer.

### Run a team from one thread

The lead registers once with `bakery_register` using a unique name, role `verify` and capability `main`. Call `bakery_orchestrate` to reconcile deliveries and prepare the next wave. Use `bakery_swarm` for a non-writing preview. Inspect `bakery_team` for active work. Refill a slot when a worker finishes. Resolve failed checks and outstanding deliveries before opening more work. Each worker needs its own persistent identity. Generate a client configuration on the worker machine, then use the printed JSON in that worker's MCP client.

```sh
bakery agent builder
bakery agent reviewer --via my-coordinator
```

The first example runs on the coordinator. The second uses a preconfigured SSH alias on another trusted computer. SSH must already work non-interactively and find `bakery` and Node on the coordinator. All clients use the same coordinator database and signed-in GitHub account. Agent IDs identify assignments. SSH and host access control who can act. Keep credentials and the coordinator database on the host.

Existing desktop MCP clients can pass a unique `name` to `bakery_register` without generating a separate configuration. Keep one identity per connection. Register each worker with `bakery_register`. Give implementers the capabilities and device names their tasks require. Verifiers can advertise `acceptance`, `regression`, `apple`, `android` or `cross-platform`. A request to take work reserves one matching assignment for 15 minutes. The host orchestrator supplies execution, budget and permissions. Adding workers only helps while independent work remains.

A live coordinator returns `next: complete` when GitHub has zero open issues (including children) and PRs, the default branch passes, and no reservations or outstanding handoffs remain. An empty list of candidates can still mean blocked work. Inspect the [operations guide](docs/operations.md) before deploying a team.

On the BakeNative coordinator, `bakery_accept` reserves one task and starts it. Workers accept their own assignments. Bakery publishes `bakery:ready` → `bakery:running` → `bakery:review` → `bakery:verified` on eligible issues. Only native children can also move through In progress, In review and Done. A verified top-level issue still requires GitHub closure. The lead calls `bakery_orchestrate` again after handoffs and merge events. Each call runs one bounded cycle. It never spawns processes to implement tasks or grants integration rights.

## MCP

| Tool | Use |
| --- | --- |
| `bakery_swarm` · `bakery_next` | Get a bounded set of briefs or inspect candidates, owners and waits. |
| `bakery_orchestrate` | Reconcile exact deliveries on the designated coordinator and return next steps. Can publish GitHub changes. |
| `bakery_accept` | Reserve and start one assignment as the connected worker. Retry using the original request ID. |
| `bakery_team` · `bakery_register` · `bakery_take` | Inspect the roster, register a worker, or reserve one matching assignment. |
| `bakery_start` · `bakery_submit` · `bakery_refresh_handoff` | Start an issue, hand off an explicitly linked PR, or refresh a changed head as the original owner. |
| `bakery_report_check` · `bakery_verify_main` | Report one independent check or reconcile verified delivery. On eligible BakeNative sub-issues these lifecycle calls can update GitHub status through completion. |
| `bakery_wait` | Wait up to 25 seconds for coordinator changes using a `bakery_team` cursor. Refresh live GitHub state before acting. |
| `bakery_recover` | Recover a stopped assignment after a lost response with its original request ID and worker identity. |
| `bakery_gate` | Inspect reviews, checks and delivery evidence for a PR. No merge authority. |
| `bakery_claim_pull` · `bakery_finish_pull` | Reserve one inspection on the designated coordinator. Report a blocker or inspection evidence for the exact head and target after the worker stops. This never approves a PR. |
| `bakery_claim` | Send the issue number, repository, exact scope and revision from the brief, an owner and a new UUID requestId. Retry a lost initial response with the same inputs. |
| `bakery_renew` · `bakery_release` | Renew before 15 minutes and keep the new fence. Release only after confirming the worker stopped. Expiry alone never frees a scope. |
| `bakery_labels` · `bakery_assign` | Preview missing workflow labels or a capability request. |

Label creation and assignment each require explicit `apply: true`, sign-in, GitHub App Issues write access and the matching server variable (`BAKERY_LABEL_REPO` or `BAKERY_ASSIGN_REPO`) set to the exact repository. Leave both unset for read-only operation.

### Issues and local drafts

| Tool | Use |
| --- | --- |
| `bakery_search` | List roots or search all issues by query and optional group. |
| `bakery_get` | Read an issue, children, recent evidence and available delivery checks. |
| `bakery_get_priority` | Read priority and revision. |
| `bakery_update` | Stage a local title or priority change. |
| `bakery_set_priority` | Stage a local P0–P4 priority, or clear it with null. |

Reads accept `refresh: true` to wait for GitHub. For edits, first call `bakery_get`, then pass `repo`, `number`, the returned `version` (or initial `revision`) and a `patch` such as `{"priority":"P1"}`. Stale versions are rejected. Reload to see edits from another process.

## Build notes

The macOS preview is ad hoc signed. Both desktop builds need the local companion launched by `pnpm start`. Its loopback API on port 4387 rejects browser origins but trusts local processes with the app header. Run it on a trusted single-user computer. The iOS build targets a simulator.

The TSX views use Tailwind CSS v4 via PostCSS. BakeNative compiles the utilities during each build. Add complete class names in `src/*.tsx` and shared tokens in [src/styles.css](src/styles.css). The native theme uses a 4 px spacing unit and skips browser Preflight. Markdown selection, animations and shared component states keep their native CSS rules.

The GitHub and Claude marks come from [Simple Icons](https://simpleicons.org/). Codex and Antigravity use [Lobe Icons](https://github.com/lobehub/lobe-icons) under the [MIT license](licenses/LobeHub-MIT.txt). The host uses [BakeNative](https://github.com/gronxb/bake-native). The iOS starter is adapted from create-bake-app 0.13.0 under [Apache-2.0](licenses/BakeNative-Apache-2.0.txt). Preserve generated third-party notices when redistributing builds, including Geist, Geist Mono, Hermes, React and marked. The Node companion uses the official MCP SDK, Zod and @napi-rs/keyring (MIT) on Windows. Lightning CSS is a build dependency.
