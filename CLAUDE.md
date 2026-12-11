# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A reusable GitHub Actions workflow, `.github/workflows/review.yml`. Every enrolled poweruserz repository calls it from its own `.github/workflows/ai-review.yml`, which is a copy of `caller.yml`. Each pull request head is reviewed by Codex (an external app, configured outside this repository) and by Claude (run by this workflow). A coordinator then sets the commit status `ai-review`, which the Claude Code session that opened the pull request merges on.

`README.md` is the design document: it gives the reason, and often the measurement, behind each decision, and the meaning of each status. Read the relevant part before changing behavior.

There is no `package.json` and no dependency: workflow YAML, bash, and the Node 24 standard library.

## Commands

```sh
node --test                                   # everything
node --test test/coordinator.test.mjs         # one file
node --test --test-name-pattern="both clean on the head" test/coordinator.test.mjs   # one test
```

- Give the file along with `--test-name-pattern`. Without it, every file that has no matching test is counted as a passing test.
- `test/diff-step.test.mjs` runs the step's bash for real: it needs `bash` on PATH (Git Bash works on Windows) and git 2.40 or newer, for `--attr-source`.
- `.github/workflows/test.yml` runs them on every pull request and on a push to `main`, but no ruleset requires that check, so still run them before every push.

Two scripts act on GitHub for real and have no dry run. Both need `gh` signed in as the owner.

- `CLAUDE_TOKEN_FILE=<file> scripts/enrol.sh <repo>` enrols a repository, or brings its caller up to date: the secret, a runner for a private repository (through `wsl -e ssh dreamfyre`), the caller pull request, and the ruleset `scripts/ruleset.json`. Each step is skipped when it is already done.
- `scripts/recheck.sh <repo> <pr>` re-runs the coordinator job on the pull request's head. Nothing else wakes the coordinator after a ruling.

`node scripts/review-outcomes.mjs [account] [since] [--list]` only reads. It counts what became of Claude's findings in real pull requests (acted on, rejected, dropped, left open), which is what a gate model is judged by next to the 8-bug benchmark; the README holds the last count. With `--list` it names private repositories, so that output stays off public pages.

## Upkeep

The owner handed these two to the session on 2026-11-12. When you work here, check whether one is due.

- Dependabot's bump of the Claude action. Dependabot proposes a release once it is 3 days old and keeps one pull request open for the newest. That pull request gets no `ai-review` status, so it could only merge with a bypass, and a bypass is not the way. Read what the release changed (`gh api repos/anthropics/claude-code-action/compare/<old sha>...<new sha>`), put the same change (the two `uses:` lines in `review.yml`) on a branch of your own, point a canary pull request in the owner's private test repository at that branch and check that the review gives a verdict from the gate model and finds the planted bugs, then open a pull request here, which is reviewed and merged like any other. Dependabot closes its own once the pin has moved.
- The count of what became of Claude's findings. A few weeks after a change of gate model, run `node scripts/review-outcomes.mjs <account> <the day after the change>` and put the numbers next to the last ones in the README.

## Where a change lands

- Callers use `review.yml@main`, so a merge to `main` is live in every enrolled repository at once, with their secrets. Merging is the deploy. Treat `main` as production.
- This repository is enrolled too. A pull request here that edits `review.yml` is reviewed by the `review.yml` on `main`, not by its own version, so the tests are the only check of the new logic before it is live.
- A job that is re-run (`recheck.sh`, `gh run rerun`) uses `review.yml` as it was when that run first started.
- `issue_comment` events run a workflow from the default branch only.
- The repository is public, and so are its run logs. `scripts/nudge-codex.mjs` prints nothing that names a private repository (see `line()`); keep new log output that way.

## Architecture

### All logic is inline in `review.yml`

A job of a reusable workflow checks out the caller's pull request, not this repository, so it cannot load a file from here. That is why the step scripts live in the YAML and why `scripts/search-mcp.mjs` is pasted into a heredoc. Do not move step logic into a file that the job would have to fetch.

### Three jobs, split by what their token can do

