// interactive-target.test.mjs — [MIVO-PATCH interactive-target] 交互运行(没设 REVIEW_PR_TARGET_REPO)按 origin 选目标仓档案。
// 来源:原个人技能仓 #60「审查技能识别 Cindy Mivo 新仓」。Mini 与服务器总是设 REVIEW_PR_TARGET_REPO,这里另证明设了它时行为不变。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const LIB = new URL('./lib.mjs', import.meta.url).href;
const script = (name) => fileURLToPath(new URL(name, import.meta.url));
const NEW_REPO = 'xindong/cindy-mivo-plugin';
const OLD_REPO = 'xindong/mivo-canvas-plugin';

function withRepo(origin, run) {
  const dir = mkdtempSync(join(tmpdir(), 'review-pr-target-'));
  const repo = join(dir, 'repo');
  const state = join(dir, 'state');
  try {
    for (const args of [['init', '--quiet', repo], ['-C', repo, 'remote', 'add', 'origin', `https://github.com/${origin}.git`]]) {
      const r = spawnSync('git', args, { encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
    }
    const env = { ...process.env, REVIEW_PR_STATE_DIR: state, GH_TOKEN: '', GITHUB_TOKEN: '' };
    for (const key of ['REVIEW_PR_TARGET_REPO', 'REVIEW_PR_RULES_FILE', 'REVIEW_PR_REPO_ROOT']) delete env[key];
    // gh 一律失败并记下调用:证明拦截发生在任何 GitHub 读写之前。
    const bin = join(dir, 'bin');
    const calls = join(dir, 'gh-calls.log');
    spawnSync('mkdir', ['-p', bin]);
    writeFileSync(join(bin, 'gh'), `#!/bin/sh\necho "$@" >> ${JSON.stringify(calls)}\nexit 1\n`, { mode: 0o755 });
    env.PATH = `${bin}:${env.PATH}`;
    run({ repo, env, ghCalls: () => (existsSync(calls) ? spawnSync('cat', [calls], { encoding: 'utf8' }).stdout.trim() : '') });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function evalLib(repo, env, body) {
  const r = spawnSync(process.execPath, ['--input-type=module', '-e',
    `import * as lib from ${JSON.stringify(LIB)}; const out = await (async () => { ${body} })(); process.stdout.write(JSON.stringify(out));`],
  { cwd: repo, env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  return JSON.parse(r.stdout);
}

test('interactive-target: 没设 REVIEW_PR_TARGET_REPO 时按 origin 选档案;新仓规则不被 REVIEW_PR_RULES_FILE 替换', () => {
  withRepo(NEW_REPO, ({ repo, env }) => {
    const env2 = { ...env, REVIEW_PR_RULES_FILE: fileURLToPath(new URL('../../tools/fixtures/upstream-pr-rules.json', import.meta.url)) };
    const out = evalLib(repo, env2, `const rules = lib.loadRules(); return { target: lib.reviewTargetRepo(), source: rules.maintainerSource,
      handoffDir: rules.handoffDir, external: rules.externalLabels, docs: lib.reviewRuleDocs() };`);
    assert.equal(out.target, NEW_REPO);
    assert.equal(out.source, 'repo-admins');
    assert.equal(out.handoffDir, 'modules/canvas/docs/pr/');
    assert.ok(out.external.includes('review:merge-ready'));
    assert.deepEqual(out.docs, { ruleMap: 'config/repos/xindong__cindy-mivo-plugin/rule-map.md',
      requiredRead: ['AGENTS.md', 'docs/team-collaboration.md', 'docs/repository-checks.md', '.github/CODEOWNERS', '.github/pull_request_template.md'] });
  });
  withRepo(OLD_REPO, ({ repo, env }) => {
    const out = evalLib(repo, env, `return { target: lib.reviewTargetRepo(), source: lib.loadRules().maintainerSource, docs: lib.reviewRuleDocs() };`);
    assert.equal(out.target, OLD_REPO);
    assert.equal(out.source, 'allowlist');
    assert.deepEqual(out.docs, { ruleMap: 'references/rule-map.md',
      requiredRead: ['AGENTS.md', 'docs/dev-rules/development-workflow.md', '.github/PULL_REQUEST_TEMPLATE.md'] });
  });
});

test('interactive-target: 设了 REVIEW_PR_TARGET_REPO 时只认它,不看 origin(Mini 与服务器的现行行为)', () => {
  withRepo(NEW_REPO, ({ repo, env }) => {
    const out = evalLib(repo, { ...env, REVIEW_PR_TARGET_REPO: OLD_REPO },
      `return { target: lib.reviewTargetRepo(), source: lib.loadRules().maintainerSource, docs: lib.reviewRuleDocs().ruleMap };`);
    assert.deepEqual(out, { target: OLD_REPO, source: 'allowlist', docs: 'references/rule-map.md' });
  });
});

test('interactive-target: origin 没有档案时沿用通用配置(老仓规则),与改动前相同', () => {
  withRepo('someone/elsewhere', ({ repo, env }) => {
    const out = evalLib(repo, env, `return { target: lib.reviewTargetRepo(), source: lib.loadRules().maintainerSource, docs: lib.reviewRuleDocs() };`);
    assert.deepEqual(out, { target: null, source: 'allowlist', docs: { ruleMap: 'references/rule-map.md',
      requiredRead: ['AGENTS.md', 'docs/dev-rules/development-workflow.md', '.github/PULL_REQUEST_TEMPLATE.md'] } });
  });
});

test('interactive-target: 新仓的 PR 不由 merge-reviewed-pr 合并,在任何 GitHub 调用前停下', () => {
  withRepo(NEW_REPO, ({ repo, env, ghCalls }) => {
    const r = spawnSync(process.execPath, [script('merge-reviewed-pr.mjs'), '7'], { cwd: repo, env, encoding: 'utf8' });
    assert.equal(r.status, 2, r.stdout + r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.merged, false);
    assert.deepEqual(out.failedChecks, ['此仓的 PR 由合并伙伴核对检查与模块负责人审批要求后合并']);
    assert.equal(ghCalls(), '');
  });
});

test('interactive-target: 维护者快照的权限来源与目标仓规则不一致时拒绝', () => {
  withRepo(NEW_REPO, ({ repo, env }) => {
    const out = evalLib(repo, env, `
      const snapshot = { version: lib.MAINTAINER_AUTHORITY_VERSION, repository: '${NEW_REPO}', runToken: 't', source: 'allowlist',
        teamMembers: [], allowlistedMembers: ['maintainer-a'], members: ['maintainer-a'] };
      try { lib.validateMaintainerAuthoritySnapshot(snapshot, { owner: 'xindong', repo: 'cindy-mivo-plugin', lockToken: 't' }); return null; }
      catch (e) { return e.message; }`);
    assert.match(out, /权限来源与目标仓规则不一致/);
  });
});
