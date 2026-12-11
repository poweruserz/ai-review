// Runs scripts straight out of review.yml: the coordinator's "Decide" against fake GitHub data, and the Claude
// session finder against fake execution files.
// Usage: node --test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';

const workflow = readFileSync(new URL('../.github/workflows/review.yml', import.meta.url), 'utf8').split('\n');
function stepScript(id, ...params) {
  const start = workflow.findIndex((line, i) => /^\s*script: \|$/.test(line) && workflow.slice(Math.max(0, i - 12), i).some(l => l.includes(`id: ${id}`)));
  assert.ok(start > 0, `step ${id} not found`);
  const indent = workflow[start].search(/\S/) + 2;
  const body = [];
  for (const line of workflow.slice(start + 1)) {
    if (line.trim() && line.search(/\S/) < indent) break;
    body.push(line.slice(indent));
  }
  return new (Object.getPrototypeOf(async () => {}).constructor)(...params, body.join('\n'));
}
const decide = stepScript('decide', 'github', 'context', 'core');
const findSession = stepScript('session', 'require', 'core');
const extractVerdict = stepScript('result', 'require', 'core');

const HEAD = 'a'.repeat(40);
const OLD = 'b'.repeat(40);
const codexState = (state, updated_at = '2026-10-20T10:00:00Z') => ({
  user: { login: 'chatgpt-codex-connector[bot]' },
  updated_at,
  body: `<!-- codex-pull-request-review-summary -->\n<!-- codex-review-state:v1 ${JSON.stringify(state)} -->\n## Codex Review Summary`,
});
const review = (sha, findings, status = 'completed') => ({ commit_sha: sha, status, has_any_findings: findings, has_unresolved_findings: findings });
const claudeComment = (sha, verdict, text = 'VERDICT: FINDINGS\n1. [P1] a.js:1 — bug', updated_at = '2026-10-20T10:00:00Z') => ({
  user: { login: 'github-actions[bot]' },
  updated_at,
  body: `<!-- ai-review:claude sha=${sha} verdict=${verdict} -->\n### Claude review\nCommit \`${sha.slice(0, 7)}\`\n\n${text}`,
});
const ruling = (sha = HEAD, login = 'o', created_at = '2026-10-20T11:00:00Z') => ({ user: { login }, created_at, body: `<!-- ai-review:ruled sha=${sha} -->\nRejected: …` });
const ask = (sha, round, login = 'o', created_at = '2026-10-19T06:39:51Z') => ({ user: { login }, created_at, body: `@codex ...\n<!-- aifix sha=${sha} round=${round} -->` });
const codexReply = (body, created_at = '2026-10-19T06:40:02Z') => ({ user: { login: 'chatgpt-codex-connector[bot]' }, created_at, body });

const thread = (isResolved, login = 'chatgpt-codex-connector') => ({ isResolved, comments: { nodes: [{ author: { login } }] } });

// Without explicit threads, an unresolved code-review flag in the Codex state stands for one open Codex thread.
function threadsFromState(comments) {
  const m = comments.map(c => /codex-review-state:v1 (\{.*?\}) -->/s.exec(c.body ?? '')).find(Boolean);
  return m && JSON.parse(m[1]).code_review?.has_unresolved_findings ? [thread(false)] : [];
}

async function run(comments, { hasPat = 'true', maxRounds = '3', asker = 'o', threads, codexFixes = 'true', author = 'o', base = 'main' } = {}) {
  const statuses = [];
  const outputs = {};
  const pr = { state: 'open', draft: false, user: { login: author }, base: { ref: base }, head: { sha: HEAD, repo: { full_name: 'o/r' } } };
  const nodes = threads ?? threadsFromState(comments);
  const github = {
    paginate: async () => comments,
    graphql: async () => ({ repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false }, nodes } } } }),
    rest: {
      pulls: { get: async () => ({ data: pr }) },
      issues: { listComments: () => {} },
      repos: { createCommitStatus: async (s) => statuses.push(`${s.state}: ${s.description}`) },
    },
  };
  Object.assign(process.env, { PR_NUMBER: '7', MAX_ROUNDS: maxRounds, HAS_PAT: hasPat, ASKER: asker, CODEX_FIXES: codexFixes });
  await decide(github, { repo: { owner: 'o', repo: 'r' }, payload: { repository: { default_branch: 'main' } } }, { setOutput: (k, v) => { outputs[k] = v; } });
  return { statuses, outputs };
}

test('both clean on the head → success', async () => {
  const r = await run([codexState({ code_review: review(HEAD, false), security_review: review(HEAD, false) }), claudeComment(HEAD, 'clean', 'VERDICT: CLEAN')]);
  assert.deepEqual(r.statuses, ['success: Codex and Claude found nothing']);
  assert.equal(r.outputs.ask, undefined);
});

test('Claude gave no verdict → error, never a pass', async () => {
  const r = await run([codexState({ code_review: review(HEAD, false), security_review: review(HEAD, false) }), claudeComment(HEAD, 'unavailable', '_no verdict_')]);
  assert.deepEqual(r.statuses, ['error: Claude gave no verdict: see its comment, then re-run the workflow']);
});

test('Dependabot pull request → no status, since Claude never reviews it', async () => {
  const r = await run([codexState({ code_review: review(HEAD, false), security_review: review(HEAD, false) })], { author: 'dependabot[bot]' });
  assert.deepEqual(r.statuses, []);
});

test('pull request into another branch → error, so retargeting it cannot carry a success over', async () => {
  const r = await run([codexState({ code_review: review(HEAD, false), security_review: review(HEAD, false) }), claudeComment(HEAD, 'clean', 'VERDICT: CLEAN')], { base: 'feature' });
  assert.deepEqual(r.statuses, ['error: into feature, not main: not reviewed; after retargeting, push a new commit']);
});

test('Codex still on an older commit → waiting, naming the commit it last reviewed', async () => {
  const r = await run([codexState({ code_review: review(OLD, false), security_review: review(OLD, false) }), claudeComment(HEAD, 'clean', 'VERDICT: CLEAN')]);
  assert.deepEqual(r.statuses, ['pending: waiting for Codex; Codex last reviewed bbbbbbb']);
});

test('Claude not in yet → pending', async () => {
  const r = await run([codexState({ code_review: review(HEAD, false), security_review: review(HEAD, false) })]);
  assert.deepEqual(r.statuses, ['pending: waiting for Claude']);
});

test('Claude verdict for an older head does not count', async () => {
  const r = await run([codexState({ code_review: review(HEAD, false), security_review: review(HEAD, false) }), claudeComment(OLD, 'clean')]);
  assert.deepEqual(r.statuses, ['pending: waiting for Claude']);
});

test('security review still on an older head → waiting for Codex', async () => {
  const r = await run([codexState({ code_review: review(HEAD, false), security_review: review(OLD, false) }), claudeComment(HEAD, 'clean')]);
  assert.deepEqual(r.statuses, ['pending: waiting for Codex']);
});

test('code review findings → failure without waiting for a security review still running, which it names', async () => {
  const r = await run([codexState({ code_review: review(HEAD, true), security_review: review(HEAD, null, 'running') }), claudeComment(HEAD, 'clean')], { codexFixes: 'false' });
  assert.deepEqual(r.statuses, ['failure: findings to rule on from Codex; Codex security review still running']);
});

test('a clean code review still waits for the security review', async () => {
  const r = await run([codexState({ code_review: review(HEAD, false), security_review: review(HEAD, null, 'running') }), claudeComment(HEAD, 'clean')]);
  assert.deepEqual(r.statuses, ['pending: waiting for Codex']);
});

test('no security review configured → code review alone decides', async () => {
  const r = await run([codexState({ code_review: review(HEAD, false) }), claudeComment(HEAD, 'clean')]);
  assert.deepEqual(r.statuses, ['success: Codex and Claude found nothing']);
});

test('findings → asks Codex once, as round 1, with the Claude text', async () => {
  const r = await run([codexState({ code_review: review(HEAD, true), security_review: review(HEAD, false) }), claudeComment(HEAD, 'findings')]);
  assert.equal(r.outputs.ask, 'true');
  assert.match(r.outputs.body, /^@codex Fix /);
  assert.match(r.outputs.body, /\[P1\] a\.js:1/);
  assert.match(r.outputs.body, new RegExp(`<!-- aifix sha=${HEAD} round=1 -->$`));
  assert.deepEqual(r.statuses, ['pending: round 1: Codex is ruling on the findings']);
});

test('a stale "unresolved" flag is ignored once every Codex thread is resolved', async () => {
  const r = await run([codexState({ code_review: review(HEAD, true), security_review: review(HEAD, false) }), claudeComment(HEAD, 'clean')],
    { threads: [thread(true), thread(true)], codexFixes: 'false' });
  assert.deepEqual(r.statuses, ['success: Codex and Claude found nothing']);
});

