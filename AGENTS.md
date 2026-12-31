# Bakery

Bakery is an agent-first project manager. Its job is to help many independent workers finish the right work in the right order. A person and an MCP client looking at the same GitHub revision should be able to explain the same next step.

## Product principles

- GitHub Issues and native sub-issues own identity, scope and shared state. Pull requests, checks and the default branch supply delivery evidence. SQLite holds a per-account cache and unpublished drafts. A local draft must never authorize shared work.
- Make the next action obvious. Return stable IDs, evidence, dependencies, owner, blocking reason and the next safe step. Separate a suggestion from an exclusive claim. Reconcile stale, conflicting or missing evidence before acting.
- Run independent work in parallel. Serialize overlapping writes, exclusive devices and integration decisions. Tie verification to the exact head and base tested. Keep review, fast checks, integration, landing and post-merge verification distinct.
- Keep the scheduler independent of executors. Assignments name a capability such as verification. Only the external orchestrator maps capabilities to workers, infrastructure and billing. Keep provider names, commands and credentials out of Bakery. Prefer an existing provider capability when it supplies the required guarantee. A specific repository, ledger, editor, agent vendor or running daemon must never be a prerequisite for opening or coordinating a repository.
- Keep Bakery repository-agnostic. Bakery is built with the BakeNative UI framework (`@bake-native/core`, `@bake-native/react`), never for the `gronxb/bake-native` repository. Never hardcode a specific repository slug, owner, workflow filename, CI check name, CI annotation message, device/path heuristic, train convention, or repository-pinned auth regex into Bakery's domain, coordinator, auth helpers, CLI, MCP schemas/descriptions, or UI. Any repository-specific policy (required workflows or checks, verification gates, core/device paths, write authority opt-in) must come from explicit per-repository configuration rather than source code.
- Expose shared behavior through the same typed domain and portable stdio MCP. Keep the UI responsive from SQLite, preserve positions while syncing and render useful errors. Never put tokens, private paths or task contents in public artifacts.
- Default to inspection. Separate planning, claiming, paid dispatch and publishing. Require explicit authority for each scope, protect unrelated labels, and make retries safe. Never run two merge writers for a repository.

## Native UI

Use Tailwind utilities and BakeNative's lowercase JSX tags such as `<view>`, `<text>` and `<pressable>`. Keep the full component name for APIs without an intrinsic tag, such as `SafeAreaView`. Avoid aliases like `View as V`. BakeNative is strictly the UI framework here—never leak target-repository domain rules for `gronxb/bake-native` into UI or core code.

## Required philosophy review for every feature

The owner explicitly requests a separate, read-only philosophy-review subagent for each feature. This standing request is limited to review. Do not delegate implementation or recursively review a review. A later explicit user instruction to skip delegation takes precedence.

1. State the user outcome and one realistic failure scenario. Implement with TypeScript, pnpm and scenario-based tests.
2. Before marking the feature complete, give the reviewer this file, the original request, the relevant diff, validation evidence and limits. Ask it to trace one workflow from fresh checkout to next action, including two competing agents, stale evidence, offline behavior and retries where relevant.
3. Require a verdict with concrete file references, any blocking product or safety gaps, and the smallest useful correction. Distinguish a missing guarantee from a missing tool. Reject unnecessary infrastructure.
4. Resolve blockers, rerun the affected scenarios and request a focused recheck for material changes. Record the verdict, remaining limitations and checks in the handoff. If a reviewer cannot run, disclose that and do not claim an independent pass.

Use pnpm typecheck and pnpm test. Build affected targets. Use the owner's Simlock and temporary-file conventions. Never use github:yeet.

## Project swarms

When the user requests a GitHub project swarm, read [bakery-swarm](skills/bakery-swarm/SKILL.md) alongside the installed swarm skill. Use `bakery_swarm` to frame the wave. A request to install, review or preview the skill is not a request to launch workers.
