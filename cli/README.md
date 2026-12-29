# Bakery CLI

Plan work from a terminal or serve Bakery over MCP. Requires Node.js 24 or newer. This preview targets Apple silicon on macOS 14+ and Windows x64. The Windows runtime is experimental.

Install the release archive with `pnpm add -g ./gronxb-bakery-0.1.1.tgz`, then run `bakery --help`. If you use Bakery App, prefer **Settings → Skills, MCP & CLI → Install CLI**. Use one installation method per machine.

```sh
bakery next owner/repo
bakery swarm owner/repo --limit 4
bakery agent reviewer --via my-coordinator
bakery mcp
```

The archive excludes GitHub configuration and credentials. For authenticated use, sign in with Bakery App and set `BAKERY_CLIENT_ID_FILE` to the absolute path of that app's public GitHubClientID.txt file. The helper uses the OS credential store. The Mac helper is unsigned for distribution and has not been notarized.

See the [setup and coordination guide](https://github.com/gronxb/bakery#one-coordinator-per-repository). Plans do not start workers, approve PRs or merge changes.
