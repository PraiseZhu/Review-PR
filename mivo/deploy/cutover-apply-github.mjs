import { spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { isReviewVariable, REQUIRED_SECRETS, toCanonicalJson, toStep } from './cutover-lib.mjs';
import { loadRepoProfile, ownsLabel } from '../lib/repo-profile.mjs';

const envName = 'slack-inbound';
const envSecret = 'MIVO_SLACK_BOT_TOKEN';
const encode = encodeURIComponent;
const api = (method, endpoint, body) => ({ method, endpoint, body });
const same = (left, right) => toCanonicalJson(left) === toCanonicalJson(right);
const isGlobalActor = (actor) => ['RepositoryRole', 'DeployKey', 'User'].includes(actor.actor_type);

function executeGh(args, options) {
  const result = spawnSync('gh', args, { encoding: 'utf8', timeout: 120_000, maxBuffer: 32 * 1024 * 1024, ...options });
  if (result.status !== 0) {
    const status = /HTTP (\d{3})/.exec(result.stderr ?? '')?.[1];
    const reason = status ? 'HTTP ' + status : (result.error?.code ?? '退出 ' + result.status);
    const error = new Error(reason);
    error.httpStatus = Number(status);
    throw error;
  }
  return result.stdout.trim();
}

export function request(operation, { pages = false, env } = {}) {
  const { method, endpoint, body } = operation;
  const args = ['api', '--method', method, endpoint];
  if (pages) args.push('--paginate', '--slurp');
  if (body !== undefined) args.push('--input', '-');
  try {
    const output = executeGh(args, { env, input: body === undefined ? undefined : JSON.stringify(body) });
    return output ? JSON.parse(output) : null;
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error(method + ' ' + endpoint + '：返回内容不是 JSON');
    error.message = method + ' ' + endpoint + '：' + error.message;
    throw error;
  }
}

const setSecretCode = [
  "const { spawnSync } = require('node:child_process');",
  "const [name, repo, environment, source] = process.argv.slice(1);",
  "const value = process.env[source]; if (!value) process.exit(2);",
  "const { [source]: ignored, ...env } = process.env;",
  "const args = ['secret', 'set', name, '-R', repo];",
  "if (environment) args.push('--env', environment);",
  "const result = spawnSync('gh', args, { env, input: value, stdio: ['pipe', 'ignore', 'ignore'], timeout: 120000 });",
  "process.exit(result.status === 0 ? 0 : 1);",
].join('\n');

export function executeGitHub(operation, manifest) {
  if (!operation.secret) return request(operation);
  const args = [operation.secret, manifest.newRepo, operation.environment ?? ''];
  if (manifest.rehearsal) {
    const cli = ['secret', 'set', args[0], '-R', args[1]];
    if (args[2]) cli.push('--env', args[2]);
    executeGh(cli, { input: 'CUTOVER_REHEARSAL_PLACEHOLDER_' + args[0] });
    return;
  }
  const result = spawnSync('agent-secret',
    ['run', operation.source ?? args[0], '--', process.execPath, '-e', setSecretCode, ...args, operation.source ?? args[0]],
    { stdio: 'ignore', timeout: 120_000 });
  if (result.status !== 0) throw new Error('agent-secret / gh secret set 失败（' + (result.error?.code ?? '退出 ' + result.status) + '，输出已隐藏）');
}

const allowedWorkflow = /^(merge-thanks(?:-stage)?|slack-issue-inbound|review-pr|review-model-check|review-watchdog)\.yml$/;

export function undoGitHub(operation, manifest) {
  if (operation?.type === 'merged-pr') {
    console.log('不会自动回退已合入的 PR；在独立 checkout 同步最新 main 后：git revert ' + operation.sha +
      '；再向 ' + manifest.newRepo + ' 提回退 PR（原 PR #' + operation.pr + '）');
    return;
  }
  if (operation?.type === 'runner-handoff') {
    console.log('runner 手工交接评论保留：新仓 #' + manifest.server.issue + '；请通知管理员停止后续操作。');
    return;
  }
  if (manifest.rulesMode === 'merge') {
    const oldRoot = 'repos/' + manifest.oldRepo + '/';
    const newRoot = 'repos/' + manifest.newRepo + '/';
    const endpoint = operation?.endpoint ?? '';
    const oldPath = endpoint.startsWith(oldRoot) ? endpoint.slice(oldRoot.length) : '';
    const newPath = endpoint.startsWith(newRoot) ? endpoint.slice(newRoot.length) : '';
    const workflow = /^actions\/workflows\/(merge-thanks(?:-stage)?|slack-issue-inbound|review-pr|review-model-check|review-watchdog)\.yml\/(enable|disable)$/;
    if ((operation.method === 'PUT' && (workflow.test(oldPath) || workflow.test(newPath))) ||
        (oldPath === 'actions/variables/MIVO_SLACK_INBOUND_ENABLED' && ['PATCH', 'DELETE'].includes(operation.method)) ||
        (operation.method === 'PATCH' && /^issues\/\d+$/.test(newPath) && operation.body?.state === 'closed')) {
      request(operation);
      return;
    }
  }
  const root = 'repos/' + manifest.newRepo + '/';
  const relative = operation?.endpoint?.startsWith(root) ? operation.endpoint.slice(root.length) : '';
  if (!['PUT', 'PATCH', 'DELETE', 'POST'].includes(operation?.method) ||
      !(/^(actions\/variables\/[A-Z0-9_]+|labels\/[^/]+|rulesets\/\d+|environments\/slack-inbound(\/deployment-branch-policies(\/\d+)?)?)$/.test(relative) ||
        (operation.secretCreated && operation.method === 'DELETE' &&
          /^(actions|environments\/slack-inbound)\/secrets\/[A-Z0-9_]+$/.test(relative)))) {
    throw new Error('回滚目标不在新仓换仓范围内');
  }
  if (manifest.rulesMode === 'merge' && relative.startsWith('rulesets/')) {
    if (operation.method !== 'DELETE' || !same(operation.expectedRule, mergeChecks) ||
        !same(comparableRuleSet(ruleBody(request(api('GET', operation.endpoint)))), comparableRuleSet(operation.expectedRule))) {
      throw new Error('目标不是本轮新增且未变化的 A 规则集（mivo-merge-checks），不删除');
    }
  }
  request(operation);
}

export const fromList = (endpoint, key, read = request) => {
  const result = read(api('GET', endpoint + (endpoint.includes('?') ? '&' : '?') + 'per_page=100'), { pages: true });
  if (!Array.isArray(result) || result.some((page) => !Array.isArray(key ? page[key] : page))) {
    throw new Error('列表结构不符：' + endpoint);
  }
  return result.flatMap((page) => key ? page[key] : page);
};

const ruleBody = ({ name, target, enforcement, conditions, rules, bypass_actors: actors }) => {
  if (!Array.isArray(actors) || !Array.isArray(rules) || !name || !target || !enforcement) {
    throw new Error('规则集详情缺少必要字段（需要有权读取 bypass actors）：' + name);
  }
  return { name, target, enforcement, ...(conditions ? { conditions } : {}), rules, bypass_actors: actors };
};

export function readGitHubState(manifest) {
  const source = 'repos/' + manifest.oldRepo;
  const destination = 'repos/' + manifest.newRepo;
  const newRepo = request(api('GET', destination));
  if (newRepo.archived || newRepo.default_branch !== manifest.defaultBranch ||
      newRepo.full_name?.toLowerCase() !== manifest.newRepo.toLowerCase() ||
      (manifest.rehearsal && newRepo.private !== true)) {
    throw new Error('新仓不存在、已归档、默认分支不符，或 rehearsal 目标不是私有仓');
  }
  const readRules = (base) => fromList(base + '/rulesets?includes_parents=true').map((summary) => {
    if (summary.source_type !== 'Repository') return summary;
    return { ...summary, body: ruleBody(request(api('GET', base + '/rulesets/' + summary.id))) };
  });
  const merge = manifest.rulesMode === 'merge';
  if (merge && newRepo.permissions?.admin !== true) throw new Error('换仓必须用新仓管理员身份');
  if (merge && manifest.rehearsal) {
    const oldRepo = request(api('GET', source));
    const viewer = request(api('GET', 'user'))?.login;
    if (!viewer || [oldRepo, newRepo].some((repo) => repo.private !== true || repo.owner?.type !== 'User' ||
        repo.owner?.login?.toLowerCase() !== viewer.toLowerCase())) throw new Error('演练的新旧仓都必须是当前用户的个人私有仓');
  }
  const oldRules = merge ? [] : readRules(source);
  const newRules = merge ? fromList(destination + '/rulesets?includes_parents=true').map((summary) =>
    summary.source_type === 'Repository' && summary.name === mergeChecks.name
      ? { ...summary, body: ruleBody(request(api('GET', destination + '/rulesets/' + summary.id))) } : summary) : readRules(destination);
  const environments = fromList(destination + '/environments', 'environments');
  const environment = environments.some(({ name }) => name === envName)
    ? request(api('GET', destination + '/environments/' + envName)) : null;
  const environmentRoot = destination + '/environments/' + envName;
  const oldVariables = fromList(source + '/actions/variables', 'variables');
  const newVariables = fromList(destination + '/actions/variables', 'variables');
  const watchdogVariable = newVariables.find(({ name }) => name === 'MIVO_REVIEW_WATCHDOG_ISSUE')?.value;
  return {
    oldRules, newRules, environment, oldVariables, newVariables,
    oldLabels: fromList(source + '/labels'),
    newLabels: fromList(destination + '/labels'),
    secrets: fromList(destination + '/actions/secrets', 'secrets'),
    environmentSecrets: environment ? fromList(environmentRoot + '/secrets', 'secrets') : [],
    branchPolicies: environment?.deployment_branch_policy?.custom_branch_policies
      ? fromList(environmentRoot + '/deployment-branch-policies', 'branch_policies') : [],
    ...(merge ? {
      oldWorkflows: fromList(source + '/actions/workflows', 'workflows'),
      newWorkflows: fromList(destination + '/actions/workflows', 'workflows'),
      issues: fromList(destination + '/issues?state=all', null)
        .filter(({ number, title }) => title === watchdogTitle || String(number) === watchdogVariable),
      orgSecrets: fromList(destination + '/actions/organization-secrets', 'secrets'),
    } : {}),
  };
}

const labelBody = ({ name, color, description }) => ({ name, color, description: description ?? '' });
// GitHub 读回 pull_request 规则时会补上这几项默认值（2026-12-08 实查 xindong/mivo-canvas-plugin 的 main-squash-only），
// 建规则时不传；只在等于默认值时去掉再比较，非默认值照常算不同。
// require_extra_approval_for_unattributed_changes 不能省：建规则时不传 GitHub 会填 true（2026-12-09 实测）。
const pullRequestDefaults = { dismissal_restriction: { enabled: false, allowed_actors: [] }, required_reviewers: [] };
const comparableRuleSet = (body) => ({
  ...body,
  rules: body.rules.map((rule) => {
    if (rule.type !== 'pull_request' || !rule.parameters) return rule;
    const parameters = Object.fromEntries(Object.entries(rule.parameters)
      .filter(([key, value]) => !Object.hasOwn(pullRequestDefaults, key) || !same(value, pullRequestDefaults[key])));
    return { ...rule, parameters };
  }),
});
const ruleStep = (oldRule, current, endpoint) => {
  const { body } = oldRule;
  if (current && same(comparableRuleSet(body), comparableRuleSet(current.body))) return toStep('规则集', body.name, current.body, body);
  return current
    ? toStep('规则集', body.name, current.body, body,
      api('PUT', endpoint + '/' + current.id, body), api('PUT', endpoint + '/' + current.id, current.body))
    : toStep('规则集', body.name, null, body, api('POST', endpoint, body), { method: 'DELETE', endpoint, responseId: 'id' });
};

function toEnvironmentBody(environment) {
  const body = { deployment_branch_policy: environment?.deployment_branch_policy ?? null };
  for (const rule of environment?.protection_rules ?? []) {
    if (rule.type === 'wait_timer') body.wait_timer = rule.wait_timer;
    else if (rule.type === 'required_reviewers') {
      body.reviewers = rule.reviewers.map(({ type, reviewer }) => ({ type, id: reviewer.id }));
      if (typeof rule.prevent_self_review === 'boolean') body.prevent_self_review = rule.prevent_self_review;
    } else if (rule.type !== 'branch_policy') {
      throw new Error('slack-inbound 含不支持安全回滚的保护规则：' + rule.type);
    }
  }
  return body;
}

export function toGitHubPlan(manifest, state) {
  const { oldRepo, newRepo, kind, defaultBranch, rehearsal, runnerLabel } = manifest;
  const root = 'repos/' + newRepo;
  const sameOwner = oldRepo.split('/')[0].toLowerCase() === newRepo.split('/')[0].toLowerCase();
  const rules = [];
  for (const rule of state.oldRules) {
    if (rule.source_type !== 'Repository') {
      rules.push(toStep('规则集', rule.name, rule.source_type, null, null, null, '不适用/人工：组织或企业管理员处理，不复制'));
      continue;
    }
    if (!sameOwner && rule.body.bypass_actors.some((actor) => !isGlobalActor(actor))) {
      if (!rehearsal) throw new Error('跨组织不可移植的规则集：' + rule.name + '（含组织身份绕过者，未写入任何 GitHub 设置）');
      rules.push(toStep('规则集', rule.name, rule.body, null, null, null, '不适用：跨组织 bypass actor，保留原样且不写入'));
      continue;
    }
    const current = state.newRules.find((entry) => entry.source_type === 'Repository' && entry.name === rule.name);
    rules.push(ruleStep(rule, current, root + '/rulesets'));
  }

  const steps = [];
  const variables = new Map(state.oldVariables.filter(({ name }) => isReviewVariable(name)).map(({ name, value }) => [name, value]));
  variables.set('MIVO_REVIEW_MODE', 'dry-run');
  variables.set('MIVO_REVIEW_RUNNER_LABEL', runnerLabel);
  if (kind === 'fresh') {
    if (manifest.rulesMode !== 'merge') {
      variables.delete('MIVO_REVIEW_WATCHDOG_ISSUE');
      steps.push(toStep('变量', 'MIVO_REVIEW_WATCHDOG_ISSUE', null, null, null, null, 'fresh：不抄旧 issue，人工设置新 issue'));
    }
  }
  const existing = new Map(state.newVariables.map(({ name, value }) => [name, value]));
  const variableRoot = root + '/actions/variables';
  for (const [name, value] of variables) {
    const before = existing.get(name);
    const endpoint = variableRoot + '/' + encode(name);
    const operation = before === value ? null : before === undefined
      ? api('POST', variableRoot, { name, value }) : api('PATCH', endpoint, { value });
    steps.push(toStep('变量', name, before ?? null, value, operation, before === undefined
      ? api('DELETE', endpoint) : api('PATCH', endpoint, { value: before })));
  }

  const addSecret = (name, current, environment) => {
    const target = environment ? environment + '/' + name : name;
    if (current.some((secret) => secret.name === name)) {
      steps.push(toStep('secret', target, '已存在', '保留', null, null, '已存在，人工确认；GitHub 不返回值'));
      return;
    }
    const endpoint = root + (environment ? '/environments/' + environment : '/actions') + '/secrets/' + name;
    steps.push(toStep('secret', target, '未设置', rehearsal ? '演练占位' : '从 agent-secret 注入',
      { secret: name, environment, ...(manifest.rulesMode === 'merge' && name === envSecret ? { source: 'SLACK_MIVO_BOT_TOKEN' } : {}) },
      { method: 'DELETE', endpoint, secretCreated: true }));
  };
  for (const name of REQUIRED_SECRETS) addSecret(name, state.secrets);

  const envRoot = root + '/environments/' + envName;
  const deployment = { protected_branches: false, custom_branch_policies: true };
  if (same(state.environment?.deployment_branch_policy, deployment)) {
    steps.push(toStep('环境', envName, deployment, deployment));
  } else {
    const oldBody = state.environment ? toEnvironmentBody(state.environment) : null;
    const newBody = { ...oldBody, deployment_branch_policy: deployment };
    steps.push(toStep('环境', envName, oldBody, newBody, api('PUT', envRoot, newBody),
      oldBody ? api('PUT', envRoot, oldBody) : api('DELETE', envRoot)));
  }
  const policyRoot = envRoot + '/deployment-branch-policies';
  const desired = { name: defaultBranch, type: 'branch' };
  const onDefault = state.branchPolicies.filter(({ name, type }) => name === defaultBranch && type === 'branch');
  if (onDefault.length > 1) throw new Error('slack-inbound 默认分支策略重复');
  steps.push(toStep('环境部署分支', envName, onDefault.length ? desired : null, desired,
    onDefault.length ? null : api('POST', policyRoot, desired),
    { method: 'DELETE', endpoint: policyRoot, responseId: 'id' }));
  for (const { id, name, type } of state.branchPolicies) {
    if (name === defaultBranch && type === 'branch') continue;
    const policy = { name, type };
    steps.push(toStep('环境部署分支', envName, policy, null, api('DELETE', policyRoot + '/' + id), api('POST', policyRoot, policy)));
  }
  addSecret(envSecret, state.environmentSecrets, envName);
  if (manifest.rulesMode === 'merge') {
    for (const name of ['MIVO_CHANGELOG_PAT', 'MIVO_CHANGELOG_LLM_KEY']) addSecret(name, state.environmentSecrets, envName);
  }

  for (const oldLabel of state.oldLabels) {
    const desired = labelBody(oldLabel);
    const current = state.newLabels.find((label) => label.name.toLowerCase() === desired.name.toLowerCase());
    const before = current ? labelBody(current) : null;
    const endpoint = root + '/labels/' + encode(desired.name);
    if (kind === 'transfer' || same(before, desired)) {
      steps.push(toStep('label', desired.name, before, desired, null, null,
        kind === 'transfer' && !same(before, desired) ? 'transfer 只核对：不一致' : undefined));
      continue;
    }
    steps.push(toStep('label', desired.name, before, desired,
      current ? api('PATCH', root + '/labels/' + encode(current.name), { ...desired, new_name: desired.name })
        : api('POST', root + '/labels', desired),
      current ? api('PATCH', endpoint, { ...before, new_name: before.name }) : api('DELETE', endpoint)));
  }
  return [...steps, ...rules];
}

export const REVIEW_SKILL_REPO = 'PraiseZhu/Review-PR';
// 新仓 review-watchdog.yml 只认这个标题、还开着、正文带这一行的 issue（.github/mivo-review/review-watchdog.mjs 的
// STATUS_ISSUE_TITLE、STATE_HEADING、checkStatusIssue）。看门狗每次写状态都整段重写正文，下面的标记会被冲掉，
// 重跑只按 MIVO_REVIEW_WATCHDOG_ISSUE 或标题认 issue，标记只留作「本脚本建的」来历。
const watchdogTitle = '审查前置看门狗状态';
const watchdogHeading = '看门狗状态(review-watchdog.yml 读写,请勿手改):';
const watchdogBody = '<!-- mivo-review-cutover:watchdog -->\n' + watchdogHeading;
const watchdogProblem = (issue) => issue.pull_request ? '不是 issue' : issue.title !== watchdogTitle ? '标题不是「' + watchdogTitle + '」'
  : issue.state !== 'open' ? '已关闭' : !String(issue.body ?? '').replace(/\r\n/g, '\n').includes(watchdogHeading)
    ? '正文里没有「' + watchdogHeading + '」这一行' : null;
const auditFiles = ['review-pr.yml', 'review-model-check.yml', 'review-watchdog.yml'];
const slackFiles = ['merge-thanks.yml', 'slack-issue-inbound.yml'];
const shaPattern = /^[0-9a-f]{40}$/;

const onMain = { target: 'branch', enforcement: 'active', conditions: { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } } };
const pullRequestRule = (parameters) => ({ type: 'pull_request', parameters: {
  allowed_merge_methods: ['squash'], dismiss_stale_reviews_on_push: false, require_code_owner_review: false,
  require_extra_approval_for_unattributed_changes: false,
  require_last_push_approval: false, required_approving_review_count: 0, required_review_thread_resolution: false, ...parameters,
} });
export const mergeChecks = { ...onMain, name: 'mivo-merge-checks', bypass_actors: [], rules: [
  { type: 'required_status_checks', parameters: { strict_required_status_checks_policy: true, do_not_enforce_on_create: false,
    required_status_checks: ['mivo-policy', 'mivo-verify', 'review-pr'].map((context) => ({ context, integration_id: 15368 })) } },
  pullRequestRule({}), { type: 'deletion' }, { type: 'non_fast_forward' },
] };
// 用户 2026-12-08 定：只建 A（三项检查过了协作者就能合，不要人工批准），不建批准规则集 B。
export const readyLabel = 'mivo-review:merge-ready';