| Job | Does | Token |
| --- | --- | --- |
| `claude` | writes the review inputs, runs the model, extracts the verdict | read-only; the only job with `CLAUDE_CODE_OAUTH_TOKEN` |
| `post` | creates or updates the "Claude review" comment | can comment; no model |
| `coordinate` | reads the comments and review threads, sets `ai-review` | can set statuses; no model |

The model reads untrusted code, so the job it runs in can write nothing. The steps of `claude`, by `id`:

1. `context` writes `.ai-review.context`: the pull request text, the previous Claude review, the owner's rulings, and the diff since that review. When that review read its whole diff and its commit is an ancestor of the head, it outputs `since` (only when the branch did not merge its base since: same merge base with the base before and after) instead of putting in the diff since, and the `diff` step diffs from there, and `previous`, that review's finding lines (none when the owner ruled on that commit). It runs before `diff` removes the symlinks, so it deletes its own file before writing it, and writes with `wx`.
2. `diff` (bash) writes `.ai-review.diff` (against the base, or from `since`), `.ai-review.skipped.diff` (lockfiles, generated files, clipped files) and `.ai-review.rules` (the `AGENTS.md` files of the base commit, so a pull request cannot rewrite its own rules). A diff past 40,000 bytes continues in `.ai-review.diff.2`, `.3` and so on, each small enough for one Read. The step also picks the reviewer by that size (outputs `model` and `effort`): Opus 5.5 at xhigh effort for every diff since 2026-12-10, when Mythos 5.2's usage ran out (before that, Mythos 5.2 at medium effort for a diff in one part); a diff in several parts also gets subagents.
3. `search` writes the embedded MCP server (grep and glob through git, no shell) and the definition of `reviewer`, the one subagent type (output `agents`).
4. `claude` runs the review with Read, grep and glob only. A diff in several parts also gets the Agent tool, to hand areas of it to `reviewer` subagents that hold the same three tools and cannot start subagents of their own.
5. `session` and `wrapup` resume the same session with tools off when it ran out of turns or budget, or wrapped the verdict in other text.
6. `result` checks the execution record (the model the `diff` step picked on every answer, a subagent's included; search server connected; no Read outside the workspace, by the session or a subagent; no call for a subagent other than a plain `reviewer`; answer shape; every line of the diff returned by a Read of the session itself, which is one whose call and result both carry `parent_tool_use_id: null`), anchors each finding to its quoted line, carries over findings that a resumed answer dropped and, on a narrowed review, each previous finding it did not repeat and no hunk of the diff since covers, and scrubs credentials. Its outputs are `verdict` (`clean`, `findings` or `unavailable`), `text` and `reason`.

### State is comments and statuses

No run hands state to the next one. Each job reads the pull request afresh, and these markers are the protocol. Each is trusted from one author only.

| Marker | Written by | Read by |
| --- | --- | --- |
| `<!-- ai-review:claude sha=… verdict=… bases=… -->` | `post`, as `github-actions[bot]` | `coordinate`, `context` |
| `codex-review-state:v1 {json} -->` | Codex, as `chatgpt-codex-connector[bot]`, in its one summary comment | `coordinate`, `nudge-codex.mjs` |
| `<!-- ai-review:ruled sha=<full head SHA> -->` | the repository owner, after rejecting findings | `coordinate`, `context` |
| `<!-- aifix sha=… round=… -->` | the `CODEX_TRIGGER_PAT` account (`codex-fixes` only) | `coordinate` |

`codex-fixes` is off in every repository because Codex cannot push fixes (see the README). Its code and tests stay.

### Fail closed

The Claude review is the security gate. Anything unknown must end as `error` or `failure`, never `success`: no verdict, an answer from another model, a search server that did not start, an answer outside the two permitted shapes, changed files the model did not read, a diff line no Read of the session itself returned, a Read outside the checkout, a call for any subagent but `reviewer` or for one with `isolation`, a Read that is not marked as the session's own. The extraction may move or mark a finding, and never drops one. Keep that direction in any change to the `result` and `decide` steps.

## Tests

`stepScript(id, …params)` and `stepRun(id)` cut the `script: |` or `run: |` block of the step with that `id:` out of `review.yml` and run it against fakes, so the tested code is the production code.

- A tested step keeps its `id:` within the 12 lines above its `script: |` or `run: |` line.
- A `github-script` step uses only what its `stepScript` call passes in (`github`, `context`, `core`, `exec`, `require`, depending on the step). A new global, or a `require` that the fake does not serve, fails the test.
- `run()` in `test/coordinator.test.mjs` defaults to `codexFixes: 'true'`. Pass `codexFixes: 'false'` to test the path that production takes.
- `test/workflow-security.test.mjs` quotes source text: the action pins (a commit each; `.github/dependabot.yml` proposes the Claude action's new releases), the job list, the `claude` job's permissions, the tool flags, the whole deny list (Read paths and subagent types), the line that picks the reviewer by size, and the logins the coordinator trusts. Changing one of those lines means changing the test on purpose, in the same commit.

Steps by test file: `decide`, `session`, `result` and `post` in `coordinator.test.mjs`; `context` in `context-step.test.mjs`; `diff`, and the subagent definition of `search`, in `diff-step.test.mjs`. The counting rules of `scripts/review-outcomes.mjs` are in `review-outcomes.test.mjs`.

## What changes together

A test keeps these in step:

- `scripts/search-mcp.mjs` and its copy in the `search` step's heredoc, which is indented 10 spaces. Edit the script, then paste it into the heredoc.
- The answer shape check (`shaped`) in the `session` step and in the `result` step.

Nothing but you keeps these in step:

- The narrowed carry-over and what it reads: the `scrub` in `result`, which `context` undoes for `previous` and the carry-over for the answer (a zero-width space after `@`, `&lt;!--`), and whose PEM rule makes `context` not narrow (`[redacted]` can stand for lost finding lines); the continuation line the `diff` step's splitter writes, which `result` follows across parts; and `.ai-review.skipped.diff`, where a clipped file's tail is, whose hunks clear a finding only as far as the session read them.
- The finding line format in the prompt, and the code that parses it: `shaped`, `anchor` and both carry-overs in `result` (the narrowed one matches a finding's file and words, its line first, one answer line for one previous finding), which splits a finding on spaces to find its path, and `scripts/review-outcomes.mjs`, which reads findings back from the posted comment.
- The names of the diff files (`.ai-review.diff`, then `.ai-review.diff.2` and up): the `diff` step that writes them, the prompt that names them, and the read check in `result`.
- The comment layout that `post` builds (marker, heading, commit line, blank line, fenced text), which `context` and `decide` read back by position.
- The noise list (lockfiles, minified, vendored, generated): the `noise=(…)` array in the `diff` step, and `NOISE` in `search-mcp.mjs` and in its embedded copy.
- `caller.yml` and `.github/workflows/ai-review.yml`, which are identical copies. A caller change reaches the other repositories only when `enrol.sh` is run for each.
- The `codex-review-state:v1` parsing in the `decide` step and in `scripts/nudge-codex.mjs`.
- The status descriptions. `nudge-codex.mjs` matches `waiting for Codex` at the start, and sessions act on the wording.
- The two reviewers and the size rule: the `if [ "$parts" -gt 1 ]` line of the `diff` step (the only place a model is named; `MODEL` in the `result` step follows it), the tests that quote it (`test/diff-step.test.mjs`, `test/workflow-security.test.mjs`), the pull request text in `scripts/enrol.sh`, and the README. `GATE` in `test/coordinator.test.mjs` is only the name its fakes use.
- What a subagent may do: the `--tools` and `--disallowedTools` lines and the three `CLAUDE_CODE_…` subagent variables of the `claude` job, the `reviewer` definition in the `search` step, the prompt paragraph that tells the session how to use it, and the checks in `result` (its Reads count for the workspace check, not for the diff).
- When a review counts as having read its whole diff: the `narrow` test in `context` (`Not reviewed: none`, no ` — not reviewed: ` finding) and the formats the `result` step writes for unread files.
- A behavior change, its comment in `review.yml`, and its paragraph in `README.md`.
