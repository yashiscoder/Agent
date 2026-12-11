---
name: token-optimizer
description: Keeps every task cheap in tokens. Use on every coding, review, planning or investigation task in this repository - search before reading, read only what is needed, no repo-wide exploration, short final reports, one concept per change.
---

# Token optimizer

Tokens are the cost of every agent run: each file read, each echoed paragraph and each extra concept is paid again by
every agent that receives it. These rules keep work focused without losing quality.

## Rules

1. **Search before reading.** Use Grep/Glob (or `rg`) to find the exact symbol or file, then read only that file or the
   needed line range. Never open whole folders "to get a feel".
2. **Read once.** Do not re-read a file you already read unless it changed since.
3. **Stay in scope.** No repo-wide exploration beyond the task. The story, plan or handoff tells you where to look.
4. **Batch independent tool calls** in one step instead of one per turn.
5. **Do not echo.** Never repeat the prompt, the plan or file contents back; refer to `path:line` instead.
6. **Test what you touched.** Run only the tests relevant to the change (the full suite only when asked or when the
   change is cross-cutting).
7. **One concept per change.** No unrequested refactors, renames, new abstractions, helpers or features. Prefer the
   existing patterns of the codebase over introducing new ones.
8. **Short final report** (at most ~12 lines): what changed, files, how it was verified, open issues.
9. **Stop when done.** No extra polishing passes, no summaries of summaries.

## Why

- Every token an agent reads is paid on every later turn of its session (the context grows).
- In multi-agent flows the story, plan and handoffs are copied to several agents: a short, precise text saves the same
  amount many times.
- Fewer concepts per change means smaller diffs, cheaper reviews and fewer fix loops.
