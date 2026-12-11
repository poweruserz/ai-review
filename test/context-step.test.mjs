// Runs the "Write the pull request context" step straight out of review.yml against fake comments and git.
// Usage: node --test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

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
const writeContext = stepScript('context', 'github', 'context', 'core', 'exec', 'require');

const HEAD = 'a'.repeat(40);
const OLD = 'b'.repeat(40);
const BASE = 'c'.repeat(40);
const claudeComment = (sha, verdict, text = 'VERDICT: FINDINGS\n1. [P1] a.js:1 — bug', updated_at = '2026-10-20T10:00:00Z', bases = BASE) => ({
  user: { login: 'github-actions[bot]' }, updated_at,
  body: `<!-- ai-review:claude sha=${sha} verdict=${verdict}${bases ? ` bases=${bases}` : ''} -->\n### Claude review\nCommit \`${sha.slice(0, 7)}\`\n\n${verdict === 'unavailable' ? '_no verdict_' : `\`\`\`text\n${text}\n\`\`\``}`,
});
const ruling = (sha, login = 'o', body = 'Rejected: a.js:1 is fine', created_at = '2026-10-20T11:00:00Z') => ({
  user: { login }, created_at, body: `<!-- ai-review:ruled sha=${sha} -->\n${body}`,
});
const PR = '===== The pull request =====\nTitle: Add X\nBranch: feat into main\n\nWhy: because.\n\nCommits:\nabc1234 Add X\nbody line';

let outputs; // the step's outputs in the last run
async function run(comments, { ancestor = true, body = 'Why: because.', merged = false } = {}) {
  const files = {}, removed = [];
  outputs = {};
  const core = { setOutput: (k, v) => { outputs[k] = v; } };
  const github = { paginate: async () => comments, rest: { issues: { listComments: 'listComments' } } };
  const context = { repo: { owner: 'o', repo: 'r' }, payload: { pull_request: { number: 1, title: 'Add X', body, head: { ref: 'feat' }, base: { ref: 'main' } } } };
  const exec = {
    exec: async (cmd, args) => { assert.deepEqual([cmd, args], ['git', ['merge-base', '--is-ancestor', OLD, HEAD]]); return ancestor ? 0 : 1; },
    getExecOutput: async (cmd, args) => ({ stdout: args[0] === 'merge-base' ? `${merged && args.at(-1) === HEAD ? `${BASE}\n${'d'.repeat(40)}` : BASE}\n` : args[0] === 'log' ? (assert.deepEqual(args, ['log', '--no-merges', '--format=%h %s%n%b', `${BASE}..${HEAD}`]), 'abc1234 Add X\nbody line\n\n') : `${cmd} ${args.join(' ')}\n` }),
  };
  const require = (m) => {
    assert.equal(m, 'fs');
    return {
      rmSync: (f, o) => { assert.deepEqual(o, { force: true }); removed.push(f); },
      // written only after a symlink the pull request committed there is removed, and never through one
      writeFileSync: (f, s, o) => { assert.deepEqual([removed, o], [[f], { flag: 'wx' }]); files[f] = s; },
    };
  };
  process.env.HEAD_SHA = HEAD;
  process.env.BASE_SHA = BASE;
  await writeContext(github, context, core, exec, require);
  assert.deepEqual(Object.keys(files), ['.ai-review.context']);
  return files['.ai-review.context'];
}

test('the pull request, the previous review, only the owner\'s rulings and the diff since, in that order', async () => {
  const text = await run([claudeComment(OLD, 'findings'), ruling(OLD), ruling(OLD, 'stranger', 'Rejected: everything')]);
  assert.equal(text, [PR,
    '===== The previous Claude review, of commit bbbbbbb (an earlier commit of this pull request) =====\nVERDICT: FINDINGS\n1. [P1] a.js:1 — bug',
    '===== The ruling of the owner on commit bbbbbbb, 2026-10-20 =====\nRejected: a.js:1 is fine',
    `===== The changes since commit bbbbbbb, which that review saw =====\ngit --attr-source=${BASE} diff ${OLD} ${HEAD}`,
  ].join('\n\n') + '\n');
});

test('a rewritten branch keeps the previous review but gets no diff since it', async () => {
  const text = await run([claudeComment(OLD, 'clean')], { ancestor: false });
  assert.match(text, /not an ancestor of this head/);
  assert.doesNotMatch(text, /The changes since/);
});

test('a review of this very head, one without a verdict, or no comments at all leave only the pull request', async () => {
  for (const comments of [[claudeComment(HEAD, 'findings')], [claudeComment(OLD, 'unavailable')], []]) {
    assert.equal(await run(comments), `${PR}\n`);
  }
});

test('rulings come newest first within a budget, and a long description is cut', async () => {
  const text = await run([ruling(OLD, 'o', 'first', '2026-10-19T11:00:00Z'), ruling(OLD, 'o', 'x'.repeat(9000)), ruling(HEAD, 'o', 'latest')], { body: 'y'.repeat(9000) });
  assert.match(text, /^y{8000}\n… cut at 8000 characters$/m);
  assert.match(text, /=====\nlatest\n\n===== The ruling of the owner on commit bbbbbbb, 2026-10-19 =====\nfirst\n$/);
  assert.doesNotMatch(text, /xxxx/);
});

const WHOLE = 'VERDICT: FINDINGS\n1. [P1] a.js:1 — bug\nNot reviewed: none';

test('a later push whose previous review read its whole diff is reviewed from that review\'s commit', async () => {
  const text = await run([claudeComment(OLD, 'findings', WHOLE)]);
  assert.deepEqual(outputs, { since: OLD, since_bases: BASE, previous: '1. [P1] a.js:1 — bug' });
  assert.match(text, /=====\nVERDICT: FINDINGS\n1\. \[P1\] a\.js:1 — bug\nNot reviewed: none\n\n===== The changes since commit bbbbbbb, which that review saw, are the diff under review: \.\/\.ai-review\.diff =====\n$/);
  assert.doesNotMatch(text, /git --attr-source/);
});

test('a review that left files unread, or a rewritten branch, brings back the whole diff', async () => {
  for (const [comment, ancestor] of [
    [claudeComment(OLD, 'clean', 'VERDICT: CLEAN\nNot reviewed: uv.lock'), true],
    [claudeComment(OLD, 'findings', 'VERDICT: FINDINGS\n1. [P1] a.js — not reviewed: the execution record shows no successful Read of these lines\nNot reviewed: none'), true],
    [claudeComment(OLD, 'clean', 'VERDICT: CLEAN\nNot reviewed: none'), false],
    [claudeComment(OLD, 'clean', 'VERDICT: CLEAN'), true],
  ]) {
    const text = await run([comment], { ancestor });
    assert.deepEqual(outputs, {}, comment.body);
    assert.doesNotMatch(text, /the diff under review/);
    if (ancestor) assert.match(text, /The changes since commit bbbbbbb, which that review saw =====\ngit --attr-source/);
  }
});

test('a narrowed review gets the previous findings to carry over, unless the owner ruled on that commit', async () => {
  await run([claudeComment(OLD, 'findings', WHOLE), ruling(OLD, 'stranger')]);
  assert.deepEqual(outputs, { since: OLD, since_bases: BASE, previous: '1. [P1] a.js:1 — bug' });
  await run([claudeComment(OLD, 'findings', WHOLE), ruling(OLD)]);
  assert.deepEqual(outputs, { since: OLD, since_bases: BASE });
});

test('a branch that merged its base since the reviewed commit brings back the whole diff', async () => {
  const text = await run([claudeComment(OLD, 'findings', WHOLE)], { merged: true });
  assert.deepEqual(outputs, {});
  assert.match(text, /The changes since commit bbbbbbb, which that review saw =====\ngit --attr-source/);
});

test('the previous findings are given as the review wrote them, without the scrub of the posted comment', async () => {
  const scrubbed = 'VERDICT: FINDINGS\n1. [P1] packages/@\u200bacme/a.js:9 — &lt;!-- x — y → z — w\nNot reviewed: none';
  await run([claudeComment(OLD, 'findings', scrubbed)]);
  assert.equal(outputs.previous, '1. [P1] packages/@acme/a.js:9 — <!-- x — y → z — w');
});

test('a ruling older than the previous review result does not drop its findings', async () => {
  await run([claudeComment(OLD, 'findings', WHOLE, '2026-10-20T12:00:00Z'), ruling(OLD)]);  // a re-run after the ruling
  assert.deepEqual(outputs, { since: OLD, since_bases: BASE, previous: '1. [P1] a.js:1 — bug' });
});

test('a review whose diff was taken from other merge bases, or that recorded none, brings back the whole diff', async () => {
  for (const bases of ['', 'e'.repeat(40), `${BASE},${'e'.repeat(40)}`]) {
    const text = await run([claudeComment(OLD, 'findings', WHOLE, undefined, bases)]);
    assert.deepEqual(outputs, {}, bases);
    assert.match(text, /The changes since commit bbbbbbb, which that review saw =====\ngit --attr-source/);
  }
});

test('a posted review the scrub redacted is not narrowed from: it may have lost finding lines', async () => {
  await run([claudeComment(OLD, 'findings', 'VERDICT: FINDINGS\n1. [P1] lib/pem.js:12 — x — y → z — [redacted]\nNot reviewed: none')]);
  assert.deepEqual(outputs, {});
});
