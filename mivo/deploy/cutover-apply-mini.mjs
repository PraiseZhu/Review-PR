import { randomUUID, createSign } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { localPath } from './cutover-apply.mjs';
import { toJsonEditor } from './cutover-apply-json.mjs';
import { readInstallationId } from './cutover-app-installation.mjs';
import { toCanonicalJson, toStep } from './cutover-lib.mjs';
import { MINI_CONFIG_REL, SKILL_ROOT } from '../lib/common.mjs';

const root = 'mivo-prereview';
const project = 'AI-Agent/Claude/projects/Project Mivo Canvas-Plugin';
const mirror = root + '/repos/mivo';
const state = root + '/state/mivo';
const skill = root + '/skill';
export const miniPlist = 'Library/LaunchAgents/com.mivo.prereview.mivo.plist';
const mergePolicyFile = 'praise-merge-runtime/config/policy.json';
const routers = ['praisebuild', 'praisetriage', 'praisewatch'];
const productRules = 'Library/Application Support/Cindy/owners/df571e02df2913aaa537/bots/bot_1793900094540_m0fggd/workspace/product-rules-check';
const independentOps = project + '/_ops/mivo-canvas-plugin';
const issueAgentCode = project + '/_ops/issue-agent-code/xindong__mivo-canvas-plugin';
const shaRE = /^[0-9a-f]{40}$/;
const appIdRE = /^\d+$/;
const fileDigest = (file) => fs.readFileSync(file, 'utf8');

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: 120_000, ...options });
  if (result.status !== 0) throw new Error(command + ' 失败（' + (result.error?.code ?? '退出 ' + result.status) + '）');
  return result.stdout.trim();
}

const git = (directory, ...args) => run('git', ['--no-optional-locks', '-C', directory, ...args]);

function findRepo(home, relative) {
  const directory = localPath(home, relative);
  if (git(directory, 'rev-parse', '--show-toplevel') !== directory) return null;
  const dotGit = localPath(home, relative + '/.git');
  if (!fs.statSync(dotGit).isDirectory() || git(directory, 'rev-parse', '--absolute-git-dir') !== dotGit) {
    throw new Error(relative + ' 不是独立 checkout；不改父级或共享 origin');
  }
  localPath(home, relative + '/.git/config');
  return directory;
}

function ensureRepo(home, relative) {
  const directory = findRepo(home, relative);
  if (!directory) throw new Error(relative + ' 指向父检出，没有自己的 origin');
  return directory;
}

