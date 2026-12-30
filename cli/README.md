# Bakery CLI

Plan parallel GitHub work, coordinate heterogeneous worker fleets, run a direct-to-main batched merge queue, or serve Bakery over stdio MCP. Requires Node.js 24 or newer. Targets Apple silicon on macOS 14+, Windows x64, and Linux (remote `bakery worker`).

Install the release archive with `pnpm add -g ./gronxb-bakery-0.1.3.tgz`, then run `bakery --help`. If you use Bakery App on macOS, prefer **Settings → Skills, MCP & CLI → Install CLI**. Use one installation method per machine.

```sh
# Inspection & planning
bakery next owner/repo
bakery swarm owner/repo --limit 4
bakery status owner/repo
bakery mcp

# Coordinator host & multi-slot worker fleet (store pool files outside checkouts with 0600)
bakery host owner/repo --port 4388 --bind both
(umask 077 && mkdir -p ~/.bakery && bakery slot enroll owner/repo worker --cap build --cap linux --cap review --count 4 > ~/.bakery/pool.json)
bakery worker --url https://coordinator.example/worker --slot-pool ~/.bakery/pool.json
bakery integrate owner/repo --watch
```

The archive excludes GitHub configuration and credentials. For authenticated use on desktop, sign in with Bakery App and set `BAKERY_CLIENT_ID_FILE` to the absolute path of that app's public `GitHubClientID.txt` file, or configure an owner-only `BAKERY_INSTALLATION_FILE` for unattended GitHub App coordination. Remote `bakery worker` processes never open SQLite, local keyrings or GitHub App keys.

See the [setup and coordination guide](https://github.com/gronxb/bakery#one-coordinator-per-repository) and [operations guide](https://github.com/gronxb/bakery/blob/main/docs/operations.md). Plans do not start workers, approve PRs or merge changes without explicit coordinator authority.
