import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { MINI_CONFIG_REL } from '../lib/common.mjs';
import { localPath, runMergeCutover } from './cutover-apply.mjs';
import { checkSecrets, checkTeamRules, executeMergeGitHub, fromList, mergeApprovals, mergeChecks, readCutoverPr, readGitHubState, readReviewSkillSha, readyLabel, request,
  toLiveReviewStep, toMergeGitHubPlan, toReviewShutdown } from './cutover-apply-github.mjs';
import { executeMini, hasMergePolicyRepo, prepareMiniStep, readMergeMini, toLiveMiniStep, toMergePolicyShutdownStep } from './cutover-apply-mini.mjs';
import { batchReady, onlineRunnerSeats, toRunnerBatch, toRunnerStep, waitForSeats } from './cutover-apply-server.mjs';
import { toCutoverInventory } from './cutover-apply-cindy.mjs';
import { verifyPraiseBuildRoutes } from './cutover-apply-praisebuild.mjs';

const gh = (endpoint) => request({ method: 'GET', endpoint });
const policyRepo = 'repos/PraiseZhu/praise-merge';
const shaPattern = /^[a-f0-9]{40}$/;
const requiredAdmins = ['MagicLizi', 'aj0928', 'kirozeng', 'zhongxingtian-ai'];

function checkAdmins(manifest) {
  if (manifest.rehearsal) return;
  const root = 'repos/' + manifest.newRepo + '/collaborators/';
  const missing = requiredAdmins.filter((login) => gh(root + login + '/permission')?.permission !== 'admin');
  if (missing.length) throw new Error('新仓 admin 尚未齐全：' + missing.join('、'));
}

function getInstallation(repo, name) {
  const key = name === 'PraiseBuild' ? 'GITHUB_PRAISEBUILD_APP_KEY' : 'GITHUB_PRAISE_MERGE_APP_KEY';
  const appId = name === 'PraiseBuild' ? '5356284' : '5642127';
  const code = [
    'const { createSign } = require("node:crypto"), { spawnSync } = require("node:child_process");',
    'const [key, iss, repo] = process.argv.slice(1);',
    'const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");',
    'const iat = Math.floor(Date.now() / 1000) - 60;',
    'const payload = encode({ alg: "RS256", typ: "JWT" }) + "." + encode({ iat, exp: iat + 540, iss });',
    'const jwt = payload + "." + createSign("RSA-SHA256").update(payload).sign(process.env[key], "base64url");',
    'const { [key]: ignored, ...env } = process.env;',
    'const result = spawnSync("gh", ["api", "--method", "GET", "repos/" + repo + "/installation", "--jq", ".id"],',
    '  { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: { ...env, GH_TOKEN: jwt }, timeout: 15000 });',
    'if (result.status !== 0) process.exit(1); process.stdout.write(result.stdout);',
  ].join('\n');
  const result = spawnSync('agent-secret', ['run', key, '--', process.execPath, '-e', code, key, appId, repo],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 25_000 });
  const id = Number(result.stdout?.trim());
  if (result.status !== 0 || !Number.isSafeInteger(id) || id < 1) throw new Error(name + ' 在新仓的安装未核实；请管理员确认已安装且凭据可用');
  return id;
}

export function checkMergeIntakePolicy(policy) {
  if (!policy) throw new Error('合并伙伴新仓策略模板缺失');
  const intake = policy.auto_intake;
  if (intake?.label !== readyLabel) throw new Error('合并伙伴的新仓接单标签未对齐 ' + readyLabel);
  if (!Array.isArray(intake.label_actors) || intake.label_actors.length !== 1 || intake.label_actors[0] !== 'praisebuild[bot]') {
    throw new Error('合并伙伴的新仓接单标签写入者必须仅为 praisebuild[bot]');
  }
  if (policy.mivo_require_non_admin_approval !== true) throw new Error('合并伙伴的新仓策略未启用区分 admin 与非 admin 的批准门');
}