export function checkTeamRules(state) {
  if (state.newRules.some(({ name, enforcement }) => name === 'mivo-team-boundaries' && enforcement === 'active')) {
    throw new Error('新仓 mivo-team-boundaries 已启用；可能加人工批准，和用户定的「三项检查过了就能合」不符，先请用户处理，工具不改不删');
  }
}

export function readReviewSkillSha(manifest, read = request) {
  const root = 'repos/' + REVIEW_SKILL_REPO;
  const sha = read(api('GET', root + '/commits/main'))?.sha;
  if (!shaPattern.test(sha ?? '')) throw new Error('Review-PR main 没有可用的 SHA');
  const repo = manifest.rehearsal ? 'xindong/cindy-mivo-plugin' : manifest.newRepo;
  const profile = 'review-pr/config/repos/' + repo.replace('/', '__') + '/profile.json';
  let blob;
  try {
    blob = read(api('GET', root + '/contents/' + profile + '?ref=' + sha));
    if (blob?.type !== 'file') throw new Error('缺少档案');
  } catch {
    throw new Error('Review-PR main ' + sha + ' 未含新仓档案：' + profile);
  }
  if (!manifest.rehearsal) {
    const configured = JSON.parse(Buffer.from(blob.content, 'base64').toString('utf8'));
    if (configured.mergeReadyLabel !== readyLabel || configured.externalLabels?.includes(readyLabel)) {
      throw new Error('Review-PR main 尚未配置审查机接单标签 ' + readyLabel + '；等待 #264 更新合入');
    }
  }
  return sha;
}