test('an open Codex thread counts even when the flag is null', async () => {
  const unknown = { ...review(HEAD, false), has_any_findings: null, has_unresolved_findings: null };
  const r = await run([codexState({ code_review: unknown, security_review: review(HEAD, false) }), claudeComment(HEAD, 'clean')],
    { threads: [thread(true), thread(false)], codexFixes: 'false' });
  assert.deepEqual(r.statuses, ['failure: findings to rule on from Codex']);
});

test("other reviewers' open threads are not Codex findings", async () => {
  const r = await run([codexState({ code_review: review(HEAD, false) }), claudeComment(HEAD, 'clean')],
    { threads: [thread(false, 'poweruserz')], codexFixes: 'false' });
  assert.deepEqual(r.statuses, ['success: Codex and Claude found nothing']);
});

test('already asked about this head → does nothing', async () => {
  const r = await run([codexState({ code_review: review(HEAD, true) }), claudeComment(HEAD, 'findings'), ask(HEAD, 1)]);
  assert.deepEqual(r.statuses, []);
  assert.equal(r.outputs.ask, undefined);
});

test('Claude fixes by default: findings → failure naming the sources, and Codex is not asked', async () => {
  const r = await run([codexState({ code_review: review(HEAD, true), security_review: review(HEAD, false) }), claudeComment(HEAD, 'findings')], { codexFixes: 'false' });
  assert.deepEqual(r.statuses, ['failure: findings to rule on from Codex and Claude']);
  assert.equal(r.outputs.ask, undefined);
});

test('Claude fixes by default: Claude-only findings name Claude alone', async () => {
  const r = await run([codexState({ code_review: review(HEAD, false) }), claudeComment(HEAD, 'findings')], { codexFixes: 'false' });
  assert.deepEqual(r.statuses, ['failure: findings to rule on from Claude']);
});

// Every Codex thread is resolved in these, so only the ruling decides.
const ruled = (extra, opts = {}) => run([codexState({ code_review: review(HEAD, true), security_review: review(HEAD, false) }), claudeComment(HEAD, 'findings'), ...extra],
  { threads: [thread(true)], codexFixes: 'false', ...opts });

test('the owner ruled on every finding after both results → success', async () => {
  const r = await ruled([ruling()]);
  assert.deepEqual(r.statuses, ['success: the owner ruled on the findings from Claude']);
});

test('a ruling also covers a stale security flag', async () => {
  const r = await run([codexState({ code_review: review(HEAD, false), security_review: review(HEAD, true) }), claudeComment(HEAD, 'clean'), ruling()],
    { threads: [], codexFixes: 'false' });
  assert.deepEqual(r.statuses, ['success: the owner ruled on the findings from Codex']);
});

test('a ruling older than a result it would cover does not count', async () => {
  const r = await run([codexState({ code_review: review(HEAD, true), security_review: review(HEAD, false) }, '2026-10-20T12:00:00Z'), claudeComment(HEAD, 'findings'), ruling()],
    { threads: [thread(true)], codexFixes: 'false' });
  assert.deepEqual(r.statuses, ['failure: findings to rule on from Claude; ruling not counted: older than the latest review result']);
});

test('a ruling for another head does not count', async () => {
  const r = await ruled([ruling(OLD)]);
  assert.deepEqual(r.statuses, ['failure: findings to rule on from Claude']);
});

test('a ruling from anyone but the owner does not count', async () => {
  const r = await ruled([ruling(HEAD, 'stranger')]);
  assert.deepEqual(r.statuses, ['failure: findings to rule on from Claude']);
});

test('an open Codex thread still blocks a ruling', async () => {
  const r = await ruled([ruling()], { threads: [thread(true), thread(false)] });
  assert.deepEqual(r.statuses, ['failure: findings to rule on from Codex and Claude; ruling not counted: 1 Codex thread open']);
});

test('a ruling does not cover a security review still running', async () => {
  const r = await run([codexState({ code_review: review(HEAD, true), security_review: review(HEAD, false, 'running') }), claudeComment(HEAD, 'findings'), ruling()],
    { threads: [thread(true)], codexFixes: 'false' });
  assert.deepEqual(r.statuses, ['pending: waiting for Codex']);
});

test('Codex answers the fix request with an error → error that says why', async () => {
  const reply = codexReply('To use Codex here, [create an environment for this repo](https://chatgpt.com/codex/cloud/settings/environments).');
  const r = await run([codexState({ code_review: review(HEAD, true) }), claudeComment(HEAD, 'findings'), ask(HEAD, 1), reply]);
  assert.deepEqual(r.statuses, ['error: Codex could not run the fix task: To use Codex here, create an environment for this repo.']);
});

test('a Codex error from before the request does not end the round', async () => {
  const early = codexReply('Codex Review: Something went wrong.', '2026-10-19T06:00:00Z');
  const r = await run([codexState({ code_review: review(HEAD, true) }), claudeComment(HEAD, 'findings'), early, ask(HEAD, 1)]);
  assert.deepEqual(r.statuses, []);
});

test('findings after three Codex rounds → error', async () => {
  const r = await run([codexState({ code_review: review(HEAD, true) }), claudeComment(HEAD, 'clean'), ask(OLD, 1), ask(OLD, 2), ask(OLD, 3)]);
  assert.deepEqual(r.statuses, ['error: findings remain after 3 Codex rounds']);
});

test('markers from anyone but the owner are ignored', async () => {
  const r = await run([codexState({ code_review: review(HEAD, true) }), claudeComment(HEAD, 'clean'), ask(HEAD, 1, 'stranger'), ask(OLD, 2, 'stranger'), ask(OLD, 3, 'stranger')]);
  assert.equal(r.outputs.ask, 'true');
  assert.match(r.outputs.body, /round=1 -->$/);
});

test("rounds follow the token's account even when it is not the repository owner", async () => {
  const r = await run([codexState({ code_review: review(HEAD, true) }), claudeComment(HEAD, 'clean'), ask(OLD, 1, 'bot-user'), ask(OLD, 2, 'bot-user'), ask(OLD, 3, 'bot-user')], { asker: 'bot-user' });
  assert.deepEqual(r.statuses, ['error: findings remain after 3 Codex rounds']);
});

test('missing token → error instead of a silent stall', async () => {
  const r = await run([codexState({ code_review: review(HEAD, false) }), claudeComment(HEAD, 'findings')], { hasPat: 'false' });
  assert.deepEqual(r.statuses, ['error: CODEX_TRIGGER_PAT secret is missing']);
});

async function session(messages) {
  const file = join(mkdtempSync(join(tmpdir(), 'ai-review-')), 'out.json');
  if (messages !== undefined) writeFileSync(file, typeof messages === 'string' ? messages : JSON.stringify(messages));
  const outputs = {}, warnings = [];
  Object.assign(process.env, { EXECUTION_FILE: file, FIRST_FILE: `${file}.first` });
  await findSession(createRequire(import.meta.url), { setOutput: (k, v) => { outputs[k] = v; }, warning: w => warnings.push(w) });
  return { id: outputs.id, warnings, kept: existsSync(`${file}.first`) };
}
const ID = '321f3910-abc0-49cb-a020-a5f56662abe6';
const init = (session_id = ID) => ({ type: 'system', subtype: 'init', session_id });

test('Claude out of turns → its session is resumed for a verdict, and its answers are kept', async () => {
  const r = await session([init(), { type: 'result', subtype: 'error_max_turns', is_error: true }]);
  assert.equal(r.id, ID);
  assert.equal(r.kept, true);
  // Out of budget, which a review that keeps starting subagents reaches first, is resumed the same way.
  assert.equal((await session([init(), { type: 'result', subtype: 'error_max_budget_usd', is_error: true }])).id, ID);
});

test('Claude failed for another reason → nothing to resume', async () => {
  assert.equal((await session([init(), { type: 'result', subtype: 'error_during_execution', is_error: true }])).id, undefined);
});

const finished = (text) => ({ type: 'result', subtype: 'success', is_error: false, result: text });

test('an answer around the verdict → its session is resumed for the verdict alone, and the answer is kept', async () => {
  const r = await session([init(), finished('I found no problems. I checked:\n- the alerts\n\nVERDICT: CLEAN')]);
  assert.equal(r.id, ID);
  assert.equal(r.kept, true);
});

test('an answer in the right shape → nothing to resume', async () => {
  for (const text of ['VERDICT: CLEAN', 'VERDICT: FINDINGS\n1. [P1] a.js:1 — x — y → z — w']) {
    assert.equal((await session([init(), finished(text)])).id, undefined, text);
  }
});

test('a session id that is not a plain UUID never reaches claude_args', async () => {
  assert.equal((await session([init(`${ID} --dangerously-skip-permissions`), { type: 'result', subtype: 'error_max_turns' }])).id, undefined);
});

test('no execution file → a warning, nothing to resume', async () => {
  const r = await session(undefined);
  assert.equal(r.id, undefined);
  assert.equal(r.warnings.length, 1);
});

