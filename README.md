<div align="center">

<img src="assets/desktop.png" width="76" alt="Bakery App">

# Bakery App

**A native workspace for GitHub Issues on macOS, Windows and iOS.**

Browse a repository, follow sub-issues, and keep working offline.

[Get started](#get-started) · [GitHub sign-in](#github-sign-in) · [Sync](#what-syncs) · [MCP](#mcp)

<p>
  <img src="docs/images/mac.png" width="73%" alt="Bakery on Mac showing the open issues in bake-native">
  <img src="docs/images/iphone.png" width="22%" alt="Issue details with Markdown on iPhone">
</p>

</div>

Bakery opens directly on a GitHub repository. It uses the issues, labels and parent relationships already there. You can try it with a public repository before setting up an account.

> **Preview** — GitHub access is read-only. Edits to titles and priorities stay on the device where you made them. Reconnecting never publishes a draft.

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

On either desktop, enter `owner/repo` in the picker, or start directly with `pnpm start owner/repo`. Run `pnpm test` for the local suite.

### iPhone simulator

```sh
pnpm run build:ios
```

Install `dist/standalone/ios-simulator/Bakery.app` on an Apple silicon iOS Simulator. The iPhone app connects directly to GitHub. It works independently of the Mac companion.

## GitHub sign-in

All three platforms use the same [GitHub App device flow](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app#using-the-device-flow-to-generate-a-user-access-token). A build without a Client ID opens in public mode. Public mode uses GitHub Search and supports repositories with up to 1,000 issues, subject to anonymous rate limits.

1. [Register a GitHub App](https://github.com/settings/apps/new). Choose a unique name and use this repository as the homepage. Enable **Device Flow** and disable webhooks. Bakery needs no callback server.
2. Grant **read-only** repository access to **Issues** and **Metadata**. For desktop delivery checks, also grant read-only **Pull requests**, **Contents**, **Checks** and **Commit statuses**. No write permissions are needed.
3. Install the app on your account or organization and select the repositories to share. Organization policies may require an administrator to approve the installation.
4. From the app's General page, copy the public **Client ID**. Put it on one line in the ignored file below, shared by all three builds. Never put a client secret, private key or access token in this file.

```sh
printf '%s\n' 'YOUR_PUBLIC_CLIENT_ID' > ios/App/GitHubClientID.txt
# Rebuild for iOS after changing the Client ID.
pnpm run build:ios
```

On Windows, save the same file as plain UTF-8 text in your editor.

5. Restart the desktop companion or reinstall the iOS build. Choose **Sign in with GitHub** on each device. Enter the displayed code at [github.com/login/device](https://github.com/login/device), approve access and return to Bakery. The picker lists repositories accessible to both the user and the app installation.

Tokens stay in Apple Keychain or Windows Credential Manager. Sign out from the picker to remove the local credential. Sign in again when a session expires. To revoke the app, use [GitHub settings](https://github.com/settings/apps/authorizations).

## What syncs

| Data | Where it lives |
| --- | --- |
| Published issues, state, labels and relationships | GitHub. Each device downloads its own copy. |
| Previously opened details and lists | Local SQLite, available offline after the first successful load. |
| Pending edits | Local SQLite on the editing device. The desktop app and its local MCP server share a database. |
| Sign-in | Local OS credential store. Each device authorizes separately. |

Bakery reads SQLite first. Opening a view refreshes snapshots older than one minute. The selected repository refreshes on foreground and every five minutes while active. Refresh manually for a fresh list. If a remote revision changes under a pending edit, Bakery shows both versions. Discarding the draft restores the GitHub value.

Signed-in caches are partitioned by GitHub account ID. Signing out leaves the local cache and drafts on disk. The database has no application-level encryption. Keep devices protected, especially when working with private repositories.

## MCP

Build and sign in on the desktop first. Point any stdio MCP client at the checkout using an absolute script path.

```json
{
  "mcpServers": {
    "bakery": {
      "command": "node",
      "args": ["/absolute/path/to/bakery/mcp.mjs"]
    }
  }
}
```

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

The host uses [BakeNative](https://github.com/gronxb/bake-native). The iOS starter is adapted from create-bake-app 0.13.0 under [Apache-2.0](licenses/BakeNative-Apache-2.0.txt). Preserve generated third-party notices when redistributing builds, including Geist, Geist Mono, Hermes, React and marked. The Node companion uses the official MCP SDK, Zod and @napi-rs/keyring (MIT) on Windows. Lightning CSS is a build dependency.