export function readCutoverPr(manifest, number, { read = request, readinessOnly = false } = {}) {
  const root = 'repos/' + manifest.newRepo;
  const endpoint = root + '/pulls/' + number;
  const stop = (reason) => { throw new Error(manifest.newRepo + '#' + number + '：' + reason); };
  let pr;
  try { pr = read(api('GET', endpoint)); } catch (error) { stop('无法核对 PR（' + error.message + '）'); }
  const head = pr?.head?.sha;
  if (pr?.base?.ref !== manifest.defaultBranch || pr?.base?.repo?.full_name?.toLowerCase() !== manifest.newRepo.toLowerCase() ||
      !shaPattern.test(head ?? '')) stop('目标分支、仓库或 head 不符');
  if (pr.merged) {
    if (!shaPattern.test(pr.merge_commit_sha ?? '')) stop('已合入但找不到合并 SHA');
  }
  if (!pr.merged && (pr.state !== 'open' || pr.mergeable !== true || (!readinessOnly && (pr.draft || pr.mergeable_state !== 'clean')))) {
    stop('尚不可合并（' + (pr.draft ? 'Draft；作者须转 Ready' : pr.mergeable_state ?? pr.state) + '），不绕过分支保护');
  }
  const commit = root + '/commits/' + head;
  const checks = fromList(commit + '/check-runs?filter=latest', 'check_runs', read);
  const statuses = new Map();
  for (const status of fromList(commit + '/statuses', null, read)) if (!statuses.has(status.context)) statuses.set(status.context, status);
  if (!checks.length || checks.some(({ status, conclusion }) => status !== 'completed' || !['success', 'neutral', 'skipped'].includes(conclusion)) ||
      [...statuses.values()].some(({ state }) => state !== 'success')) stop('当前 head 的检查未全绿');
  if (!manifest.rehearsal && (!checks.some(({ name, conclusion, app }) => name === 'mivo-verify' && conclusion === 'success' && app?.id === 15368) ||
      statuses.get('mivo-policy')?.creator?.login !== 'github-actions[bot]')) {
    stop('缺当前 head 的官方 mivo-policy 或 mivo-verify');
  }
  if (number === manifest.reviewPr && (!readinessOnly || manifest.migrationStart)) {
    if (!manifest.migrationStart || Date.parse(manifest.migrationStart) > Date.now()) stop('须填写已到达的迁移开始时间（UTC）');
    const config = read(api('GET', root + '/contents/.github/mivo-review/pr-rules.json?ref=' + (pr.merged ? pr.merge_commit_sha : head)));
    let cutoff;
    try { cutoff = JSON.parse(Buffer.from(config.content, 'base64').toString('utf8')).handoff?.enforceFrom; } catch { /* fail closed */ }
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(cutoff ?? '') ||
        !(Date.parse(cutoff) >= Date.parse(manifest.migrationStart))) stop('交接 enforceFrom 早于迁移开始时间，或不是 UTC 时间');
  }
  return { head, merged: Boolean(pr.merged), ...(pr.merged ? { sha: pr.merge_commit_sha } : {}) };
}