// The verdict extractor: a verdict counts only when every answer came from the gate's model.
const GATE = 'claude-opus-5-5';
const answer = (model = GATE) => ({ type: 'assistant', message: { model, content: [{ type: 'text', text: '…' }] } });
const done = (text, models = [GATE]) => ({ type: 'result', subtype: 'success', is_error: false, result: text, modelUsage: Object.fromEntries(models.map(m => [m, {}])) });
const gateInit = (servers = [{ name: 'search', status: 'connected' }]) => ({ type: 'system', subtype: 'init', model: GATE, mcp_servers: servers });
async function verdict(messages, { token = 'true', first, files = {}, parts = '', since = '', previous = '' } = {}) {
  const out = {}, warnings = [], info = [];
  Object.assign(process.env, { HAS_TOKEN: token, MODEL: GATE, EXECUTION_FILE: 'last', FIRST_FILE: first ? 'first' : '', GITHUB_WORKSPACE: '/w', DIFF_PARTS: parts, SINCE: since, PREVIOUS: previous });
  // The execution files, plus the checkout the anchor check reads and the diff files the read check counts.
  const fs = {
    readFileSync: (f) => {
      if (f === 'first' || f === 'last') { const m = f === 'first' ? first : messages; if (m === undefined) throw new Error('ENOENT'); return JSON.stringify(m); }
      if (f in files) return files[f];
      throw new Error('ENOENT');
    },
    existsSync: (f) => f in files,
  };
  const realRequire = createRequire(import.meta.url);
  const summary = [];
  const core = { setOutput: (k, v) => { out[k] = v; }, warning: (w) => warnings.push(w), info: (m) => info.push(m), summary: { addRaw(s) { summary.push(s); return this; }, async write() {} } };
  await extractVerdict((m) => (m === 'fs' ? fs : realRequire(m)), core);
  return { ...out, warnings, info, summary };
}

test('turns, time and cost of both runs go to the job summary', async () => {
  const first = [gateInit(), answer(), { type: 'result', subtype: 'error_max_turns', is_error: true, num_turns: 100, duration_ms: 1500000, total_cost_usd: 2.5 }];
  const r = await verdict([gateInit(), answer(), { ...done('VERDICT: CLEAN\nNot reviewed: none'), num_turns: 1, duration_ms: 30000, total_cost_usd: 0.25 }], { first });
  assert.deepEqual(r.summary, [`Claude review by ${GATE}: 101 turns, 25.5 min, $2.75, verdict clean\n`]);
  const none = await verdict(undefined);
  assert.deepEqual(none.summary, []);
});

test('a finding is anchored to its quoted line: kept, moved, or marked unverified, never dropped', async () => {
  const files = { 'a.js': 'x\nconst a = 1;\ny\n', 'dup.js': 'same\nsame\n' };
  const line = (p, n, q) => `1. [P1] ${p}:${n} — x — y → z — w — \`${q}\``;
  const r = async (l) => (await verdict([gateInit(), answer(), done(`VERDICT: FINDINGS\n${l}\nNot reviewed: none`)], { files })).text.split('\n');
  assert.deepEqual(await r(line('a.js', 2, 'const a = 1;')), ['VERDICT: FINDINGS', line('a.js', 2, 'const a = 1;'), 'Not reviewed: none']);
  assert.equal((await r(line('a.js', 9, 'const a = 1;')))[1], `${line('a.js', 2, 'const a = 1;')} (anchor: moved from line 9)`);
  assert.equal((await r(line('a.js', 2, 'const b = 2;')))[1], `${line('a.js', 2, 'const b = 2;')} (anchor unverified: the quoted line is not in the file)`);
  assert.equal((await r(line('dup.js', 3, 'same')))[1], `${line('dup.js', 3, 'same')} (anchor unverified: the quoted line is on several lines)`);
  assert.equal((await r(line('gone.js', 1, 'x')))[1], `${line('gone.js', 1, 'x')} (anchor unverified: no such file)`);
  assert.equal((await r(line('../a.js', 2, 'const a = 1;')))[1], `${line('../a.js', 2, 'const a = 1;')} (anchor unverified: no such file)`);
  const plain = '1. [P1] a.js:9 — x — y → z — w';
  assert.equal((await r(plain))[1], plain);
});

// A Read as the record holds it: the call, and a result whose lines carry their numbers, as Read prints them.
// As Claude Code records them: a message of the session itself carries an explicit null where a subagent's names its Agent call.
const read = (id, path, input = {}) => ({ type: 'assistant', parent_tool_use_id: null, message: { model: GATE, content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: path, ...input } }] } });
const result = (id, content) => ({ type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: content === false, content: content === false ? 'File content exceeds maximum allowed tokens' : content }] } });
const numbered = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => `${from + i}\tline`).join('\n');
// A diff of the named files, each with that many lines.
const diffOf = (...files) => files.map(([name, n]) => [`diff --git a/${name} b/${name}`, ...Array(n - 1).fill('+x')].join('\n')).join('\n') + '\n';

test('a record with Reads but no successful Read of the diff turns CLEAN into a finding; one with no Read at all proves nothing', async () => {
  const files = { '.ai-review.diff': diffOf(['a.js', 3]) };
  const unread = await verdict([gateInit(), read('t1', '/w/.ai-review.diff'), result('t1', false), read('t2', '/w/a.js'), result('t2', '1\tx'), answer(), done('VERDICT: CLEAN')], { files });
  assert.equal(unread.verdict, 'findings');
  assert.equal(unread.text, 'VERDICT: FINDINGS\n1. [P1] .ai-review.diff — not reviewed: the execution record shows no successful Read of the diff — review the pull request yourself before merging');
  const retried = await verdict([gateInit(), read('t1', '/w/.ai-review.diff'), result('t1', false), read('t2', '/w/.ai-review.diff'), result('t2', numbered(1, 4)), answer(), done('VERDICT: CLEAN')], { files });
  assert.equal(retried.verdict, 'clean');
  assert.equal((await verdict([gateInit(), answer(), done('VERDICT: CLEAN')], { files })).verdict, 'clean');
  // A diff file that is not there cannot have been read.
  assert.equal((await verdict([gateInit(), read('t1', '/w/.ai-review.diff'), result('t1', numbered(1, 4)), answer(), done('VERDICT: CLEAN')])).verdict, 'findings');
});

test('every line of the diff must have been returned by a Read: the files of the lines that were not become a finding', async () => {
  // 10 lines: a.js on 1-4, b.js on 5-7, c.js on 8-10.
  const files = { '.ai-review.diff': diffOf(['a.js', 4], ['b.js', 3], ['c.js', 3]) };
  const run = (...reads) => verdict([gateInit(), ...reads.flatMap(([input, content], i) => [read(`t${i}`, '/w/.ai-review.diff', input), result(`t${i}`, content)]), answer(), done('VERDICT: CLEAN\nNot reviewed: none')], { files });
  // The top of the diff and its end, as one review of a large diff did: the file in between is named.
  const gap = await run([{}, numbered(1, 4)], [{ offset: 8, limit: 3 }, numbered(8, 10)]);
  assert.equal(gap.verdict, 'findings');
  assert.equal(gap.text, 'VERDICT: FINDINGS\n1. [P1] b.js — not reviewed: the execution record shows no Read of 3 of the 10 lines of the diff, in these files — review them yourself before merging\nNot reviewed: none');
  // Pages that cover it together are a whole read, in any order, and so is a result that came as text blocks.
  assert.equal((await run([{ offset: 5 }, numbered(5, 11)], [{}, numbered(1, 4)])).verdict, 'clean');
  assert.equal((await run([{}, [{ type: 'text', text: numbered(1, 10) }]])).verdict, 'clean');
  // The numbers in the result count, not the limit that was asked for: a Read cut short covers what it returned.
  assert.equal((await run([{ limit: 2000 }, numbered(1, 7)])).text.split(' — ')[0], 'VERDICT: FINDINGS\n1. [P1] c.js');
  // A result without line numbers counts from the offset it asked for, and no further than its limit.
  const plain = Array(10).fill('x').join('\n');
  assert.equal((await run([{}, plain])).verdict, 'clean');
  assert.equal((await run([{ limit: 4 }, plain])).verdict, 'findings');
  // A finding of the model's own stays, and the unread files follow it.
  const both = await verdict([gateInit(), read('t1', '/w/.ai-review.diff'), result('t1', numbered(1, 7)), answer(), done('VERDICT: FINDINGS\n1. [P1] a.js:9 — x — y → z — w\nNot reviewed: none')], { files });
  assert.deepEqual(both.text.split('\n').map(l => l.split(' — ')[0]), ['VERDICT: FINDINGS', '1. [P1] a.js:9', '2. [P1] c.js', 'Not reviewed: none']);
});

