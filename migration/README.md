# BakeNative migration rehearsal

Only this adapter reads the legacy queue. Bakery and its MCP server use GitHub issues and native sub-issues.

Run `pnpm run dry-run <path-to-queue.json>` from the desktop checkout. On macOS, build the login helper first. The command reads GitHub and writes an atomic report outside the checkout in the Bakery Preview folder under Application Support on macOS or %LOCALAPPDATA% on Windows. No apply command is provided.

## Review order

1. Keep #351 as a temporary index. Reuse #702, #738, #1158–#1168 and #1170. Preserve their existing descriptions. A closed issue marked as not planned may still track unresolved work.
2. Review existing links first. #460 concerns CSS transitions and belongs under #1160. #532 and #970 concern text measurement and wrapping and are candidates for #1159. Check both ends are open and local, the child has no other parent, and the destination has room below the 100-child limit. Skip links that already exist.
3. Consider a new issue only for independently assignable work such as F1. Keep F1.1 and similar checks in the body. F2 and F9 need one primary parent and a cross-reference to the other area. Leave other ledger rows in their original context.
4. Compare normalized titles against open and closed issues. Manually review semantic duplicates, body and comment references, related PRs and permissions. Never publish local notes, device names, paths, private links, logs or account data.

## Replay and rollback

The local report retains source IDs, parent candidates, child numbers, check IDs and decisions. Repeated identical runs leave the file untouched. Missing keys and changed parent assignments stop the run.

Before any separately approved migration, refresh the report and capture each original node ID, parent, body, state and revision outside Git. Work one area at a time. Search for a stable source marker before creating an issue and record its returned ID immediately. Re-read both sides after linking. After a lost response, reconcile before retrying. Stop on unexpected revisions.

Retire the index only after all areas pass verification. To roll back, remove only newly added links in reverse order. Restore unchanged originals from the journal. Preserve other people's edits for review. Close newly created issues with a reason only after approval. Do not delete them.