function readMiniDependencies(manifest) {
  const pulls = manifest.rehearsal ? [] : [61, 62].map((number) => {
    const pr = gh(policyRepo + '/pulls/' + number);
    if (!pr.merged || !shaPattern.test(pr.merge_commit_sha ?? '')) throw new Error('合并伙伴 #' + number + ' 未合入；Mini 不可迁移');
    return pr.merge_commit_sha;
  });
  const rehearsalRef = '77c76d7327d085aaa4df8b5864a406879fa325c4';
  let routerRelease;
  if (!manifest.rehearsal) {
    const pr = gh('repos/PraiseZhu/Review-PR/pulls/269');
    if (!pr.merged || !shaPattern.test(pr.merge_commit_sha ?? '')) throw new Error('Review-PR #269 未合入；Mini 不可迁移');
    routerRelease = pr.merge_commit_sha;
  }
  return { routerRelease, readMergePolicy: (deployed) => {
    const raw = gh(policyRepo + '/contents/config/policy.example.json?ref=' + (manifest.rehearsal ? rehearsalRef : deployed));
    const policy = JSON.parse(Buffer.from(raw.content, 'base64').toString('utf8')).repos['xindong/cindy-mivo-plugin'];
    checkMergeIntakePolicy(policy);
    return policy;
  }, verifyMergeVersion: (deployed) => pulls.every((sha) => sha === deployed || gh(policyRepo + '/compare/' + sha + '...' + deployed)?.status === 'ahead') };
}

function checkSelfTestPr(manifest) {
  const pr = gh('repos/' + manifest.newRepo + '/pulls/' + manifest.selfTestPr);
  if (pr.state !== 'open' || pr.draft || pr.base?.ref !== manifest.defaultBranch || !shaPattern.test(pr.head?.sha ?? '')) {
    throw new Error('自测 PR #' + manifest.selfTestPr + ' 须为新仓内可审的开放 PR（非 Draft，目标 main）');
  }
  return pr.head.sha;
}

export function verifySelfTestResult(result, { manifest, head, skillSha, firstBatch }) {
  return result?.pr === manifest.selfTestPr && result.head === head && result.reviewed === true && result.reviewClean === true &&
    result.enteredReview === true && result.errors?.length === 0 && result.mivo?.reportComplete === true &&
    result.mivo.targetRepo === manifest.newRepo && result.mivo.skillSha === skillSha && result.mivo.serverMode === 'dry-run' &&
    new Set(Array.from({ length: firstBatch }, (_, i) => 'mivo-review-l20-1-' + (i + 1))).has(result.mivo.runnerName);
}

async function waitForSelfTest({ manifest, home, skillSha, head, started }) {
  const deadline = started + manifest.server.timeoutSeconds * 1000;
  const { selfTestPr, newRepo } = manifest;
  const commonDir = localPath(home, 'mivo-prereview/repos/mivo/.git');
  const state = 'mivo-prereview/state/mivo/' + createHash('sha256').update(commonDir).digest('hex').slice(0, 20);
  while (Date.now() < deadline) {
    const stateDir = localPath(home, state, { missing: true });
    const rounds = fs.existsSync(stateDir) ? fs.readdirSync(stateDir) : [];
    for (const name of rounds.filter((entry) => /^round-[A-Za-z0-9-]+$/.test(entry))) {
      const round = state + '/' + name;
      const file = localPath(home, round + '/results/pr-' + selfTestPr + '.json', { missing: true });
      const intent = localPath(home, round + '/dispatch-intent-' + selfTestPr + '.json', { missing: true });
      if (!fs.existsSync(file) || !fs.existsSync(intent) || fs.statSync(file).mtimeMs < started) continue;
      const result = JSON.parse(fs.readFileSync(file, 'utf8'));
      const dispatched = JSON.parse(fs.readFileSync(intent, 'utf8'));
      const id = String(result.mivo?.runId ?? '');
      if (dispatched.pr !== selfTestPr || dispatched.head !== head || result.runId !== dispatched.roundId ||
          !/^\d+$/.test(id) || Date.parse(dispatched.intentAt) < started) continue;
      const run = gh('repos/' + newRepo + '/actions/runs/' + id);
      if (run.event !== 'workflow_dispatch' || run.path?.split('@')[0] !== '.github/workflows/review-pr.yml' ||
          run.display_title !== 'review-pr #' + selfTestPr + ' ' + dispatched.dispatchId || Date.parse(run.created_at) + 1000 < started) continue;
      if (run.status !== 'completed') continue;
      if (run.conclusion !== 'success' || !verifySelfTestResult(result, { manifest, head, skillSha, firstBatch: manifest.server.firstBatch }) ||
          checkSelfTestPr(manifest) !== head) throw new Error('自测 #' + selfTestPr + ' 未通过（run ' + id + '）；保留 dry-run');
      console.log('Mini 判门及服务器自测通过：#' + selfTestPr + ' ' + head + '，run ' + id);
      return;
    }
    await delay(Math.max(0, Math.min(15_000, deadline - Date.now())));
  }
  throw new Error('自测 #' + selfTestPr + ' 没有本轮同 head 的完整证据；保留 dry-run');
}