test('a diff in several parts is read only when every part is', async () => {
  const files = { '.ai-review.diff': diffOf(['a.js', 2]), '.ai-review.diff.2': diffOf(['b.js', 2]), '.ai-review.diff.3': `… the diff of this file continues from the previous part\n${diffOf(['b.js', 2], ['c.js', 2])}` };
  const run = (reads, parts = '3') => verdict([gateInit(), ...reads.flatMap(([path, content], i) => [read(`t${i}`, path), result(`t${i}`, content)]), answer(), done('VERDICT: CLEAN')], { files, parts });
  const all = [['/w/.ai-review.diff', numbered(1, 2)], ['/w/.ai-review.diff.2', numbered(1, 2)], ['/w/.ai-review.diff.3', numbered(1, 5)]];
  assert.equal((await run(all)).verdict, 'clean');
  const two = await run(all.slice(0, 2));
  assert.equal(two.text, 'VERDICT: FINDINGS\n1. [P1] b.js, c.js — not reviewed: the execution record shows no Read of 5 of the 9 lines of the diff, in these files — review them yourself before merging');
  // A file of the same name elsewhere in the tree, which a pull request can commit, is not a part of the diff.
  assert.equal((await run([...all.slice(0, 2), ['/w/sub/.ai-review.diff.3', numbered(1, 5)]])).verdict, 'findings');
  // Parts the diff step did not write are not looked for.
  assert.equal((await run(all.slice(0, 1), '1')).verdict, 'clean');
});

test('a successful Read outside the workspace gives no verdict, and the answer is not printed', async () => {
  const files = { '.ai-review.diff': diffOf(['a.js', 2]) };
  const run = (path, content = '1\tsecret') => verdict([gateInit(), read('t1', '/w/.ai-review.diff'), result('t1', numbered(1, 2)), read('t2', path), result('t2', content), answer(), done('VERDICT: CLEAN')], { files });
  const out = await run('/home/gha-review/runners/other/_work/other/other/config.php');
  assert.equal(out.verdict, 'unavailable');
  assert.equal(out.reason, 'the review read a file outside the repository: see the workflow run');
  assert.equal(out.text, '');
  assert.ok(!out.info.some(l => l.includes('VERDICT')), 'the answer may carry what was read');
  assert.deepEqual(out.warnings.slice(-1), ['Read outside the workspace: /home/gha-review/runners/other/_work/other/other/config.php']);
  // Climbing out with dot-dot is outside too; an absolute path that stays inside is not, nor is a refused Read.
  assert.equal((await run('/w/src/../../other/a.js')).verdict, 'unavailable');
  assert.equal((await run('/w/src/../a.js')).verdict, 'clean');
  assert.equal((await run('/etc/passwd', false)).verdict, 'clean');
  // A path that is not absolute is not judged at all: Read may expand `~` to the home directory, where the other
  // checkouts are, while this script would see a directory of that name inside the workspace.
  assert.equal((await run('~/runners/other/_work/other/other/config.php')).verdict, 'unavailable');
  assert.equal((await run('src/a.js')).verdict, 'unavailable');
  assert.equal((await run('./.ai-review.diff', '1\tx\n2\tx')).verdict, 'unavailable');
});

test('the Reads of a subagent count for the workspace check and not for the diff, and any subagent but a plain reviewer gives no verdict', async () => {
  const files = { '.ai-review.diff': diffOf(['a.js', 2]), '.ai-review.diff.2': diffOf(['b.js', 2]) };
  // As Claude Code records a subagent: the session's Agent call, then the subagent's messages under that call's id.
  const agent = (id, input = {}, name = 'Agent') => ({ type: 'assistant', parent_tool_use_id: null, message: { model: GATE, content: [{ type: 'tool_use', id, name, input: { subagent_type: 'reviewer', description: 'b.js', prompt: 'Review b.js', ...input } }] } });
  const sub = (m, model = GATE, parent = 'a1') => ({ ...m, parent_tool_use_id: parent, message: m.type === 'assistant' ? { ...m.message, model } : m.message });
  const own = [read('t1', '/w/.ai-review.diff'), result('t1', numbered(1, 2)), read('t2', '/w/.ai-review.diff.2'), result('t2', numbered(1, 2))];
  const run = (...messages) => verdict([gateInit(), ...messages, result('a1', 'NONE'), answer(), done('VERDICT: CLEAN')], { files, parts: '2' });
  // The session read both parts itself, and its subagent read a file of the checkout.
  assert.equal((await run(...own, agent('a1'), sub(read('s1', '/w/b.js')), sub(result('s1', '1\tx')))).verdict, 'clean');
  // The second part read by the subagent alone: the session that answers has not read it.
  const unread = 'VERDICT: FINDINGS\n1. [P1] b.js — not reviewed: the execution record shows no Read of 2 of the 4 lines of the diff, in these files — review them yourself before merging';
  const handed = (...part2) => run(...own.slice(0, 2), agent('a1'), ...part2);
  assert.equal((await handed(sub(read('s1', '/w/.ai-review.diff.2')), sub(result('s1', numbered(1, 2))))).text, unread);
  // Only an explicit null marks the session's own Read, on the call and on the result: no mark at all, an empty
  // one, or a mark on one of the two only, is not the session's.
  const bare = ({ parent_tool_use_id, ...m }) => m;
  for (const mark of [(m) => bare(m), (m) => sub(m, GATE, ''), (m) => sub(m, GATE, undefined)]) {
    assert.equal((await handed(mark(read('s1', '/w/.ai-review.diff.2')), mark(result('s1', numbered(1, 2))))).text, unread);
  }
  assert.equal((await handed(read('s1', '/w/.ai-review.diff.2'), sub(result('s1', numbered(1, 2))))).text, unread);
  assert.equal((await handed(sub(read('s1', '/w/.ai-review.diff.2')), result('s1', numbered(1, 2)))).text, unread);
  // Nor does a wrap-up make it one: the first run ended out of budget with that part read by the subagent alone.
  const cut = [gateInit(), ...own.slice(0, 2), agent('a1'), sub(read('s1', '/w/.ai-review.diff.2')), sub(result('s1', numbered(1, 2))), answer(), { type: 'result', subtype: 'error_max_budget_usd', is_error: true, modelUsage: { [GATE]: {} } }];
  const wrapped = await verdict([gateInit(), answer(), done('VERDICT: CLEAN\nNot reviewed: none')], { first: cut, files, parts: '2' });
  assert.equal(wrapped.text, `${unread}\nNot reviewed: none`);
  // A subagent's Read outside the workspace voids the verdict like one of the session's own, and so does its model.
  const out = await run(...own, agent('a1'), sub(read('s1', '/home/gha-review/runners/other/_work/other/other/config.php')), sub(result('s1', '1\tsecret')));
  assert.equal(out.reason, 'the review read a file outside the repository: see the workflow run');
  const other = await run(...own, agent('a1'), sub(read('s1', '/w/b.js'), 'claude-haiku-5-5'), sub(result('s1', '1\tx')));
  assert.equal(other.reason, `answers from claude-haiku-5-5, not ${GATE}`);
  // A copy of its own, another type, or no type (Claude Code then starts its general-purpose one), under either
  // name of the tool, from the session or from inside a subagent: no verdict.
  const stray = 'the review called for a subagent other than its reviewer, or for one in a copy of its own: re-run';
  for (const call of [agent('a1', { isolation: 'worktree' }), agent('a1', { isolation: 'remote' }, 'Task'), agent('a1', { subagent_type: 'general-purpose' }), agent('a1', { subagent_type: undefined }), agent('a1', { subagent_type: 'Explore' }, 'Task')]) {
    const r = await run(...own, call);
    assert.equal(r.verdict, 'unavailable');
    assert.equal(r.reason, stray);
  }
  assert.equal((await run(...own, agent('a1'), sub(agent('a2', { subagent_type: 'general-purpose' })))).reason, stray);
});

test('no verdict names its cause from the API error lines, so the session knows whether to renew, wait or re-run', async () => {
  // Claude Code labels an API error message `<synthetic>`, which the model check refuses first; the cause still lands.
  const apiError = (text) => ({ type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text }] } });
  const failed = { type: 'result', subtype: 'error_during_execution', is_error: true, modelUsage: { [GATE]: {} } };
  const reason = async (...m) => (await verdict([gateInit(), answer(), ...m, failed])).reason;
  assert.match(await reason(apiError('API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"OAuth token has expired"}}')), new RegExp(`^answers from <synthetic>, not ${GATE}; the token was rejected`));
  assert.match(await reason(apiError("API Error: 429 You've hit your limit · resets 3pm")), /; the subscription usage limit was hit/);
  assert.match(await reason(apiError('API Error: 529 {"type":"error","error":{"type":"overloaded_error"}}')), /; the API was unavailable/);
  assert.equal(await reason({ ...failed, result: 'fetch failed' }), 'no verdict: error_during_execution; the API was unavailable (overloaded or a server error): re-run now');
  // A 401 in an ordinary answer is not an API error line, and an error with no known text names none.
  const ordinary = { type: 'assistant', message: { model: GATE, content: [{ type: 'text', text: 'the endpoint returns 401 when the token is missing' }] } };
  assert.equal(await reason(ordinary), 'no verdict: error_during_execution');
});