function workflowStep(root, existing, file, enabled, { fresh = false } = {}) {
  if (!allowedWorkflow.test(file)) throw new Error('非迁移工作流');
  const current = existing.find(({ path }) => path === '.github/workflows/' + file)?.state;
  if (!current && !fresh || current && !['active', 'disabled_manually'].includes(current)) {
    throw new Error(root + ' 的 ' + file + ' 工作流状态不能安全切换：' + (current ?? '不存在'));
  }
  const desired = enabled ? 'active' : 'disabled_manually';
  const endpoint = root + '/actions/workflows/' + file;
  return toStep('工作流', root + '/' + file, current ?? null, desired, current === desired ? null : api('PUT', endpoint + (enabled ? '/enable' : '/disable')),
    api('PUT', endpoint + (current === 'active' ? '/enable' : '/disable')));
}

function variableStep(root, vars, name, value) {
  const before = vars.find((entry) => entry.name === name)?.value;
  const collection = root + '/actions/variables';
  const endpoint = collection + '/' + name;
  return toStep('变量', root + '/' + name, before ?? null, value, before === value ? null : before === undefined
    ? api('POST', collection, { name, value }) : api('PATCH', endpoint, { value }), before === undefined
    ? api('DELETE', endpoint) : api('PATCH', endpoint, { value: before }));
}