export function showMergePlan(manifest) {
  console.log('# 新仓切换 ' + manifest.oldRepo + ' → ' + manifest.newRepo);
  console.log('Mini 前置：暂停分流使用方，按 Review-PR #269 已合入的固定 SHA 备份并安装三个 App 的六个分流文件，逐文件 cmp、检查 bin/gh 可执行，再写同一 SHA 的 VERSION；不动 config.json、state/ 或停用开关。');
  console.log('GitHub（先审查链路、后 Slack/致谢）→ runner 第一批 → Mini dry-run → 自测 #' + manifest.selfTestPr +
    ' → 转 live → 先让合并伙伴停接老仓再停老仓三项审查工作流 → runner 第二批。只新增 A/B 规则，不改新仓团队规则。');
  console.log('A/B 规则示例（经用户与新仓团队确认后填入 mergeRules）：\n' + JSON.stringify([mergeChecks, mergeApprovals], null, 2));
  for (const batch of [1, 2]) console.log(toRunnerBatch(manifest, batch).body);
  console.log(JSON.stringify(toCutoverInventory(), null, 2));
  return 0;
}

export function previewMerge(manifest, mini) {
  const items = [];
  const check = (item, action) => {
    try { items.push({ item, status: 'ok', detail: action() }); }
    catch (error) { items.push({ item, status: 'blocked', detail: error.message }); }
  };
  const repo = 'repos/' + manifest.newRepo;
  check('用户与团队核准的 A/B 清单', () => {
    if (!manifest.rehearsal && !manifest.mergeRules) throw new Error('清单的 mergeRules 仍未填写');
    return '已填写；实际内容在 GitHub 计划中校验';
  });
  check('新仓管理员权限', () => {
    const info = gh(repo);
    if (info.permissions?.admin !== true || info.archived || info.default_branch !== 'main') throw new Error('需要新仓 admin 且 main 未归档');
    return 'admin';
  });
  let skillSha;
  let praiseBuildId;
  check('Review-PR main 的新仓档案', () => { skillSha = readReviewSkillSha(manifest); return skillSha; });
  const prs = new Map();
  for (const pr of [manifest.reviewPr, manifest.slackPr]) check('迁移 PR #' + pr, () => {
    const status = readCutoverPr(manifest, pr, { readinessOnly: true });
    prs.set(pr, status);
    return status.head;
  });
  check('自测 PR #' + manifest.selfTestPr, () => checkSelfTestPr(manifest));
  if (!manifest.rehearsal) {
    check('新仓 admin 名单', () => { checkAdmins(manifest); return '已齐全'; });
    check('PraiseBuild', () => { praiseBuildId = getInstallation(manifest.newRepo, 'PraiseBuild'); return praiseBuildId; });
    check('Praise Merge', () => getInstallation(manifest.newRepo, 'Praise Merge'));
  }
  check('GitHub 配置与回滚前提', () => {
    const state = readGitHubState(manifest);
    checkTeamRules(state);
    if (!manifest.rehearsal && !state.orgSecrets.some(({ name }) => name === 'ANTHROPIC_API_KEY')) throw new Error('新仓不可见组织 secret ANTHROPIC_API_KEY');
    if (!skillSha || prs.size !== 2) return '核对完成；请先解除 skill SHA / 迁移 PR 的阻断';
    const steps = toMergeGitHubPlan(manifest, state, { skillSha, reviewPr: prs.get(manifest.reviewPr), slackPr: prs.get(manifest.slackPr) });
    checkSecrets(steps, manifest);
    toReviewShutdown(manifest, state);
    return steps.filter(({ skip }) => !skip).length + ' 个计划步骤（未写入）';
  });
  if (fs.existsSync(localPath(mini.home, MINI_CONFIG_REL, { missing: true }))) check('Mini 实例和合并伙伴的部署版本', () => {
    const dependency = readMiniDependencies(manifest);
    const deployed = fs.readFileSync(localPath(mini.home, 'praise-merge-runtime/VERSION'), 'utf8').trim();
    if (!dependency.verifyMergeVersion(deployed)) throw new Error('Mini 未部署含 #52/#61 的版本');
    if (skillSha && (praiseBuildId || manifest.rehearsal)) {
      readMergeMini(manifest, mini, { ...dependency, skillSha, praiseBuildId });
    }
    return deployed;
  });
  try {
    const rules = fromList(repo + '/rulesets?includes_parents=true');
    const enabled = rules.some(({ name, enforcement }) => name === 'mivo-team-boundaries' && enforcement === 'active');
    items.push({ item: 'mivo-team-boundaries', status: enabled ? 'blocked' : 'ok', detail: enabled
      ? '已启用；与 A/B 方案冲突，须先由新仓团队处理，工具不改不删' : '未启用' });
  } catch (error) { items.push({ item: 'mivo-team-boundaries', status: 'blocked', detail: '查不了：' + error.message }); }
  return items;
}