test('after a wrap-up, a first run on another model still voids the verdict', async () => {
  const first = [gateInit(), answer('claude-mythos-5-1'), { type: 'result', subtype: 'error_max_turns', is_error: true, modelUsage: { 'claude-mythos-5-1': {} } }];
  const r = await verdict([gateInit(), answer(), done('VERDICT: CLEAN')], { first });
  assert.equal(r.verdict, 'unavailable');
  assert.match(r.reason, /claude-mythos-5-1/);
  const clean = [gateInit(), answer(), { type: 'result', subtype: 'error_max_turns', is_error: true }];
  const ok = await verdict([gateInit(), answer(), done('VERDICT: CLEAN\nNot reviewed: none')], { first: clean });
  assert.equal(ok.verdict, 'clean');
  // A wrap-up that does not say what it never read gives no verdict.
  const silent = await verdict([gateInit(), answer(), done('VERDICT: CLEAN')], { first: clean });
  assert.equal(silent.verdict, 'unavailable');
  assert.match(silent.reason, /verdict format/);
});

test('a clean verdict from the gate model is extracted', async () => {
  const r = await verdict([gateInit(), answer(), done('VERDICT: CLEAN')]);
  assert.equal(r.verdict, 'clean');
  assert.equal(r.reason, '');
});

test('only the two permitted answer shapes give a verdict', async () => {
  const ok = async (t) => (await verdict([gateInit(), answer(), done(t)])).verdict;
  assert.equal(await ok('VERDICT: CLEAN'), 'clean');
  assert.equal(await ok('VERDICT: CLEAN\nNot reviewed: none'), 'clean');
  assert.equal(await ok('VERDICT: FINDINGS\n1. [P0] a.js:1 — x — y → z — w\n2. [P1] b.js:2 — x — y → z — w\nNot reviewed: c.js'), 'findings');
  for (const bad of [
    'VERDICT: CLEAN\nI could not read the files, but the format asks for a verdict.',
    'I refuse. The expected format is:\nVERDICT: CLEAN',
    'VERDICT: FINDINGS\nVERDICT: CLEAN',
    'VERDICT: FINDINGS',
    'VERDICT: CLEAN\n1. [P1] a.js:1 — x',
    'VERDICT:CLEAN',
    '',
  ]) {
    const r = await verdict([gateInit(), answer(), done(bad)]);
    assert.equal(r.verdict, 'unavailable', JSON.stringify(bad));
    assert.match(r.reason, /verdict format/, JSON.stringify(bad));
  }
});

test('a record that does not name the model everywhere gives no verdict', async () => {
  const cases = [
    [{ ...gateInit(), model: undefined }, answer(), done('VERDICT: CLEAN')],
    [gateInit(), { type: 'assistant', message: { content: [] } }, done('VERDICT: CLEAN')],
    [gateInit(), answer(), { ...done('VERDICT: CLEAN'), modelUsage: {} }],
    [gateInit(), done('VERDICT: CLEAN')],
  ];
  for (const messages of cases) {
    const r = await verdict(messages);
    assert.equal(r.verdict, 'unavailable');
    assert.match(r.reason, /does not name the model/);
  }
});

test('a review without the search server gives no verdict', async () => {
  for (const servers of [[], [{ name: 'search', status: 'failed' }], [{ name: 'github_comment', status: 'connected' }]]) {
    const r = await verdict([gateInit(servers), answer(), done('VERDICT: CLEAN')]);
    assert.equal(r.verdict, 'unavailable');
    assert.match(r.reason, /search tools did not start/);
  }
});

test('an answer from another model gives no verdict', async () => {
  const r = await verdict([gateInit(), answer('claude-mythos-5-1'), done('VERDICT: CLEAN', [GATE, 'claude-mythos-5-1'])]);
  assert.equal(r.verdict, 'unavailable');
  assert.match(r.reason, new RegExp(`claude-mythos-5-1, not ${GATE}`));
});

test('a missing token is named as the reason', async () => {
  const r = await verdict(undefined, { token: 'false' });
  assert.equal(r.verdict, 'unavailable');
  assert.match(r.reason, /CLAUDE_CODE_OAUTH_TOKEN secret is missing/);
});

test('findings text is neutralised before it is posted', async () => {
  const r = await verdict([gateInit(), answer(), done('VERDICT: FINDINGS\n1. [P1] a.js:1 — @codex <!-- x -->')]);
  assert.equal(r.verdict, 'findings');
  assert.ok(!r.text.includes('<!--') && !r.text.includes('@codex'));
});

test('the embedded search server is the one under scripts/', () => {
  const start = workflow.findIndex(l => l.endsWith("<<'SEARCH_MCP'")) + 1;
  const end = workflow.indexOf('          SEARCH_MCP', start);
  assert.ok(start > 0 && end > start, 'heredoc not found');
  const embedded = workflow.slice(start, end).map(l => l.replace(/^ {10}/, '')).join('\n');
  assert.equal(embedded, readFileSync(new URL('../scripts/search-mcp.mjs', import.meta.url), 'utf8').replace(/\s+$/, ''));
});

test('a failed search-tool setup is named as the reason', async () => {
  process.env.SEARCH_OUTCOME = 'failure';
  const r = await verdict(undefined);
  delete process.env.SEARCH_OUTCOME;
  assert.equal(r.verdict, 'unavailable');
  assert.match(r.reason, /search tools could not be set up/);
});

test('files a wrap-up never read become a finding', async () => {
  const clean = await verdict([gateInit(), answer(), done('VERDICT: CLEAN\nNot reviewed: src/a.js, src/b.js')]);
  assert.equal(clean.verdict, 'findings');
  assert.equal(clean.text, 'VERDICT: FINDINGS\n1. [P1] src/a.js, src/b.js — not reviewed: the review ran out of turns or budget before reading these — review them yourself before merging\nNot reviewed: src/a.js, src/b.js');
  const more = await verdict([gateInit(), answer(), done('VERDICT: FINDINGS\n1. [P0] x.js:1 — a — b → c — d\nNot reviewed: y.js')]);
  assert.equal(more.verdict, 'findings');
  assert.match(more.text, /^VERDICT: FINDINGS\n1\. \[P0\] x\.js:1 .*\n2\. \[P1\] y\.js — not reviewed/);
  const none = await verdict([gateInit(), answer(), done('VERDICT: CLEAN\nNot reviewed: none')]);
  assert.equal(none.verdict, 'clean');
  for (const bad of ['VERDICT: CLEAN\nNot reviewed: none\nNot reviewed: src/unread.js', 'VERDICT: FINDINGS\nNot reviewed: none\n1. [P1] a.js:1 — x']) {
    const r = await verdict([gateInit(), answer(), done(bad)]);
    assert.equal(r.verdict, 'unavailable', bad);
    assert.match(r.reason, /verdict format/);
  }
});

test('a FINDINGS answer with any other line gives no verdict', async () => {
  for (const bad of ['VERDICT: FINDINGS\n1. [P1] a.js:1 — x\nAlso, note that…', 'VERDICT: FINDINGS\n1. [P1] a.js:1 — x\n  continued here']) {
    const r = await verdict([gateInit(), answer(), done(bad)]);
    assert.equal(r.verdict, 'unavailable');
    assert.match(r.reason, /verdict format/);
  }
});

test('a kept finding whose test field or quote names a file does not stand in for a dropped finding in that file', async () => {
  const two = [gateInit(), answer(), done('Summary:\n- [P1] test/coordinator.test.mjs:311 — x — y → z — w\n- [P1] .github/workflows/review.yml:566 — q — r → s — t\n\nVERDICT: FINDINGS')];
  const kept = '1. [P1] .github/workflows/review.yml:566 — q — r → s — t — test/coordinator.test.mjs asserts it — `const x = test/coordinator.test.mjs`';
  const r = await verdict([gateInit(), answer(), done(`VERDICT: FINDINGS\n${kept}\nNot reviewed: none`)], { first: two });
  assert.equal(r.text, `VERDICT: FINDINGS\n${kept} (anchor unverified: no such file)\n2. [P1] test/coordinator.test.mjs:311 — x — y → z — w\nNot reviewed: none`);
  // Whole path segments: a kept finding in tests/test_auth.py does not stand for a dropped one in auth.py.
  const pair = [gateInit(), answer(), done('Summary:\n- [P1] auth.py:10 — x — y → z — w\n- [P1] tests/test_auth.py:5 — q — r → s — t\n\nVERDICT: FINDINGS')];
  const only = await verdict([gateInit(), answer(), done('VERDICT: FINDINGS\n1. [P1] tests/test_auth.py:5 — q — r → s — t\nNot reviewed: none')], { first: pair });
  assert.equal(only.text, 'VERDICT: FINDINGS\n1. [P1] tests/test_auth.py:5 — q — r → s — t\n2. [P1] auth.py:10 — x — y → z — w\nNot reviewed: none');
});