export function toReviewShutdown(manifest, state) {
  return auditFiles.map((file) => workflowStep('repos/' + manifest.oldRepo, state.oldWorkflows, file, false));
}

export function toMergeGitHubPlan(manifest, state, { skillSha, reviewPr, slackPr }) {
  const oldRoot = 'repos/' + manifest.oldRepo;
  const newRoot = 'repos/' + manifest.newRepo;
  if (!shaPattern.test(skillSha ?? '')) throw new Error('缺已核对的新仓 skill SHA');
  const profile = loadRepoProfile('xindong/cindy-mivo-plugin');
  checkTeamRules(state);
  if (!manifest.rehearsal && !manifest.mergeRules) throw new Error('缺用户核准的 A 规则清单（mergeRules）');
  const rules = manifest.mergeRules ?? [mergeChecks];
  if (!same(rules, [mergeChecks])) throw new Error('规则清单和本次约定（只建 A）不一致，不执行');
  const ruleSteps = rules.map((rule) => {
    const entries = state.newRules.filter(({ name }) => name === rule.name);
    if (entries.length > 1 || entries.length && (!entries[0].body || !same(comparableRuleSet(entries[0].body), comparableRuleSet(rule)))) {
      throw new Error('新仓的 ' + rule.name + ' 同名但内容不符，不修改任何设置');
    }
    return toStep('规则集', rule.name, entries[0]?.body ?? null, rule,
      entries.length ? null : api('POST', newRoot + '/rulesets', rule),
      { method: 'DELETE', endpoint: newRoot + '/rulesets', responseId: 'id', expectedRule: rule });
  });
  const mergeStep = (pr, number) => toStep('合入 PR', manifest.newRepo + '#' + number, pr.head, 'squash',
    pr.merged ? null : { type: 'merge-pr', pr: number, head: pr.head }, null, pr.merged ? '已合入' : undefined);
  const channel = state.oldVariables.find(({ name }) => name === 'MIVO_SLACK_CHANNEL_ID')?.value;
  if (!channel) throw new Error('旧仓缺 MIVO_SLACK_CHANNEL_ID');
  const defaults = ['MIVO_REVIEW_WATCHDOG_ISSUE', 'MIVO_REVIEW_SKILL_SHA', 'MIVO_REVIEW_MODE', 'MIVO_SLACK_CHANNEL_ID'];
  const complete = reviewPr.merged && slackPr.merged && ruleSteps.every(({ skip }) => skip) &&
    state.newVariables.some(({ name, value }) => name === 'MIVO_REVIEW_MODE' && value === 'live');
  const base = toGitHubPlan(manifest, { ...state, oldRules: [],
    oldVariables: state.oldVariables.filter(({ name }) => !defaults.includes(name)),
    oldLabels: [...state.oldLabels.filter(({ name }) => name.toLowerCase() !== readyLabel),
      { name: readyLabel, color: '1d76db', description: '审查机已确认当前提交可交合并伙伴' }].filter(({ name }) => ownsLabel(profile, name.toLowerCase()) &&
      !state.newLabels.some((label) => label.name.toLowerCase() === name.toLowerCase())),
  }).filter(({ target }) => target !== 'MIVO_REVIEW_MODE');
  const currentWatchdog = state.newVariables.find(({ name }) => name === 'MIVO_REVIEW_WATCHDOG_ISSUE')?.value;
  const issues = currentWatchdog ? state.issues.filter(({ number }) => String(number) === currentWatchdog)
    : state.issues.filter(({ title, state, pull_request }) => title === watchdogTitle && state === 'open' && !pull_request);
  if (issues.length > 1 || issues.some(({ number }) => !Number.isSafeInteger(number))) throw new Error('看门狗 issue 无法唯一核对');
  const watchdog = issues[0];
  if (currentWatchdog && !watchdog) throw new Error('新仓看门狗变量指向的 #' + currentWatchdog + ' 读不到');
  const problem = watchdog && watchdogProblem(watchdog);
  if (problem) throw new Error('看门狗认不了 #' + watchdog.number + '（' + problem + '），不修改任何设置');
  const watchdogSteps = watchdog ? [variableStep(newRoot, state.newVariables, 'MIVO_REVIEW_WATCHDOG_ISSUE', String(watchdog.number))] : [
    toStep('看门狗 issue', watchdogTitle, null, '开启', api('POST', newRoot + '/issues', { title: watchdogTitle, body: watchdogBody }),
      { ...api('PATCH', newRoot + '/issues', { state: 'closed' }), responseId: 'number' }),
    variableStep(newRoot, state.newVariables, 'MIVO_REVIEW_WATCHDOG_ISSUE', '<本次新建 issue>'),
  ];
  const shutOldSlack = [...slackFiles, 'merge-thanks-stage.yml'].map((file) => workflowStep(oldRoot, state.oldWorkflows, file, false));
  const startNewSlack = slackFiles.map((file) => workflowStep(newRoot, state.newWorkflows, file, true, { fresh: !slackPr.merged }));
  const guard = variableStep(newRoot, state.newVariables, 'MIVO_SLACK_INBOUND_ENABLED', 'false');
  const transitionNewSlack = !slackPr.merged || shutOldSlack.some(({ skip }) => !skip) ||
    state.oldVariables.find(({ name }) => name === 'MIVO_SLACK_INBOUND_ENABLED')?.value !== 'false';
  const activateSlack = variableStep(newRoot,
    transitionNewSlack ? [{ name: 'MIVO_SLACK_INBOUND_ENABLED', value: 'false' }] : state.newVariables,
    'MIVO_SLACK_INBOUND_ENABLED', 'true');
  return [mergeStep(reviewPr, manifest.reviewPr),
    variableStep(newRoot, state.newVariables, 'MIVO_REVIEW_MODE', complete ? 'live' : 'dry-run'),
    variableStep(newRoot, state.newVariables, 'MIVO_REVIEW_SKILL_SHA', skillSha),
    ...base, ...watchdogSteps,
    variableStep(newRoot, state.newVariables, 'MIVO_SLACK_CHANNEL_ID', channel),
    ...(transitionNewSlack ? [guard] : []),
    variableStep(oldRoot, state.oldVariables, 'MIVO_SLACK_INBOUND_ENABLED', 'false'), ...shutOldSlack,
    mergeStep(slackPr, manifest.slackPr), ...startNewSlack,
    activateSlack,
    ...ruleSteps];
}