export async function runOldRepoShutdown(append, { manifest, shutdown, home }) {
  await append('mini', [toMergePolicyShutdownStep(manifest, home)]);
  await append('github', shutdown);
}

export async function applyMerge({ manifest, segment, mini, yes }) {
  if (!yes) return showMergePlan(manifest);
  if (manifest.rehearsal && (!mini.isolated || segment !== 'github' && !mini.installer)) throw new Error('演练只能在隔离 HOME 执行，Mini 必须用替身安装器');
  if (!manifest.rehearsal && (segment !== 'all' || !manifest.migrationStart)) throw new Error('生产换仓须有迁移开始时间，且只能 --apply all --yes');
  if (!manifest.rehearsal && (mini.isolated || process.platform !== 'darwin')) throw new Error('生产换仓仅限 Mini 本机');
  const skillSha = readReviewSkillSha(manifest);
  const state = readGitHubState(manifest);
  checkTeamRules(state);
  const reviewPr = readCutoverPr(manifest, manifest.reviewPr);
  const slackPr = readCutoverPr(manifest, manifest.slackPr);
  if (slackPr.merged && !reviewPr.merged) throw new Error('两个迁移 PR 的合入顺序异常');
  const githubSteps = segment !== 'mini' ? toMergeGitHubPlan(manifest, state, { skillSha, reviewPr, slackPr }) : [];
  checkSecrets(githubSteps, manifest);
  let praiseBuildId;
  if (!manifest.rehearsal) {
    checkAdmins(manifest);
    praiseBuildId = getInstallation(manifest.newRepo, 'PraiseBuild');
    getInstallation(manifest.newRepo, 'Praise Merge');
    if (!state.orgSecrets.some(({ name }) => name === 'ANTHROPIC_API_KEY')) throw new Error('新仓不可见组织 secret ANTHROPIC_API_KEY');
  }
  const miniSteps = segment === 'github' ? [] : readMergeMini(manifest, mini, { ...readMiniDependencies(manifest), skillSha, praiseBuildId });
  const all = segment === 'all';
  const finishedSeats = all && batchReady(onlineRunnerSeats(manifest), manifest.server.seats);
  const shutdown = all ? toReviewShutdown(manifest, state) : [];
  const mergeOldRepoActive = all && hasMergePolicyRepo(mini.home, manifest.oldRepo);
  if (all && [...githubSteps, ...miniSteps, ...shutdown].every(({ skip }) => skip) &&
      !mergeOldRepoActive &&
      finishedSeats &&
      JSON.parse(fs.readFileSync(localPath(mini.home, MINI_CONFIG_REL), 'utf8')).mode === 'live') {
    console.log('已迁移：0 写入');
    return 0;
  }
  if (!all && [...githubSteps, ...miniSteps].every(({ skip }) => skip)) { console.log('已配置：0 写入'); return 0; }
  if (all && !miniSteps.some(({ operation }) => operation?.type === 'installer')) {
    throw new Error('部分迁移已执行；请先核对旧迁移记录后回滚，不以另一轮结果直接转 live');
  }
  if (all && finishedSeats) throw new Error('新仓座位已全部在线，但尚未完整迁移；请先核对既有迁移记录');
  const serverFirst = all ? toRunnerStep(manifest, 1) : null;
  const serverSecond = all ? toRunnerStep(manifest, 2) : null;
  const head = all ? checkSelfTestPr(manifest) : null;
  const memory = {};
  return runMergeCutover({ manifest, segment, ...mini,
    prepare: (step, directory, index) => prepareMiniStep(step, mini.home, directory, index),
    execute: (kind, op) => kind === 'mini' ? executeMini(op, mini) : executeMergeGitHub(op, manifest, memory),
    phases: async (append) => {
      await append('github', githubSteps);
      if (all) { await append('github', [serverFirst]); await waitForSeats(manifest, 1); }
      const started = Date.now();
      await append('mini', miniSteps);
      if (!all) return;
      if (!manifest.rehearsal) verifyPraiseBuildRoutes({ home: mini.home, manifest });
      await waitForSelfTest({ manifest, home: mini.home, skillSha, head, started });
      if (!manifest.rehearsal) verifyPraiseBuildRoutes({ home: mini.home, manifest });
      await append('github', [toLiveReviewStep(manifest, readGitHubState(manifest))]);
      await append('mini', [toLiveMiniStep(mini.home)]);
      await runOldRepoShutdown(append, { manifest, shutdown, home: mini.home });
      await append('github', [serverSecond]);
      await waitForSeats(manifest, 2);
    },
  });
}