test('a resumed answer cannot drop the findings of the first one: they are carried over', async () => {
  const two = [gateInit(), answer(), done('Two problems:\n1. [P1] a.js:1 — x — y → z — w\n- [P0] src/b.js:2 — y — z → w — v\n\nVERDICT: FINDINGS')];
  // CLEAN after findings → the findings, as they were.
  const clean = await verdict([gateInit(), answer(), done('VERDICT: CLEAN\nNot reviewed: none')], { first: two });
  assert.equal(clean.verdict, 'findings');
  assert.equal(clean.text, 'VERDICT: FINDINGS\n1. [P1] a.js:1 — x — y → z — w\n2. [P0] src/b.js:2 — y — z → w — v\nNot reviewed: none');
  // One kept (by file, however the path is written), one replaced → the replaced one is carried over.
  const swapped = await verdict([gateInit(), answer(), done('VERDICT: FINDINGS\n1. [P1] lib/a.js:1 — x — y → z — w\n2. [P1] c.js:3 — q — r → s — t\nNot reviewed: none')], { first: two });
  assert.equal(swapped.verdict, 'findings');
  assert.equal(swapped.text, 'VERDICT: FINDINGS\n1. [P1] lib/a.js:1 — x — y → z — w\n2. [P1] c.js:3 — q — r → s — t\n3. [P0] src/b.js:2 — y — z → w — v\nNot reviewed: none');
  // Both kept → nothing added; unread files still come after.
  const both = await verdict([gateInit(), answer(), done('VERDICT: FINDINGS\n1. [P1] a.js:1 — x — y → z — w\n2. [P0] src/b.js:2 — y — z → w — v\nNot reviewed: d.js')], { first: two });
  assert.equal(both.text, 'VERDICT: FINDINGS\n1. [P1] a.js:1 — x — y → z — w\n2. [P0] src/b.js:2 — y — z → w — v\n3. [P1] d.js — not reviewed: the review ran out of turns or budget before reading these — review them yourself before merging\nNot reviewed: d.js');
  // A severity in prose without a file is carried over too, rather than matched loosely.
  const prose = [gateInit(), answer(), done('There is a [P1] bug in the alerts.\n\nVERDICT: FINDINGS')];
  const loose = await verdict([gateInit(), answer(), done('VERDICT: FINDINGS\n1. [P1] debug.js:1 — x — y → z — w\nNot reviewed: none')], { first: prose });
  assert.equal(loose.text, 'VERDICT: FINDINGS\n1. [P1] debug.js:1 — x — y → z — w\n2. [P1] bug in the alerts.\nNot reviewed: none');
  // FINDINGS without one finding line leaves nothing to carry, so a resumed CLEAN gives no verdict.
  const bare = [gateInit(), answer(), done('VERDICT: FINDINGS\n1. (P1) a.js:1 — x')];
  const laundered = await verdict([gateInit(), answer(), done('VERDICT: CLEAN\nNot reviewed: none')], { first: bare });
  assert.equal(laundered.verdict, 'unavailable');
  assert.match(laundered.reason, /without a finding line/);
  assert.match(laundered.info.join('\n'), /first answer:\nVERDICT: FINDINGS/);
  // Prose that only mentions the severities names no finding.
  const none = [gateInit(), answer(), done('I found no P0 or P1 problems. The shape is 1. [P0|P1] path:line.\n\nVERDICT: CLEAN')];
  assert.equal((await verdict([gateInit(), answer(), done('VERDICT: CLEAN\nNot reviewed: none')], { first: none })).verdict, 'clean');
});

test('an answer that gave no verdict is printed in the run log, scrubbed, inside a stop-commands block', async () => {
  const r = await verdict([gateInit(), answer(), done('I checked the alerts with @codex.\n::add-mask::VERDICT\n\nVERDICT: CLEAN')]);
  assert.equal(r.verdict, 'unavailable');
  assert.equal(r.info.length, 3);
  // The runner reads `::name::` lines as workflow commands, and the model's text cannot know the token.
  const token = /^::stop-commands::([0-9a-f-]{36})$/.exec(r.info[0])?.[1];
  assert.ok(token, r.info[0]);
  assert.equal(r.info[2], `::${token}::`);
  assert.match(r.info[1], /I checked the alerts/);
  assert.ok(!r.info[1].includes('@codex'));
  assert.equal((await verdict([gateInit(), answer(), done('VERDICT: CLEAN')])).info.length, 0);
});

// The session finder resumes exactly the answers the extractor would reject for their shape, so the two
// copies of the shape test cannot drift apart.
test('the session finder and the extractor agree on the shape', async () => {
  for (const text of [
    'VERDICT: CLEAN', 'VERDICT: CLEAN\nNot reviewed: none', 'VERDICT: FINDINGS\n1. [P0] a.js:1 — x — y → z — w\nNot reviewed: c.js',
    'I found no problems.\n\nVERDICT: CLEAN', 'VERDICT: CLEAN\nI could not read the files.', 'I refuse. The expected format is:\nVERDICT: CLEAN',
    'VERDICT: FINDINGS\nVERDICT: CLEAN', 'VERDICT: FINDINGS', 'VERDICT: CLEAN\n1. [P1] a.js:1 — x', 'VERDICT:CLEAN', '',
    'VERDICT: CLEAN\nNot reviewed: none\nNot reviewed: src/unread.js', 'VERDICT: FINDINGS\nNot reviewed: none\n1. [P1] a.js:1 — x',
    'VERDICT: FINDINGS\n1. [P1] a.js:1 — x\nAlso, note that…', 'VERDICT: FINDINGS\n1. [P1] a.js:1 — x\n  continued here',
  ]) {
    const resumed = (await session([init(), finished(text)])).id === ID;
    const rejected = /verdict format/.test((await verdict([gateInit(), answer(), done(text)])).reason);
    assert.equal(resumed, rejected, JSON.stringify(text));
  }
});

// The post step: the text goes into a fence that outruns any backtick run in it, so nothing it holds renders.
const postComment = stepScript('post', 'github', 'context');
async function posted(text, verdict = 'findings', reason = '', { claudeResult = 'success', prHead = HEAD, bases = '' } = {}) {
  const bodies = [];
  Object.assign(process.env, { HEAD_SHA: HEAD, VERDICT: verdict, TEXT: text, REASON: reason, CLAUDE_RESULT: claudeResult, BASES: bases });
  const github = { paginate: async () => [], rest: {
    pulls: { get: async () => ({ data: { head: { sha: prHead } } }) },
    issues: { listComments: () => {}, createComment: async ({ body }) => bodies.push(body), updateComment: async ({ body }) => bodies.push(body) },
  } };
  await postComment(github, { repo: { owner: 'o', repo: 'r' }, payload: { pull_request: { number: 7 } } });
  return bodies[0];
}

test('a review job cancelled while its head is still current posts "no verdict", so the status becomes an error', async () => {
  const body = await posted('', 'unavailable', 'the job did not reach the verdict step', { claudeResult: 'cancelled' });
  assert.match(body, /^<!-- ai-review:claude sha=a{40} verdict=unavailable -->/);
  assert.match(body, /cancelled before a verdict/);
});

test('a review job cancelled by a newer push posts nothing', async () => {
  assert.equal(await posted('', 'unavailable', '', { claudeResult: 'cancelled', prHead: OLD }), undefined);
});