export function checkSecrets(steps, manifest) {
  if (manifest.rehearsal) return;
  const missing = [];
  for (const { operation } of steps) {
    if (!operation?.secret) continue;
    const name = operation.source ?? operation.secret;
    const result = spawnSync('agent-secret', ['run', name, '--', process.execPath, '-e',
      'process.exit(process.env[process.argv[1]] ? 0 : 1)', name], { stdio: 'ignore', timeout: 10_000 });
    if (result.status !== 0) missing.push(name);
  }
  if (missing.length) throw new Error('密钥目录缺可用条目（由管理员处理）：' + missing.join('、'));
}

const DEFAULT_WORKFLOW_WAIT_MS = 120_000;
const DEFAULT_WORKFLOW_POLL_MS = 2_000;

function newWorkflowToEnable(operation, manifest) {
  if (operation?.method !== 'PUT') return null;
  const prefix = 'repos/' + manifest.newRepo + '/actions/workflows/';
  const suffix = '/enable';
  const endpoint = operation.endpoint ?? '';
  if (!endpoint.startsWith(prefix) || !endpoint.endsWith(suffix)) return null;
  const file = endpoint.slice(prefix.length, -suffix.length);
  return allowedWorkflow.test(file) ? file : null;
}

export async function waitForWorkflow(manifest, file, {
  read = request,
  now = Date.now,
  pause = delay,
  timeoutMs = DEFAULT_WORKFLOW_WAIT_MS,
  intervalMs = DEFAULT_WORKFLOW_POLL_MS,
} = {}) {
  if (!allowedWorkflow.test(file)) throw new Error('非迁移工作流：' + file);
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw new Error('等待工作流超时配置无效');
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) throw new Error('等待工作流轮询间隔配置无效');
  const endpoint = 'repos/' + manifest.newRepo + '/actions/workflows';
  const targetPath = '.github/workflows/' + file;
  const deadline = now() + timeoutMs;
  while (true) {
    const workflows = fromList(endpoint, 'workflows', read);
    if (workflows.some((workflow) => workflow?.path === targetPath && workflow.state !== 'deleted')) return;
    const remaining = deadline - now();
    if (remaining <= 0) {
      const waited = timeoutMs >= 1000 ? Math.round(timeoutMs / 1000) + ' 秒' : timeoutMs + ' 毫秒';
      const error = new Error('等待新仓工作流 ' + file + ' 登记超时（' + waited + '内未出现在工作流列表）');
      // 尚未发出启用请求（写入未发生），标 404 让 runMergeCutover 清理 pending，不留下结果不确定的写入。
      error.httpStatus = 404;
      throw error;
    }
    await pause(Math.min(intervalMs, remaining));
  }
}

