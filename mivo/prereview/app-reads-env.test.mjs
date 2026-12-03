// round.mjs 的 setupEnv / loadConfig:Mini 经 GitHub App 分流时去掉 viewer 与 fork 名读取。
// 做法同 protected-check.test.mjs:从 round.mjs 抽出具名函数放进 vm,依赖用替身。
import test from 'node:test';
import { loadRepoProfile } from '../lib/repo-profile.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { validateViewerLogin, parseViewerAliases } from '../../review-pr/scripts/reviewer-identity.mjs';

const source = readFileSync(new URL('./round.mjs', import.meta.url), 'utf8');
const extract = (name) => {
  const declaration = new RegExp(`^function ${name}\\([^)]*\\) \\{[\\s\\S]*?^\\}`, 'm').exec(source)?.[0];
  assert.ok(declaration, `round.mjs 里找不到函数 ${name}`);
  return declaration;
};
const base = { mode: 'live', repoRoot: '/r', stateDir: '/s', workflowRepo: 'o/r', workflowRef: 'main', logDir: '/l', targetRepo: 'o/r' };

function setupEnv(config, env = {}) {
  const sandbox = { process: { env }, join: (...parts) => parts.join('/'), HERE: '/here', run: () => ({ stdout: '' }) };
  vm.runInNewContext(`${extract('setupEnv')}\nglobalThis.result = setupEnv(${JSON.stringify(config)});`, sandbox);
  return sandbox.result;
}
function loadConfig(config) {
  const sandbox = { process: { argv: ['node', 'round.mjs', '--config', 'x.json'] }, readJson: () => ({ ...config }), resolve: (p) => p, validateViewerLogin, parseViewerAliases, MODES: ['dry-run', 'sandbox', 'live'] };
  vm.runInNewContext(`${extract('loadConfig')}\nglobalThis.load = loadConfig;`, sandbox);
  return sandbox.load();
}

test('Mini 的子脚本收到新仓档案和规则文件，而不是继承旧仓设置', () => {
  const profile = loadRepoProfile('xindong/cindy-mivo-plugin');
  const env = setupEnv({ ...base, targetRepo: profile.repo, profile }, { REVIEW_PR_TARGET_REPO: 'xindong/mivo-canvas-plugin', REVIEW_PR_RULES_FILE: '/old' });
  assert.equal(env.REVIEW_PR_TARGET_REPO, 'xindong/cindy-mivo-plugin');
  assert.match(env.REVIEW_PR_RULES_FILE, /xindong__cindy-mivo-plugin\/pr-rules\.json$/);
});

test('配了 viewerLogin:脚本环境带 REVIEW_PR_VIEWER_LOGIN,快照不读 fork 名', () => {
  const env = setupEnv({ ...base, viewerLogin: 'ExampleUser' });
  assert.equal(env.REVIEW_PR_VIEWER_LOGIN, 'ExampleUser');
  assert.equal(env.REVIEW_PR_SNAPSHOT_FORK_NAME, '0');
});

test('没配 viewerLogin:不从 launchd 环境继承 REVIEW_PR_VIEWER_LOGIN', () => {
  const env = setupEnv(base, { REVIEW_PR_VIEWER_LOGIN: 'Inherited' });
  assert.equal(Object.hasOwn(env, 'REVIEW_PR_VIEWER_LOGIN'), false);
  assert.equal(env.REVIEW_PR_SNAPSHOT_FORK_NAME, '0');
});

test('viewerLogin 格式不对时启动即报错', () => {
  assert.equal(loadConfig({ ...base, viewerLogin: 'ExampleUser' }).viewerLogin, 'ExampleUser');
  for (const bad of ['', 'a b', '-x', 'x'.repeat(40), 7]) {
    assert.throws(() => loadConfig({ ...base, viewerLogin: bad }), /viewerLogin/);
  }
  assert.equal(loadConfig(base).viewerLogin, undefined);
});