function toInstallationId(home, config, newRepo, label) {
  const { appId, keyPath } = config;
  if (!appIdRE.test(String(appId)) || typeof keyPath !== 'string' || !keyPath) throw new Error(label + ' 缺少 App ID 或私钥路径');
  const relative = path.isAbsolute(keyPath) ? path.relative(home, keyPath) : keyPath.replace(/^(?:~|\$HOME)\//, '');
  let jwt;
  try {
    const keyFile = localPath(home, relative);
    const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const now = Math.floor(Date.now() / 1000);
    const input = encode({ alg: 'RS256', typ: 'JWT' }) + '.' + encode({ iat: now - 60, exp: now + 480, iss: String(appId) });
    const signature = createSign('RSA-SHA256').update(input).sign(fs.readFileSync(keyFile), 'base64url');
    jwt = input + '.' + signature;
  } catch {
    throw new Error(label + ' 无法以本 App 的凭据签名，未读取其他 App 的 installationId');
  }
  try {
    return readInstallationId({ jwt, repo: newRepo });
  } catch (error) {
    throw new Error(label + ' App installationId 查不到：' + error.message);
  }
}

function atomicWrite(file, contents, mode) {
  const temporary = file + '.cutover-' + randomUUID();
  fs.writeFileSync(temporary, contents, { mode, flag: 'wx' });
  try { fs.renameSync(temporary, file); } catch (error) {
    fs.unlinkSync(temporary);
    throw error;
  }
}

function toInstallerArgs({ sha, target, workflowRepo, mode, ref, substitute }) {
  return ['--sha', sha, '--instance', 'mivo', '--target-repo', target, '--workflow-repo', workflowRepo,
    '--mode', mode, '--workflow-ref', ref, ...(substitute ? ['--no-load'] : [])];
}

function scriptStep(file, previous, next, oldRepo, newRepo) {
  return toStep('文件', file, oldRepo, newRepo, previous === next ? null : { type: 'file', file, previous, next });
}

function requiredReplace(source, pattern, replacement, file) {
  if ([...source.matchAll(new RegExp(pattern.source, pattern.flags.replaceAll('g', '') + 'g'))].length !== 1) {
    throw new Error(file + ' 的目标不是唯一已知形式，不自动改写');
  }
  return source.replace(pattern, replacement);
}

export function toMonitorScript(source, oldRepo) {
  if (source.includes('const [cutoverOwner, cutoverName] = REPO.split')) return source;
  const [owner, name] = oldRepo.split('/');
  const config = "const REPO = JSON.parse(readFileSync(join(homedir(), 'mivo-prereview/config/mivo.json'), 'utf8')).workflowRepo;\n" +
    "if (typeof REPO !== 'string' || !/^[A-Za-z0-9-]+\\/[A-Za-z0-9._-]+$/.test(REPO)) throw new Error('workflowRepo 无效');\n" +
    "const [cutoverOwner, cutoverName] = REPO.split('/');";
  if (!source.includes("const REPO = '" + oldRepo + "';") || !source.includes('repository(owner:"' + owner + '",name:"' + name + '")')) {
    throw new Error('mivo.mjs 仓库入口已变化，须人工核对');
  }
  return source.replace("const REPO = '" + oldRepo + "';", config)
    .replace('repository(owner:"' + owner + '",name:"' + name + '")', "repository(owner:' + JSON.stringify(cutoverOwner) + ',name:' + JSON.stringify(cutoverName) + ')");
}

export function toSweeperScript(source, oldRepo, newRepo) {
  if (source.includes('function sourceRepo(worktree)')) return source;
  const match = /^function prState\(n\) \{/m;
  const resolver = [
    'function sourceRepo(worktree) {',
    '  try {',
    '    const origin = sh("git", ["-C", worktree, "config", "--get-all", "remote.origin.url"]).trim();',
    '    const slug = /^(?:https:\\/\\/github\\.com\\/|git@github\\.com:|ssh:\\/\\/git@github\\.com\\/)([\\w.-]+\\/[\\w.-]+)$/.exec(origin)?.[1]?.replace(/\\.git$/, "");',
    '    return ' + JSON.stringify([oldRepo, newRepo]) + '.includes(slug) ? slug : null;',
    '  } catch { return null; }',
    '}',
    'function prState(n, worktree) {',
    '  const repo = sourceRepo(worktree);',
    '  if (!repo) return { state: "UNKNOWN" };',
  ].join('\n');
  let next = requiredReplace(source, match, resolver, 'watch-cleanup.mjs');
  next = requiredReplace(next, /"--repo", REPO, "--json", "state,mergedAt"/, '"--repo", repo, "--json", "state,mergedAt"', 'watch-cleanup.mjs');
  for (const [anchor, worktree] of [[/const branch = \x60watch\/pr-\$\{n\}\x60;\r?\n    const st = prState\(n\);/, 'wt'],
    [/const dir = join\(LEGACY_DIR, name\);\r?\n    const st = prState\(n\);/, 'dir'],
    [/const n = m\[1\];\r?\n    const st = prState\(n\);/, 'join(base, name)']]) {
    next = requiredReplace(next, anchor, (text) => text.replace('prState(n)', 'prState(n, ' + worktree + ')'), 'watch-cleanup.mjs');
  }
  next = next.replace(/\bprState\(n\)/g, 'prState(n, join(WATCH_DIR, "pr-" + n))');
  return next;
}

export function checkRouterRelease(home, release) {
  for (const app of routers) {
    const directory = 'mivo-gh-router/' + app;
    if (fileDigest(localPath(home, directory + '/VERSION')).trim() !== release) {
      throw new Error(app + ' 分流 VERSION 不等于已合入的 #269 提交 ' + release);
    }
    fs.accessSync(localPath(home, directory + '/bin/gh'), fs.constants.X_OK);
  }
}

export function readMergeMini(manifest, options, { skillSha, verifyMergeVersion, praiseBuildId, readMergePolicy, routerRelease }) {
  const { home, installer, isolated } = options;
  const { oldRepo, newRepo, defaultBranch } = manifest;
  if (manifest.rehearsal !== true && isolated) throw new Error('生产换仓不允许用隔离 HOME');
  if (routerRelease) checkRouterRelease(home, routerRelease);
  const steps = [];
  const edit = (file, transform) => {
    const previous = fileDigest(localPath(home, file));
    steps.push(scriptStep(file, previous, transform(previous), oldRepo, newRepo));
  };
  const editJson = (file, transform) => edit(file, (text) => {
    const json = JSON.parse(text);
    const before = JSON.stringify(json);
    transform(json);
    return before === JSON.stringify(json) ? text : JSON.stringify(json, null, 2) + '\n';
  });
  const addRepo = (values, name) => {
    if (!Array.isArray(values) || !values.includes(oldRepo)) throw new Error(name + ' 未包含旧仓');
    if (!values.includes(newRepo)) values.push(newRepo);
  };
  const routerRoot = 'mivo-gh-router';
  const buildRoot = routerRoot + '/praisebuild';
  for (const directory of [routerRoot, buildRoot]) {
    for (const flag of ['DISABLED', 'WRITES_DISABLED']) {
      const relative = directory + '/' + flag;
      if (fs.existsSync(localPath(home, relative, { missing: true }))) throw new Error('PraiseBuild 被 ' + relative + ' 阻断');
    }
  }
  editJson(buildRoot + '/config.json', (router) => {
    if (router.routes?.writes !== true) throw new Error('PraiseBuild 写入路由未启用');
    if (router.routes?.adminRead !== true) throw new Error('PraiseBuild adminRead 路由未启用');
    if (Object.hasOwn(router, 'writePermissions') && router.writePermissions?.issues !== 'write') {
      throw new Error('PraiseBuild writePermissions 缺少 issues: write');
    }
    // 省略 tokenPermissions 时分流器用默认读权限，里面没有 administration，所以必须显式写出。
    if (router.tokenPermissions?.administration !== 'read') {
      throw new Error('PraiseBuild tokenPermissions 缺少 administration: read');
    }
    const id = praiseBuildId ?? manifest.rehearsalInstallationIds?.praisebuild;
    if (!Number.isSafeInteger(id) || router.installationId !== id) throw new Error('PraiseBuild 新仓不在现行 installation 下；不改旧仓路由');
    addRepo(router.repos, 'PraiseBuild repos');
  });
  const deployed = fileDigest(localPath(home, 'praise-merge-runtime/VERSION')).trim();
  if (!shaRE.test(deployed) || !verifyMergeVersion(deployed)) throw new Error('Mini 合并伙伴未部署含 #52/#61 的版本：' + deployed.slice(0, 40));
  const mergePolicy = readMergePolicy(deployed);
  const config = JSON.parse(fileDigest(localPath(home, MINI_CONFIG_REL)));
  const pending = config.targetRepo !== newRepo || config.workflowRepo !== newRepo;
  if (!['dry-run', 'live'].includes(config.mode) || config.workflowRef !== (pending ? manifest.oldBranch : defaultBranch) ||
      pending && (config.targetRepo !== oldRepo || config.workflowRepo !== oldRepo)) throw new Error('Mini 实例不是已知的新/老仓状态');
  const alreadyLiveOnNew = !pending && config.mode === 'live';
  editJson(mergePolicyFile, (policy) => {
    if (!policy || typeof policy !== 'object' || Array.isArray(policy) ||
        !policy.repos || typeof policy.repos !== 'object' || Array.isArray(policy.repos)) {
      throw new Error('合并伙伴 policy.json 缺少 repos 对象');
    }
    const oldKeys = Object.keys(policy.repos).filter((key) => key.toLowerCase() === oldRepo.toLowerCase());
    const newKeys = Object.keys(policy.repos).filter((key) => key.toLowerCase() === newRepo.toLowerCase());
    if (newKeys.length > 1) throw new Error('合并伙伴 policy.json 存在重复的新仓条目');
    const existingNew = newKeys.length ? policy.repos[newKeys[0]] : null;
    if (!mergePolicy) throw new Error('合并伙伴缺老仓策略或新仓官方模板');
    if (existingNew && toCanonicalJson(existingNew) !== toCanonicalJson(mergePolicy)) throw new Error('合并伙伴已存在不同的新仓策略');
    if (!oldKeys.length) {
      if (alreadyLiveOnNew && existingNew) return;
      throw new Error('合并伙伴缺老仓策略或新仓官方模板');
    }
    if (!existingNew) policy.repos[newRepo] = mergePolicy;
  });
  editJson('.config/pr-steward/profile.json', (profile) => {
    addRepo(profile.repos, 'PR 总管 repos');
    addRepo(profile.botScopes, 'PR 总管 botScopes');
  });
  const prioFile = manifest.prioRepoClassFile;
  editJson(prioFile, (classes) => {
    if (!classes || typeof classes !== 'object' || Array.isArray(classes)) throw new Error('Vigil 仓分类表格式不符');
    const keys = ['mivo', 'idle', Object.hasOwn(classes, 'daily-tool') ? 'daily-tool' : 'dailyTool'];
    const hits = (repo) => keys.filter((key) => classes[key]?.some((entry) => typeof entry === 'string' && entry.toLowerCase() === repo.toLowerCase()));
    if (keys.some((key) => classes[key] !== undefined && !Array.isArray(classes[key])) ||
        classes.exclude !== undefined && !Array.isArray(classes.exclude)) throw new Error('Vigil 仓分类表格式不符');
    if (classes.exclude?.some((name) => [oldRepo, newRepo].includes(String(name).toLowerCase()))) throw new Error('Vigil 仓分类已排除迁移相关仓，须人工核对');
    const before = hits(oldRepo);
    const after = hits(newRepo);
    if (before.length !== 1 || after.length > 1 || after.length && before[0] !== after[0]) {
      throw new Error('Vigil 老仓未唯一分类或新仓已有不同分类，不覆盖');
    }
    if (!after.length) classes[before[0]].push(newRepo);
  });
  const checks = root + '/monitor/scripts/schedule-checks/';
  edit(checks + 'mivo.mjs', (text) => toMonitorScript(text, oldRepo));
  for (const [file, needle] of [[checks + 'mivo-2.mjs', 'auto-update.mjs'], [checks + 'autofix-followup.mjs', 'AUTOFIX_LEDGER'],
    [root + '/monitor/scripts/praisebuild-write/pb.mjs', 'Review-PR']]) {
    const source = fileDigest(localPath(home, file));
    if (!source.includes(needle) || source.includes(oldRepo)) throw new Error(file + ' 的转发/限定范围需要人工核对');
    steps.push(toStep('核对', file, null, null, null, null, '保留：不硬编码 Mivo 目标仓'));
  }
  const botsRoot = 'Library/Application Support/CindyGlobal/owners';
  const candidates = fs.readdirSync(localPath(home, botsRoot)).filter((owner) => /^[a-z0-9_-]+$/i.test(owner)).map((owner) =>
    botsRoot + '/' + owner + '/bots/bot_1792783177411_ze41n4/workspace/scripts/watch-cleanup.mjs').filter((file) =>
    fs.existsSync(localPath(home, file, { missing: true })));
  if (candidates.length !== 1) throw new Error('扫地僧 watch-cleanup.mjs 找不到或有多份；不改');
  edit(candidates[0], (text) => toSweeperScript(text, oldRepo, newRepo));

  const checkout = ensureRepo(home, skill);
  const oldSha = git(checkout, 'rev-parse', 'HEAD');
  if (!shaRE.test(oldSha) || git(checkout, 'status', '--porcelain') || !shaRE.test(skillSha)) throw new Error('Mini skill 不干净或 SHA 无法核对');
  verifyOrigin(ensureRepo(home, mirror), pending ? oldRepo : newRepo);
  if (pending) {
    ensureCleanMirror(ensureRepo(home, mirror));
    const plist = localPath(home, miniPlist);
    if (!installer) checkLaunchdIdle();
    const suffix = '.' + oldRepo.replace('/', '__') + '-' + new Date().toISOString().slice(0, 10).replaceAll('-', '');
    for (const from of [state, mirror]) {
      localPath(home, from);
      const to = from + suffix;
      if (fs.existsSync(localPath(home, to, { missing: true }))) throw new Error('已有实例归档：' + to);
      steps.push(toStep('归档', from, from, to, { type: 'archive', from, to }, { type: 'archive', from, to }));
    }
    steps.unshift(toStep('暂停前置审查', miniPlist, 'loaded', 'stopped', { type: 'launchd-stop', substitute: Boolean(installer) },
      { type: 'launchd-start', substitute: Boolean(installer) }));
    steps.push(toStep('重装实例', MINI_CONFIG_REL, oldRepo, newRepo,
      { type: 'installer', sha: skillSha, target: newRepo, workflowRepo: newRepo, mode: 'dry-run', ref: defaultBranch,
        substitute: Boolean(installer), scoped: true, plist: fs.readFileSync(plist, 'utf8') },
      { type: 'instance-backup', oldSha, substitute: Boolean(installer) }));
  }
  return steps;
}

export function toLiveMiniStep(home) {
  const previous = fileDigest(localPath(home, MINI_CONFIG_REL));
  const config = JSON.parse(previous);
  return scriptStep(MINI_CONFIG_REL, previous, config.mode === 'live' ? previous : JSON.stringify({ ...config, mode: 'live' }, null, 2) + '\n', config.mode, 'live');
}

function readMergePolicyJson(home) {
  const previous = fileDigest(localPath(home, mergePolicyFile));
  const policy = JSON.parse(previous);
  if (!policy || typeof policy !== 'object' || Array.isArray(policy) ||
      !policy.repos || typeof policy.repos !== 'object' || Array.isArray(policy.repos)) {
    throw new Error('合并伙伴 policy.json 缺少 repos 对象');
  }
  return { previous, policy };
}

export function hasMergePolicyRepo(home, repo) {
  const { policy } = readMergePolicyJson(home);
  return Object.keys(policy.repos).some((key) => key.toLowerCase() === repo.toLowerCase());
}

export function toMergePolicyShutdownStep(manifest, home) {
  const { oldRepo, newRepo } = manifest;
  if (oldRepo.toLowerCase() === newRepo.toLowerCase()) throw new Error('执行段的新旧仓不能相同');
  const { previous, policy } = readMergePolicyJson(home);
  const newKeys = Object.keys(policy.repos).filter((key) => key.toLowerCase() === newRepo.toLowerCase());
  if (!newKeys.length) throw new Error('合并伙伴 policy.json 缺少新仓策略，拒绝停接老仓：' + newRepo);
  const oldKeys = Object.keys(policy.repos).filter((key) => key.toLowerCase() === oldRepo.toLowerCase());
  if (!oldKeys.length) return toStep('停接老仓', mergePolicyFile, null, 'removed');
  for (const key of oldKeys) delete policy.repos[key];
  const next = JSON.stringify(policy, null, 2) + '\n';
  return toStep('停接老仓', mergePolicyFile, oldRepo, 'removed', { type: 'file', file: mergePolicyFile, previous, next });
}


export function readMiniState(manifest, { home, installer, isolated }) {
  const { oldRepo, newRepo, kind, defaultBranch, oldBranch, transferOrigins, rehearsalInstallationIds } = manifest;
  if (rehearsalInstallationIds && !isolated) throw new Error('真实 HOME 不允许使用演练 App ID');
  const steps = [];
  const configFile = localPath(home, MINI_CONFIG_REL);
  const config = JSON.parse(fileDigest(configFile));
  const pendingInstall = config.targetRepo !== newRepo || config.workflowRepo !== newRepo || config.mode !== 'dry-run' ||
    config.workflowRef !== defaultBranch;
  if (pendingInstall && (config.targetRepo !== oldRepo || config.workflowRepo !== oldRepo)) {
    throw new Error(MINI_CONFIG_REL + ' 未指向旧仓，或处于未经核对的中间状态');
  }
  if (pendingInstall && !['live', 'dry-run'].includes(config.mode)) throw new Error(MINI_CONFIG_REL + ' 的原模式无法安全重装');
  if (pendingInstall && config.workflowRef !== oldBranch) throw new Error(MINI_CONFIG_REL + ' 的旧 workflowRef 与清单不同');
  const liveSkill = ensureRepo(home, skill);
  const sha = git(liveSkill, 'rev-parse', 'HEAD');
  if (!shaRE.test(sha) || git(liveSkill, 'status', '--porcelain')) throw new Error('线上 skill SHA 不合法或工作树不干净');

  const jsonFile = (file, edit, note) => {
    const previous = fileDigest(localPath(home, file));
    const json = toJsonEditor(previous);
    edit(json, JSON.parse(previous));
    steps.push({ ...scriptStep(file, previous, json.finish(), oldRepo, newRepo), note });
  };

  for (const label of routers) {
    jsonFile('mivo-gh-router/' + label + '/config.json', (json, router) => {
      if (!Number.isSafeInteger(router.installationId) || router.installationId < 1) throw new Error(label + ' 原 installationId 无效');
      json.array(['repos'], oldRepo, newRepo, { retain: true });
      const newId = rehearsalInstallationIds ? rehearsalInstallationIds[label] : toInstallationId(home, router, newRepo, label);
      json.field(['installationId'], router.installationId, newId);
    }, rehearsalInstallationIds ? 'installationId：替身，未实测' : undefined);
  }


  const checks = root + '/monitor/scripts/schedule-checks';
  const [oldOwner, oldName] = oldRepo.split('/');
  const [newOwner, newName] = newRepo.split('/');
  const spell = (owner, name) => 'owner:"' + owner + '",name:"' + name + '"';
  let monitorFound = false;
  for (const entry of fs.readdirSync(localPath(home, checks)).filter((name) => name.endsWith('.mjs')).sort()) {
    const file = checks + '/' + entry;
    const previous = fileDigest(localPath(home, file));
    const next = previous.replaceAll(oldRepo, newRepo).replaceAll(spell(oldOwner, oldName), spell(newOwner, newName));
    if (previous !== next || previous.includes(newRepo) || previous.includes(spell(newOwner, newName))) {
      monitorFound = true;
      steps.push(scriptStep(file, previous, next, oldRepo, newRepo));
    }
  }
  if (!monitorFound) throw new Error(checks + ' 找不到切换目标');

  for (const name of ['runtime-primary', 'runtime-fallback']) {
    jsonFile(project + '/history/loops/issue-agent/' + name + '.json', (json) => {
      json.array(['repoAllowlist'], oldRepo, newRepo);
      json.key(['codeRepoMap'], oldRepo, newRepo);
    });
  }
  jsonFile(project + '/_ops/lifeline-v3/config.json', (json) => json.field(['repo'], oldRepo, newRepo));
  jsonFile(project + '/_ops/mivo-watcher/config/profile.json', (json) => json.field(['targetRepo'], oldRepo, newRepo));
  jsonFile('praise-merge-runtime/config/policy.json', (json) => json.key(['repos'], oldRepo, newRepo));
  jsonFile('.config/pr-steward/profile.json', (json) => {
    json.array(['repos'], oldRepo, newRepo);
    json.key(['policies'], oldRepo, newRepo);
  });

  const changeOrigins = kind === 'fresh' || transferOrigins;
  const repos = changeOrigins ? [independentOps, productRules, issueAgentCode] : [];
  const nextUrl = 'https://github.com/' + newRepo + '.git';
  const origins = ['mivo-watcher', 'lifeline-v3', 'issue-agent-live'].map((name) =>
    toStep('origin', project + '/_ops/' + name, null, null, null, null, '主检出里被 /_ops/ 忽略的子目录，无独立 origin，随主检出生效'));
  origins.push(toStep('origin', project + '/_tmp/mivo-canvas-plugin-ro', null, null, null, null, '临时只读副本，无线上引用'));
  origins.push(toStep('origin', 'Cindy dialogues/*', null, null, null, null, '会话临时副本，不在变更清单'));
  if (isolated) origins.push(toStep('origin', project, null, null, null, null, '主检出仅生产执行，隔离演练跳过'));
  else if (changeOrigins) repos.unshift(project);
  for (const relative of repos) {
    const directory = findRepo(home, relative);
    if (!directory) {
      origins.push(toStep('origin', relative, null, null, null, null, '解析到父检出，无独立 origin'));
      continue;
    }
    const origin = git(directory, 'config', '--local', '--get-all', 'remote.origin.url');
    const originRepo = origin.replace(/^(https:\/\/github\.com\/|git@github\.com:)/, '').replace(/\.git$/, '');
    if (![oldRepo, newRepo].includes(originRepo)) throw new Error(relative + ' 的 origin 不是新仓或旧仓');
    const dirty = Boolean(git(directory, 'status', '--porcelain'));
    const skip = dirty || originRepo === newRepo;
    origins.push(toStep('origin', relative, origin, nextUrl, skip ? null : { type: 'origin', repo: relative, origin, nextUrl },
      null, dirty ? '工作树有未提交改动，跳过' : undefined));
  }
  const mirrorDir = ensureRepo(home, mirror);
  const expectedMirror = pendingInstall ? oldRepo : newRepo;
  const mirrorOrigin = verifyOrigin(mirrorDir, expectedMirror);
  if (pendingInstall) ensureCleanMirror(mirrorDir);
  const mirrorChange = kind === 'transfer' && pendingInstall
    ? { type: 'origin', repo: mirror, origin: mirrorOrigin, nextUrl } : null;
  origins.push(toStep('origin', mirror, mirrorOrigin, nextUrl, mirrorChange, null,
    kind === 'fresh' ? '镜像由安装脚本管理，执行段只核对' : undefined));
  if (kind === 'fresh' && pendingInstall) {
    const suffix = '.' + oldRepo.replace('/', '__') + '-' + new Date().toISOString().slice(0, 10).replaceAll('-', '');
    for (const from of [state, mirror]) {
      localPath(home, from);
      const to = from + suffix;
      if (fs.existsSync(localPath(home, to, { missing: true }))) throw new Error('已有归档：' + to);
      steps.push(toStep('归档', from, from, to, { type: 'archive', from, to }, { type: 'archive', from, to }));
    }
  }
  const substitute = Boolean(installer);
  const after = { target: newRepo, workflowRepo: newRepo, mode: 'dry-run', ref: defaultBranch };
  const before = { target: config.targetRepo, workflowRepo: config.workflowRepo, mode: config.mode, ref: config.workflowRef };
  steps.push(toStep('安装实例', MINI_CONFIG_REL, before, after,
    pendingInstall ? { type: 'installer', sha, ...after, substitute } : null,
    { type: 'installer', sha, ...before, substitute }));
  return [...origins, ...steps];
}

function verifyOrigin(directory, expected) {
  const origin = git(directory, 'config', '--local', '--get-all', 'remote.origin.url');
  const actual = origin.replace(/^(https:\/\/github\.com\/|git@github\.com:)/, '').replace(/\.git$/, '');
  if (actual !== expected) throw new Error(directory + ' 的 origin 不符；期望 ' + expected);
  return origin;
}

function ensureCleanMirror(directory) {
  if (git(directory, 'status', '--porcelain')) throw new Error(mirror + ' 有未提交改动，不能继续切换或重装实例');
}

function checkLaunchdIdle() {
  const service = 'gui/' + process.getuid() + '/com.mivo.prereview.mivo';
  const status = run('launchctl', ['print', service]);
  if (!/^\s*state = (?:not running|spawn scheduled)\s*$/m.test(status) || /^\s*pid = \d+\s*$/m.test(status)) {
    throw new Error('老仓前置审查还在运行；等待空闲再继续');
  }
  return service;
}

export function checkMiniRollback(record, home) {
  const affectsMirror = (undo) => undo?.type === 'installer' || undo?.file === mirror + '/.git/config';
  if (record.manifest.kind === 'transfer' &&
      (affectsMirror(record.pending?.undo) || record.completed.some(({ undo }) => affectsMirror(undo)))) {
    ensureCleanMirror(ensureRepo(home, mirror));
  }
}

export function prepareMiniStep(step, home, directory, index) {
  const op = step.operation;
  if (op.type === 'installer' && op.scoped) {
    if (fileDigest(localPath(home, miniPlist)) !== op.plist) throw new Error('LaunchAgent 已在预检后改变');
    const files = [MINI_CONFIG_REL, miniPlist].map((file, part) => {
      const source = localPath(home, file);
      const backup = 'instance-' + index + '-' + part;
      fs.writeFileSync(path.join(directory, backup), fs.readFileSync(source), { mode: 0o600, flag: 'wx' });
      return { type: 'file', file, backup, mode: fs.statSync(source).mode & 0o777 };
    });
    const checkout = ensureRepo(home, skill);
    let branch;
    try { branch = git(checkout, 'symbolic-ref', '--short', 'HEAD'); } catch { branch = null; }
    if (git(checkout, 'rev-parse', 'HEAD') !== step.undo.oldSha || git(checkout, 'status', '--porcelain')) throw new Error('Mini skill 已变化');
    return { ...step.undo, branch, files };
  }
  if (op.type === 'file' || op.type === 'origin' || op.type === 'installer') {
    const file = op.type === 'file' ? op.file : op.type === 'origin' ? op.repo + '/.git/config' : MINI_CONFIG_REL;
    const source = localPath(home, file);
    if (op.type === 'file' && fileDigest(source) !== op.previous) throw new Error(file + ' 在预检之后被改动');
    const backup = 'file-' + index;
    fs.writeFileSync(path.join(directory, backup), fs.readFileSync(source), { flag: 'wx', mode: 0o600 });
    return op.type === 'installer' ? step.undo : { type: 'file', file, backup, mode: fs.statSync(source).mode & 0o777,
      ...(op.type === 'origin' ? { oldOrigin: op.origin } : {}) };
  }
  return step.undo;
}

export function executeMini(op, { home, installer }) {
  if (op.type === 'file') {
    const file = localPath(home, op.file);
    atomicWrite(file, op.next, fs.statSync(file).mode & 0o777);
  } else if (op.type === 'origin') {
    const directory = ensureRepo(home, op.repo);
    if (git(directory, 'status', '--porcelain')) throw new Error(op.repo + ' 在预检后产生了未提交改动');
    if (git(directory, 'config', '--local', '--get-all', 'remote.origin.url') !== op.origin) {
      throw new Error(op.repo + ' 的 origin 在预检后有变化');
    }
    git(directory, 'remote', 'set-url', 'origin', op.nextUrl);
  } else if (op.type === 'archive') {
    const to = localPath(home, op.to, { missing: true });
    if (fs.existsSync(to)) throw new Error('归档路径已存在：' + op.to);
    fs.renameSync(localPath(home, op.from), to);
  } else if (op.type === 'launchd-stop' || op.type === 'launchd-start') {
    if (Boolean(installer) !== op.substitute) throw new Error('必须沿用真实/替身模式');
    if (!installer) {
      const service = 'gui/' + process.getuid();
      if (op.type === 'launchd-stop') run('launchctl', ['bootout', checkLaunchdIdle()]);
      // 停止那步在 bootout 之前失败时服务仍在加载；回滚再 bootstrap 会被 macOS 拒绝（退出 5），已加载就不再启动。
      else if (spawnSync('launchctl', ['print', service + '/com.mivo.prereview.mivo'], { stdio: 'ignore' }).status !== 0) {
        run('launchctl', ['bootstrap', service, localPath(home, miniPlist)]);
      }
    }
  } else if (op.type === 'installer') {
    if (Boolean(installer) !== op.substitute) throw new Error('必须沿用相同的真实/替身安装模式');
    if (!shaRE.test(op.sha)) throw new Error('安装 SHA 非法');
    const script = installer ?? path.join(SKILL_ROOT, 'mivo/prereview/install-mini.sh');
    const args = toInstallerArgs({ ...op, substitute: op.scoped || op.substitute });
    const plistFile = op.scoped ? localPath(home, miniPlist) : null;
    const plistMode = plistFile && fs.statSync(plistFile).mode & 0o777;
    run('bash', [script, ...args], { env: { ...process.env, HOME: home } });
    const config = JSON.parse(fileDigest(localPath(home, MINI_CONFIG_REL)));
    if (config.targetRepo !== op.target || config.workflowRepo !== op.workflowRepo ||
        config.mode !== op.mode || config.workflowRef !== op.ref) throw new Error('安装后配置的仓名、分支或模式不匹配');
    verifyOrigin(ensureRepo(home, mirror), op.target);
    if (plistFile && !installer) {
      atomicWrite(plistFile, op.plist, plistMode);
      run('launchctl', ['bootstrap', 'gui/' + process.getuid(), plistFile]);
    }
  } else throw new Error('未知 Mini 执行步骤');
}

export function undoMini(op, directory, options) {
  const { home } = options;
  if (op.type === 'file') {
    atomicWrite(localPath(home, op.file), fs.readFileSync(localPath(directory, op.backup)), op.mode);
  } else if (op.type === 'archive') {
    const original = localPath(home, op.from, { missing: true });
    const archived = localPath(home, op.to, { missing: true });
    if (!fs.existsSync(archived) && fs.existsSync(original)) return;
    if (fs.existsSync(original)) {
      const retained = path.join(directory, 'kept-new-' + op.from.replaceAll('/', '_'));
      if (fs.existsSync(retained)) throw new Error('回滚保留目录已存在：' + retained);
      fs.renameSync(original, retained);
    }
    fs.renameSync(archived, original);
  } else if (op.type === 'instance-backup') {
    if (Boolean(options.installer) !== op.substitute || !shaRE.test(op.oldSha)) throw new Error('实例备份不符');
    if (!options.installer) {
      const target = 'gui/' + process.getuid() + '/com.mivo.prereview.mivo';
      if (spawnSync('launchctl', ['print', target], { stdio: 'ignore' }).status === 0) run('launchctl', ['bootout', target]);
    }
    const checkout = ensureRepo(home, skill);
    if (git(checkout, 'status', '--porcelain')) throw new Error('Mini skill 已有本地改动，不覆盖');
    if (op.branch && git(checkout, 'rev-parse', '--verify', 'refs/heads/' + op.branch) !== op.oldSha) throw new Error('原 Mini skill 分支已有新提交');
    if (op.branch) git(checkout, 'switch', '--no-guess', '--', op.branch);
    else git(checkout, 'switch', '--detach', op.oldSha);
    for (const file of op.files) {
      if (![MINI_CONFIG_REL, miniPlist].includes(file.file)) throw new Error('备份不属于前置审查实例');
      undoMini(file, directory, options);
    }
  } else if (op.type === 'launchd-start') {
    executeMini(op, options);
  } else if (op.type === 'installer') {
    verifyOrigin(ensureRepo(home, mirror), op.target);
    executeMini(op, options);
  } else throw new Error('未知 Mini 回滚步骤');
}