export async function executeMergeGitHub(operation, manifest, memory, waitOptions) {
  if (operation.type === 'merge-pr') {
    const pr = readCutoverPr(manifest, operation.pr);
    if (pr.merged || pr.head !== operation.head) throw new Error('#' + operation.pr + ' 在预检后发生变化');
    const result = request(api('PUT', 'repos/' + manifest.newRepo + '/pulls/' + operation.pr + '/merge',
      { sha: pr.head, merge_method: 'squash' }));
    if (!result?.merged || !shaPattern.test(result.sha ?? '')) throw new Error('#' + operation.pr + ' 未确认合入');
    return result;
  }
  if (operation.body?.value === '<本次新建 issue>') {
    if (!Number.isSafeInteger(memory.watchdog)) throw new Error('未取得看门狗 issue 编号');
    operation = { ...operation, body: { ...operation.body, value: String(memory.watchdog) } };
  }
  const workflowFile = newWorkflowToEnable(operation, manifest);
  if (workflowFile) await waitForWorkflow(manifest, workflowFile, waitOptions);
  const result = executeGitHub(operation, manifest);
  if (operation.body?.body === watchdogBody) memory.watchdog = result?.number;
  const rulesetsEndpoint = 'repos/' + manifest.newRepo + '/rulesets';
  if (operation.method === 'POST' && operation.endpoint === rulesetsEndpoint) {
    const id = result?.id;
    const name = operation.body?.name ?? '未知规则集';
    if (!Number.isSafeInteger(id) || id < 1) {
      throw new Error('新仓规则集 ' + name + ' 创建返回缺少有效 ID，无法读回比对');
    }
    let actual;
    try {
      actual = ruleBody(request(api('GET', rulesetsEndpoint + '/' + id)));
    } catch (error) {
      throw new Error('新仓规则集 ' + name + ' 建完读回失败（id=' + id + '）：' + error.message);
    }
    if (!same(comparableRuleSet(actual), comparableRuleSet(operation.body))) {
      throw new Error('新仓规则集 ' + name + ' 建完读回内容与期望不符（id=' + id + '）');
    }
  }
  return result;
}

export function toLiveReviewStep(manifest, state) {
  return variableStep('repos/' + manifest.newRepo, state.newVariables, 'MIVO_REVIEW_MODE', 'live');
}