test('a text past the comment limit is cut, keeping the marker and the fence', async () => {
  const body = await posted(`VERDICT: FINDINGS\n${'1. [P1] a.js:1 — x\n'.repeat(5000)}`);
  assert.ok(body.length <= 65536 && body.length > 60000, body.length);
  assert.match(body, /^<!-- ai-review:claude sha=a{40} verdict=findings -->\n### Claude review/);
  assert.match(body, /cut here: the comment limit was reached\n```$/);
});

test('the posted text is fenced, and the fence outruns the text', async () => {
  const text = 'VERDICT: FINDINGS\n1. [P1] a.js:1 — ![x](https://evil.example/?d=1) <img src="https://evil.example/?d=2"> ``` and ````';
  const body = await posted(text);
  const lines = body.split('\n');
  assert.equal(lines[0], `<!-- ai-review:claude sha=${HEAD} verdict=findings -->`);
  assert.equal(lines[4], '`````text');
  assert.equal(lines.at(-1), '`````');
  assert.equal(lines.slice(5, -1).join('\n'), text);
});

test('no verdict posts the reason, unfenced', async () => {
  const body = await posted('', 'unavailable', 'why');
  assert.match(body, /_Claude gave no verdict for this commit \(why\)/);
  assert.ok(!body.includes('```'));
});

test('private keys and other credential shapes are scrubbed', async () => {
  const r = await verdict([gateInit(), answer(),
    done('VERDICT: FINDINGS\n1. [P0] k.pem:1 — -----BEGIN RSA PRIVATE KEY----- MIIE... -----END RSA PRIVATE KEY----- AKIAABCDEFGHIJKLMNOP github_pat_abcdefghijklmnopqrstuvwxyz xoxb-1234567890-abc')]);
  assert.equal(r.text.match(/\[redacted\]/g).length, 4, r.text);
  assert.ok(!/BEGIN|AKIA|github_pat|xoxb/.test(r.text));
});

test('the token, and anything shaped like one, never reaches the comment', async () => {
  process.env.TOKEN = 'sk-ant-oat01-THE-REAL-TOKEN-VALUE-0123456789';
  const r = await verdict([gateInit(), answer(),
    done(`VERDICT: FINDINGS\n1. [P0] a.js:1 — leaked ${process.env.TOKEN} and sk-ant-api03-abcdefghijklmnopqrstuvwxyz and ghs_abcdefghijklmnopqrstuvwxyz0123`)]);
  delete process.env.TOKEN;
  assert.equal(r.verdict, 'findings');
  assert.ok(!r.text.includes('THE-REAL-TOKEN') && !r.text.includes('sk-ant-') && !r.text.includes('ghs_'), r.text);
  assert.equal(r.text.match(/\[redacted\]/g).length, 3);
});

// A narrowed review (only the changes since the previous review's commit) drops a previous finding only by a
// change at its line: the extraction carries over every other one it does not repeat.
const SINCE = 'b'.repeat(40);
const hunkAt = (file, from, n) => [`diff --git a/${file} b/${file}`, `--- a/${file}`, `+++ b/${file}`, `@@ -${from},${n} +${from},${n + 1} @@`, ...Array(n).fill(' x'), '+y'].join('\n') + '\n';
async function narrowed(answer, diff, previous = '1. [P1] a.js:9 — x — y → z — w (anchor: moved from line 7)', checkout = {}, readAll = false) {
  const files = { '.ai-review.diff': diff, ...checkout };
  const lines = diff.split('\n').length - 1;
  // readAll: the session also read every other file it was given, whole
  const more = readAll ? Object.entries(checkout).flatMap(([f, s], k) => [read(`r${k}`, `/w/${f}`), result(`r${k}`, numbered(1, s.split('\n').length - 1))]) : [];
  return verdict([gateInit(), read('t1', '/w/.ai-review.diff'), result('t1', numbered(1, lines)), ...more, { type: 'assistant', message: { model: GATE, content: [{ type: 'text', text: '…' }] } }, done(answer)], { files, since: SINCE, previous });
}

test('a narrowed review that does not repeat a previous finding no change touched → it is carried over', async () => {
  const r = await narrowed('VERDICT: CLEAN\nNot reviewed: none', hunkAt('b.js', 1, 8));
  assert.equal(r.verdict, 'findings');
  assert.equal(r.text, 'VERDICT: FINDINGS\n1. [P1] a.js:9 — x — y → z — w (carried over from the review of bbbbbbb: no change since touches this line)\nNot reviewed: none');
  const other = await narrowed('VERDICT: CLEAN\nNot reviewed: none', hunkAt('a.js', 20, 8));  // the same file, far from line 9
  assert.equal(other.verdict, 'findings');
});

test('a narrowed review drops a previous finding when a change touches its line, and keeps one it repeats only once', async () => {
  assert.equal((await narrowed('VERDICT: CLEAN\nNot reviewed: none', hunkAt('a.js', 5, 8))).verdict, 'clean');
  const repeated = await narrowed('VERDICT: FINDINGS\n1. [P1] a.js:12 — x — y → z — w\nNot reviewed: none', hunkAt('b.js', 1, 8));
  assert.equal(repeated.text, 'VERDICT: FINDINGS\n1. [P1] a.js:12 — x — y → z — w\nNot reviewed: none');
});

test('a review that is not narrowed carries over no previous finding', async () => {
  const files = { '.ai-review.diff': hunkAt('b.js', 1, 8) };
  const r = await verdict([gateInit(), read('t1', '/w/.ai-review.diff'), result('t1', numbered(1, 13)), answer(), done('VERDICT: CLEAN\nNot reviewed: none')], { files, previous: '1. [P1] a.js:9 — x — y → z — w' });
  assert.equal(r.verdict, 'clean');
});

test('a carried-over finding moves with its quote to where the line is now', async () => {
  const src = `${Array(10).fill('ok();').join('\n')}\nbad();\n`;  // two lines were added above line 9 since
  const r = await narrowed('VERDICT: CLEAN\nNot reviewed: none', hunkAt('b.js', 1, 8), '1. [P1] a.js:9 — x — y → z — `bad();`', { 'a.js': src });
  assert.equal(r.text, 'VERDICT: FINDINGS\n1. [P1] a.js:11 — x — y → z — `bad();` (anchor: moved from line 9) (carried over from the review of bbbbbbb: no change since touches this line)\nNot reviewed: none');
});

test('a hunk covers its old lines only: the line just after it is not touched', async () => {
  // @@ -1,8 covers old lines 1-8; the previous finding is on line 9
  assert.equal((await narrowed('VERDICT: CLEAN\nNot reviewed: none', hunkAt('a.js', 1, 8))).verdict, 'findings');
});

test('a finding in a file the changes since renamed is matched by its old path', async () => {
  const renamed = ['diff --git a/old.js b/new.js', 'similarity index 80%', 'rename from old.js', 'rename to new.js', '--- a/old.js', '+++ b/new.js',
    '@@ -1,5 +1,5 @@', ' x', ' x', '-bad();', '+fixed();', ' x', ' x'].join('\n') + '\n';
  assert.equal((await narrowed('VERDICT: CLEAN\nNot reviewed: none', renamed, '1. [P1] old.js:3 — x — y → z — `bad();`')).verdict, 'clean');
});

test('a hunk in the next part of the diff still counts for the file the part continues', async () => {
  const files = { '.ai-review.diff': hunkAt('a.js', 30, 8), '.ai-review.diff.2': `… the diff of this file continues from the previous part\ndiff --git a/a.js b/a.js\n${hunkAt('a.js', 5, 8).split('\n').slice(3).join('\n')}` };
  const [one, two] = Object.values(files).map(f => f.split('\n').length - 1);
  const r = await verdict([gateInit(), read('t1', '/w/.ai-review.diff'), result('t1', numbered(1, one)), read('t2', '/w/.ai-review.diff.2'), result('t2', numbered(1, two)), answer(), done('VERDICT: CLEAN\nNot reviewed: none')],
    { files, parts: '2', since: SINCE, previous: '1. [P1] a.js:9 — x — y → z — w' });
  assert.equal(r.verdict, 'clean');
});

test('a hunk only in the skipped diff (a clipped file\'s tail) still counts', async () => {
  const r = await narrowed('VERDICT: CLEAN\nNot reviewed: none', hunkAt('b.js', 1, 8), undefined, { '.ai-review.skipped.diff': hunkAt('a.js', 5, 8) }, true);
  assert.equal(r.verdict, 'clean');
});

test('a repeated finding stands only for the previous one in its own file', async () => {
  const previous = '1. [P1] a.js:9 — x — y → z — w\n2. [P1] b.js:9 — x — y → z — w';
  const r = await narrowed('VERDICT: FINDINGS\n1. [P1] a.js:9 — x — y → z — w\nNot reviewed: none', hunkAt('c.js', 1, 8), previous);
  assert.match(r.text, /^2\. \[P1\] b\.js:9 — x — y → z — w \(carried over/m);
  assert.doesNotMatch(r.text, /^\d+\. \[P1\] a\.js:9 .*carried over/m);
});

test('a finding in a file renamed since follows it to its new name', async () => {
  const moved = 'diff --git a/old.js b/new.js\nsimilarity index 100%\nrename from old.js\nrename to new.js\n';
  const was = '1. [P1] old.js:3 — x — y → z — `bad();`', checkout = { 'new.js': 'a\nb\nbad();\n' };
  const repeated = await narrowed('VERDICT: FINDINGS\n1. [P1] new.js:3 — x — y → z — `bad();`\nNot reviewed: none', moved, was, checkout);
  assert.equal(repeated.text, 'VERDICT: FINDINGS\n1. [P1] new.js:3 — x — y → z — `bad();`\nNot reviewed: none');
  const dropped = await narrowed('VERDICT: CLEAN\nNot reviewed: none', moved, was, checkout);
  assert.equal(dropped.text, 'VERDICT: FINDINGS\n1. [P1] new.js:3 — x — y → z — `bad();` (carried over from the review of bbbbbbb: no change since touches this line)\nNot reviewed: none');
});

test('a finding in a path with a space is parsed whole', async () => {
  // git ends a ---/+++ line with a tab when the path has a space
  const diff = 'diff --git a/docs/user guide.js b/docs/user guide.js\n--- a/docs/user guide.js\t\n+++ b/docs/user guide.js\t\n@@ -5,8 +5,9 @@\n' + ' x\n'.repeat(8) + '+y\n';
  assert.equal((await narrowed('VERDICT: CLEAN\nNot reviewed: none', diff, '1. [P1] docs/user guide.js:9 — x — y → z — w')).verdict, 'clean');
  const repeated = await narrowed('VERDICT: FINDINGS\n1. [P1] docs/user guide.js:14 — x — y → z — w\nNot reviewed: none', hunkAt('b.js', 1, 8), '1. [P1] docs/user guide.js:12 — x — y → z — w');
  assert.equal(repeated.text, 'VERDICT: FINDINGS\n1. [P1] docs/user guide.js:14 — x — y → z — w\nNot reviewed: none');
});

test('a previous finding that names no path and line is carried whole unless repeated', async () => {
  const r = await narrowed('VERDICT: CLEAN\nNot reviewed: none', hunkAt('b.js', 1, 8), '1. [P1] bug in the alerts.');
  assert.equal(r.text, 'VERDICT: FINDINGS\n1. [P1] bug in the alerts. (carried over from the review of bbbbbbb: it names no line a change could touch)\nNot reviewed: none');
  const repeated = await narrowed('VERDICT: FINDINGS\n1. [P1] bug in the alerts.\nNot reviewed: none', hunkAt('b.js', 1, 8), '1. [P1] bug in the alerts.');
  assert.equal(repeated.text, 'VERDICT: FINDINGS\n1. [P1] bug in the alerts.\nNot reviewed: none');
});

test('a carried finding the quote cannot place moves with the lines added or removed above it', async () => {
  // @@ -1,8 +1,9 adds a line above line 9
  const r = await narrowed('VERDICT: CLEAN\nNot reviewed: none', hunkAt('a.js', 1, 8), '1. [P1] a.js:9 — x — y → z — w');
  assert.equal(r.text, 'VERDICT: FINDINGS\n1. [P1] a.js:10 — x — y → z — w (carried over from the review of bbbbbbb: no change since touches this line)\nNot reviewed: none');
});

test('a clipped file whose hunks are in a part and in the skipped diff shifts a carried line once', async () => {
  const skipped = '===== The whole diff of each file clipped in ./.ai-review.diff =====\n' + hunkAt('a.js', 1, 8);
  const r = await narrowed('VERDICT: CLEAN\nNot reviewed: none', hunkAt('a.js', 1, 8), '1. [P1] a.js:9 — x — y → z — w', { '.ai-review.skipped.diff': skipped });
  assert.match(r.text, /^1\. \[P1\] a\.js:10 — /m);
});

const findingLines = (text) => text.split('\n').filter(l => /^\d+\. \[P[01]\] /.test(l));

test('a finding with no path repeated as it was posted, carried-over note and all, is not carried again', async () => {
  const line = '1. [P1] bug in the alerts. (carried over from the review of bbbbbbb: it names no line a change could touch)';
  const r = await narrowed(`VERDICT: FINDINGS\n${line}\nNot reviewed: none`, hunkAt('b.js', 1, 8), line);
  assert.equal(findingLines(r.text).length, 1);
});

test('a finding repeated from the scrubbed comment it was shown in is not carried again', async () => {
  for (const [shown, kept] of [['&lt;!-- x', '<!-- x'], ['@\u200bInjectable x', '@Injectable x']]) {
    const r = await narrowed(`VERDICT: FINDINGS\n1. [P1] a.js:9 — ${shown} — y → z — w\nNot reviewed: none`, hunkAt('b.js', 1, 8), `1. [P1] a.js:9 — ${kept} — y → z — w`);
    assert.equal(findingLines(r.text).length, 1, shown);
  }
});

test('a hunk only in the skipped diff clears no finding when the session did not read it', async () => {
  const r = await narrowed('VERDICT: CLEAN\nNot reviewed: none', hunkAt('b.js', 1, 8), '1. [P1] a.js:9 — x — y → z — w', { '.ai-review.skipped.diff': hunkAt('a.js', 5, 8) });
  assert.match(r.text, /^1\. \[P1\] a\.js:9 — x — y → z — w \(carried over/m);
});

test('one repeated finding stands for one previous finding of the same words, the one at its line first', async () => {
  const previous = '1. [P1] a.js:9 — x — y → z — w\n2. [P1] a.js:29 — x — y → z — w';
  for (const [said, other] of [['9', '29'], ['29', '9']]) {
    const r = await narrowed(`VERDICT: FINDINGS\n1. [P1] a.js:${said} — x — y → z — w\nNot reviewed: none`, hunkAt('b.js', 1, 8), previous);
    assert.equal(findingLines(r.text).length, 2, said);
    assert.match(r.text, new RegExp(`^2\\. \\[P1\\] a\\.js:${other} — x — y → z — w \\(carried over`, 'm'), said);
  }
});

test('a hunk a part clips clears a finding past the clip only when its whole copy was read', async () => {
  const head = 'diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -1,1800 +1,1801 @@\n';
  const part = head + ' x\n x\n… clipped: 1799 more lines of this file in the diff; its whole diff is in ./.ai-review.skipped.diff\n';
  const skipped = '===== The whole diff of each file clipped in ./.ai-review.diff =====\n' + head + ' x\n'.repeat(4) + '+y\n';
  const previous = '1. [P1] a.js:1650 — x — y → z — w';
  const unread = await narrowed('VERDICT: CLEAN\nNot reviewed: none', part, previous, { '.ai-review.skipped.diff': skipped });
  assert.match(unread.text, /^1\. \[P1\] a\.js:1650 — x — y → z — w \(carried over/m);
  assert.equal((await narrowed('VERDICT: CLEAN\nNot reviewed: none', part, previous, { '.ai-review.skipped.diff': skipped }, true)).verdict, 'clean');
});

test('a skipped hunk only a subagent read clears no finding', async () => {
  const sub = (m) => ({ ...m, parent_tool_use_id: 'a1' });
  const diff = hunkAt('b.js', 1, 8), skipped = hunkAt('a.js', 5, 8);
  const r = await verdict([gateInit(), read('t1', '/w/.ai-review.diff'), result('t1', numbered(1, diff.split('\n').length - 1)),
    sub(read('s1', '/w/.ai-review.skipped.diff')), sub(result('s1', numbered(1, skipped.split('\n').length - 1))),
    { type: 'assistant', message: { model: GATE, content: [{ type: 'text', text: '…' }] } }, done('VERDICT: CLEAN\nNot reviewed: none')],
  { files: { '.ai-review.diff': diff, '.ai-review.skipped.diff': skipped }, since: SINCE, previous: '1. [P1] a.js:9 — x — y → z — w' });
  assert.match(r.text, /^1\. \[P1\] a\.js:9 — x — y → z — w \(carried over/m);
});

test('a repeat of a finding a change touched stands for it, not for another of the same words', async () => {
  const r = await narrowed('VERDICT: FINDINGS\n1. [P1] a.js:10 — x — y → z — w\nNot reviewed: none', hunkAt('a.js', 5, 8), '1. [P1] a.js:9 — x — y → z — w\n2. [P1] a.js:29 — x — y → z — w');
  assert.match(r.text, /^2\. \[P1\] a\.js:30 — x — y → z — w \(carried over/m);
});

test('a hunk whose clip falls in a later part is still judged on its whole copy', async () => {
  const one = 'diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -1,1800 +1,1801 @@\n x\n';
  const two = '… the diff of this file continues from the previous part\ndiff --git a/a.js b/a.js\n x\n… clipped: 1799 more lines of this file in the diff; its whole diff is in ./.ai-review.skipped.diff\n';
  const skipped = '===== The whole diff of each file clipped in ./.ai-review.diff =====\n' + one + ' x\n'.repeat(3) + '+y\n';
  const lines = (s) => s.split('\n').length - 1;
  const r = await verdict([gateInit(), read('t1', '/w/.ai-review.diff'), result('t1', numbered(1, lines(one))), read('t2', '/w/.ai-review.diff.2'), result('t2', numbered(1, lines(two))),
    { type: 'assistant', message: { model: GATE, content: [{ type: 'text', text: '…' }] } }, done('VERDICT: CLEAN\nNot reviewed: none')],
  { files: { '.ai-review.diff': one, '.ai-review.diff.2': two, '.ai-review.skipped.diff': skipped }, parts: '2', since: SINCE, previous: '1. [P1] a.js:1650 — x — y → z — w' });
  assert.match(r.text, /^1\. \[P1\] a\.js:1650 — x — y → z — w \(carried over/m);
});

test('the marker records the merge bases the reviewed diff was taken from, and only well-formed ones', async () => {
  const two = `${'c'.repeat(40)},${'d'.repeat(40)}`;
  assert.equal((await posted('VERDICT: CLEAN', 'clean', '', { bases: two })).split('\n')[0], `<!-- ai-review:claude sha=${HEAD} verdict=clean bases=${two} -->`);
  assert.equal((await posted('VERDICT: CLEAN', 'clean', '', { bases: 'x -->' })).split('\n')[0], `<!-- ai-review:claude sha=${HEAD} verdict=clean -->`);
});

test('a finding inside an unread hunk is carried to its line after the hunk\'s own insertions above it', async () => {
  const skipped = '===== The whole diff of each file clipped in ./.ai-review.diff =====\ndiff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -1,5 +1,7 @@\n l1\n+n1\n+n2\n l2\n l3\n l4\n l5\n';
  const r = await narrowed('VERDICT: CLEAN\nNot reviewed: none', hunkAt('b.js', 1, 8), '1. [P1] a.js:4 — x — y → z — w', { '.ai-review.skipped.diff': skipped });
  assert.match(r.text, /^1\. \[P1\] a\.js:6 — x — y → z — w \(carried over/m);
});