test('配了 branchProtectionCacheMs:脚本环境带缓存时长;没配不从 launchd 环境继承', () => {
  assert.equal(setupEnv({ ...base, branchProtectionCacheMs: 600000 }).REVIEW_PR_BRANCH_PROTECTION_CACHE_MS, '600000');
  const none = setupEnv(base, { REVIEW_PR_BRANCH_PROTECTION_CACHE_MS: '999' });
  assert.equal(Object.hasOwn(none, 'REVIEW_PR_BRANCH_PROTECTION_CACHE_MS'), false);
  const zero = setupEnv({ ...base, branchProtectionCacheMs: 0 }, { REVIEW_PR_BRANCH_PROTECTION_CACHE_MS: '999' });
  assert.equal(Object.hasOwn(zero, 'REVIEW_PR_BRANCH_PROTECTION_CACHE_MS'), false);
});

test('branchProtectionCacheMs 不是 0–3600000 的整数时启动即报错', () => {
  assert.equal(loadConfig({ ...base, branchProtectionCacheMs: 600000 }).branchProtectionCacheMs, 600000);
  for (const bad of [-1, 1.5, '600000', 3_600_001, null]) {
    assert.throws(() => loadConfig({ ...base, branchProtectionCacheMs: bad }), /branchProtectionCacheMs/);
  }
  assert.equal(loadConfig(base).branchProtectionCacheMs, undefined);
});

test('maxParallel / dailyCap(#142):不填用默认;0、负数、非数字、小数启动即报错并写出字段名;maxParallel 上限 40', () => {
  const loaded = loadConfig(base);
  assert.equal(loaded.maxParallel, 3);
  assert.equal(loaded.dailyCap, 30);
  assert.equal(loaded.runnerLabel, 'mivo-review');
  assert.equal(loadConfig({ ...base, maxParallel: 40, dailyCap: 400 }).maxParallel, 40);
  for (const key of ['maxParallel', 'dailyCap']) {
    for (const bad of [0, -1, 'abc', '5', 2.5, null]) {
      assert.throws(() => loadConfig({ ...base, [key]: bad }), new RegExp(key), `${key}=${JSON.stringify(bad)}`);
    }
  }
  assert.throws(() => loadConfig({ ...base, maxParallel: 41 }), /maxParallel 须是1–40 的整数:41/);
  assert.throws(() => loadConfig({ ...base, runnerLabel: 'a b' }), /runnerLabel/);
});

test('viewerLogin 可以写 bot 的 REST 形态 praisebuild[bot];viewerAliases 同样接受', () => {
  const loaded = loadConfig({ ...base, viewerLogin: 'praisebuild[bot]', viewerAliases: ['PraiseZhu', 'praise-reviewer[bot]'] });
  assert.equal(loaded.viewerLogin, 'praisebuild[bot]');
  assert.deepEqual(loaded.viewerAliases, ['PraiseZhu', 'praise-reviewer[bot]']);
});

test('viewerAliases 非数组或含非法登录名时启动即报错并写出字段名;缺 viewerLogin 时两个字段名都写出', () => {
  for (const bad of ['PraiseZhu', {}, 7, null]) {
    assert.throws(() => loadConfig({ ...base, viewerLogin: 'x', viewerAliases: bad }), /viewerAliases/, JSON.stringify(bad));
  }
  assert.throws(() => loadConfig({ ...base, viewerLogin: 'x', viewerAliases: ['ok', 'bad name'] }), /viewerAliases\[1\]/);
  assert.throws(() => loadConfig({ ...base, viewerLogin: 'x', viewerAliases: [3] }), /viewerAliases\[0\]/);
  assert.throws(() => loadConfig({ ...base, viewerAliases: ['PraiseZhu'] }), (error) => /viewerAliases/.test(error.message) && /viewerLogin/.test(error.message));
  assert.deepEqual(loadConfig({ ...base, viewerAliases: [] }).viewerAliases, []);
  assert.equal(loadConfig(base).viewerAliases, undefined);
});

test('配了 viewerAliases:脚本环境带 JSON 数组;没配或为空不从 launchd 环境继承', () => {
  const env = setupEnv({ ...base, viewerLogin: 'praisebuild[bot]', viewerAliases: ['PraiseZhu'] });
  assert.equal(env.REVIEW_PR_VIEWER_ALIASES, '["PraiseZhu"]');
  for (const config of [base, { ...base, viewerAliases: [] }]) {
    const none = setupEnv(config, { REVIEW_PR_VIEWER_ALIASES: '["Inherited"]' });
    assert.equal(Object.hasOwn(none, 'REVIEW_PR_VIEWER_ALIASES'), false);
  }
});
