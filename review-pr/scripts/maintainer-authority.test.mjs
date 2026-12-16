#!/usr/bin/env node
// maintainer-authority.test.mjs — CODEOWNERS 根 Team、成员分页、digest 与快照安全回归。

import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import {
  parseMaintainerTeamFromCodeowners,
  fetchMaintainerAuthority as fetchMaintainerAuthorityWithConfig,
  fetchRepoAuthorAdminPermission,
  computeMaintainerAuthorityDigest,
  validateMaintainerAuthoritySnapshot,
  evaluateMaintainerApprovalPolicy,
  evaluateApprovalExemption,
  evaluateMaintainerReview,
  selectDiscussionIssueReleases,
  normalizeMaintainerAllowlist,
  MAINTAINER_AUTHORITY_VERSION,
  MAINTAINER_SOURCE_REPO_ADMINS,
} from './lib.mjs';
import { createPrWriteGuard } from './pr-write-guard.mjs';
import { decideGate } from '../../mivo/lib/gates.mjs';
import { toOutcomeWake } from '../../mivo/lib/admission.mjs';

let failed = 0;
function check(name, condition, detail = '') {
  if (condition) return;
  failed += 1;
  console.error(`FAIL ${name}${detail ? ` — ${detail}` : ''}`);
}
function eq(name, got, want) {
  const actual = JSON.stringify(got);
  const expected = JSON.stringify(want);
  check(name, actual === expected, `got ${actual}, want ${expected}`);
}
function throws(name, fn, pattern) {
  try {
    fn();
    check(name, false, '没有抛错');
  } catch (error) {
    check(name, pattern.test(String(error?.message ?? error)), String(error?.message ?? error));
  }
}

const ok = (value) => ({ ok: true, stdout: JSON.stringify(value), stderr: '', status: 0 });
const bad = (message = 'HTTP 404 Not Found') => ({ ok: false, stdout: '', stderr: message, status: 1 });
const empty204 = () => ({ ok: true, stdout: '', stderr: '', status: 0 });
const asResult = (value) => (
  value && typeof value === 'object' && Object.prototype.hasOwnProperty.call(value, 'ok')
    ? value
    : ok(value)
);
const fetchMaintainerAuthority = (options = {}) => fetchMaintainerAuthorityWithConfig({
  maintainerAllowlist: [],
  ...options,
});

function makeGh({
  codeownersPath = '.github/CODEOWNERS',
  codeowners = '* @Acme/Maintainers\n',
  members = [[{ login: 'Zed' }, { login: 'alice' }], [{ login: 'ALICE' }, { login: 'bob' }]],
  repoMeta = { default_branch: 'main' },
  commitMeta = { sha: 'a'.repeat(40) },
  teamMeta = { privacy: 'closed' },
  teamRepo = { permissions: { pull: true, push: true, maintain: false, admin: false } },
  teamRepoDefault = null,
  teamRepoMedia = null,
  teamReposList = null,
  teamResult = null,
  contentsOverrides = {},
} = {}) {
  const calls = [];
  const ghFn = (args, options = {}) => {
    calls.push(args.slice());
    if (args[0] === 'api' && args[1] === 'graphql') {
      // 默认分支只能走 GraphQL defaultBranchRef;repoMeta.default_branch 是测试里"仓库默认分支"的唯一来源。
      const body = JSON.parse(options.input ?? '{}');
      if (!/defaultBranchRef\{name\}/.test(body.query ?? '') || body.variables?.owner !== 'Acme' || body.variables?.name !== 'Widget') {
        return bad(`unexpected graphql ${String(body.query).slice(0, 80)}`);
      }
      if (repoMeta === null) return ok({ data: { repository: null } });
      const name = repoMeta.default_branch;
      return ok({ data: { repository: { defaultBranchRef: name === undefined ? null : { name } } } });
    }
    const endpoint = args.find((arg) => typeof arg === 'string' && (
      arg.startsWith('repos/') || arg.startsWith('orgs/')
    ));
    if (endpoint === 'repos/Acme/Widget/commits/main') return ok(commitMeta);
    if (endpoint?.startsWith('repos/Acme/Widget/contents/')) {
      const path = endpoint.slice('repos/Acme/Widget/contents/'.length);
      if (Object.prototype.hasOwnProperty.call(contentsOverrides, path)) return contentsOverrides[path];
      if (path !== codeownersPath) return bad();
      return ok({
        type: 'file',
        encoding: 'base64',
        content: Buffer.from(codeowners, 'utf8').toString('base64'),
        sha: 'blob-sha',
      });
    }
    if (endpoint === 'orgs/acme/teams/maintainers') return ok(teamMeta);
    if (endpoint === 'orgs/acme/teams/maintainers/repos/Acme/Widget') {
      const wantsMedia = args.some((arg) => String(arg).includes('application/vnd.github.v3.repository+json'));
      if (wantsMedia) return asResult(teamRepoMedia ?? teamRepo);
      return asResult(teamRepoDefault ?? teamRepo);
    }
    if (endpoint === 'orgs/acme/teams/maintainers/repos') {
      return asResult(teamReposList ?? [[]]);
    }
    if (endpoint === 'orgs/acme/teams/maintainers/members') {
      return teamResult ?? ok(members);
    }
    return bad(`unexpected ${endpoint ?? args.join(' ')}`);
  };
  return { ghFn, calls };
}

// CODEOWNERS 根规则：只认唯一 `* @org/team`。
eq('解析唯一根 Team', parseMaintainerTeamFromCodeowners(`
# comment
/docs @acme/docs
*   @Acme/Maintainers   # root owner
/src @acme/app
`, { repoOwner: 'ACME' }), {
  line: 4,
  org: 'acme',
  teamSlug: 'maintainers',
  teamHandle: '@acme/maintainers',
});
throws('缺根规则拒绝', () => parseMaintainerTeamFromCodeowners('/src @acme/app', { repoOwner: 'acme' }), /缺少唯一/);
throws('重复根规则拒绝', () => parseMaintainerTeamFromCodeowners('* @acme/a\n* @acme/b', { repoOwner: 'acme' }), /2 条/);
throws('个人 root owner 拒绝', () => parseMaintainerTeamFromCodeowners('* @alice', { repoOwner: 'acme' }), /必须是 @org\/team-slug/);
throws('多个 root owner 拒绝', () => parseMaintainerTeamFromCodeowners('* @acme/a @acme/b', { repoOwner: 'acme' }), /必须且只能/);
throws('跨组织 Team 拒绝', () => parseMaintainerTeamFromCodeowners('* @other/a', { repoOwner: 'acme' }), /不属于仓库组织/);
throws('近似根模式不算根规则', () => parseMaintainerTeamFromCodeowners('/* @acme/a', { repoOwner: 'acme' }), /缺少唯一/);

// 完整抓取：位置优先级、固定默认分支 SHA、分页、规范化与 digest。
{
  const { ghFn, calls } = makeGh();
  const authority = fetchMaintainerAuthority({
    owner: 'Acme', repo: 'Widget', ghFn, nowIso: '2026-08-24T00:00:00.000Z',
  });
  eq('成员分页去重排序', authority.members, ['alice', 'bob', 'zed']);
  eq('Team 成员单独保留', authority.teamMembers, ['alice', 'bob', 'zed']);
  eq('空补充白名单单独保留', authority.allowlistedMembers, []);
  check('Team 成员人数正确', authority.teamMemberCount === 3);
  check('补充白名单人数正确', authority.allowlistedMemberCount === 0);
  check('成员人数正确', authority.memberCount === 3);
  check('Team 规范化', authority.codeowners.teamHandle === '@acme/maintainers');
  check('Team 必须可见', authority.codeowners.teamPrivacy === 'closed');
  check('记录 Team 仓库权限', authority.codeowners.repositoryPermission === 'push');
  check('记录默认分支 SHA', authority.base.sha === 'a'.repeat(40));
  check('记录首个 CODEOWNERS 路径', authority.codeowners.path === '.github/CODEOWNERS');
  check('contents 固定到 SHA', calls.some((args) => args.includes(`ref=${'a'.repeat(40)}`)));
  check('默认分支走 GraphQL defaultBranchRef', calls.some((args) => args[0] === 'api' && args[1] === 'graphql'));
  check('不再读 repos/<o>/<r> 根 REST', !calls.some((args) => args.includes('repos/Acme/Widget')));
  check('Team API 使用完整分页', calls.some((args) =>
    args.includes('--paginate') && args.includes('--slurp') && args.includes('role=all') && args.includes('per_page=100')));
  check('digest 有前缀', /^sha256:[0-9a-f]{64}$/.test(authority.digest));
}
{
  const { ghFn } = makeGh();
  const authority = fetchMaintainerAuthority({
    owner: 'Acme', repo: 'Widget', ghFn, maintainerAllowlist: ['FMFSAISAI', 'alice'],
  });
  eq('最终成员是 Team 与补充白名单并集', authority.members, ['alice', 'bob', 'fmfsaisai', 'zed']);
  eq('补充白名单规范化去重排序', authority.allowlistedMembers, ['alice', 'fmfsaisai']);
  check('并集人数去重', authority.memberCount === 4);
  check('补充白名单人数按白名单自身计数', authority.allowlistedMemberCount === 2);
}
eq('白名单规范化', normalizeMaintainerAllowlist([' FMFSAISAI ', 'fmfsaisai', 'Alice']), ['alice', 'fmfsaisai']);
throws('白名单形状异常拒绝', () => normalizeMaintainerAllowlist('fmfsaisai'), /必须是.*数组/);
throws('白名单 login 异常拒绝', () => normalizeMaintainerAllowlist(['good', 'bad login']), /不是有效/);
throws('白名单 login 不能以连字符结尾', () => normalizeMaintainerAllowlist(['bad-']), /不是有效/);
{
  const { ghFn } = makeGh({
    teamRepo: { permissions: { pull: true, push: true, maintain: true, admin: false } },
  });
  const authority = fetchMaintainerAuthority({ owner: 'Acme', repo: 'Widget', ghFn });
  check('maintain 权限映射', authority.codeowners.repositoryPermission === 'maintain');
}
{
  const { ghFn } = makeGh({
    teamRepo: { permissions: { pull: true, push: true, maintain: true, admin: true } },
  });
  const authority = fetchMaintainerAuthority({ owner: 'Acme', repo: 'Widget', ghFn });
  check('admin 权限映射', authority.codeowners.repositoryPermission === 'admin');
}
{
  const { ghFn, calls } = makeGh({
    teamRepoDefault: empty204(),
    teamRepoMedia: {
      full_name: 'Acme/Widget',
      role_name: 'maintain',
      permissions: { pull: true, push: true, maintain: true, admin: false },
    },
  });
  try {
    const authority = fetchMaintainerAuthority({ owner: 'Acme', repo: 'Widget', ghFn });
    check('默认 204 后用 repository media type 读到 maintain', authority.codeowners.repositoryPermission === 'maintain');
    eq('204 恢复后成员名单仍完整去重', authority.members, ['alice', 'bob', 'zed']);
    check('204 后补打了 repository media type', calls.some((args) => (
      args.includes('orgs/acme/teams/maintainers/repos/Acme/Widget')
      && args.some((arg) => String(arg).includes('application/vnd.github.v3.repository+json'))
    )));
    check('repository media header 不含空格，避免 Windows shell 拆参', calls.some((args) => (
      args.includes('Accept:application/vnd.github.v3.repository+json')
    )));
    check('204 恢复后仍分页读成员', calls.some((args) => (
      args.includes('orgs/acme/teams/maintainers/members')
      && args.includes('--paginate')
      && args.includes('--slurp')
      && args.includes('role=all')
    )));
  } catch (error) {
    check('默认 204 后用 repository media type 读到 maintain', false, String(error?.message ?? error));
  }
}
{
  const { ghFn } = makeGh({
    teamRepoDefault: empty204(),
    teamRepoMedia: empty204(),
    teamReposList: [[{
      full_name: 'Acme/Widget',
      role_name: 'write',
      permissions: { pull: true, push: true, maintain: false, admin: false },
    }]],
  });
  try {
    const authority = fetchMaintainerAuthority({ owner: 'Acme', repo: 'Widget', ghFn });
    check('204 且 media 仍空时从 Team 仓库列表回退到 write/push', authority.codeowners.repositoryPermission === 'push');
    eq('列表回退后成员名单仍完整', authority.members, ['alice', 'bob', 'zed']);
  } catch (error) {
    check('204 且 media 仍空时从 Team 仓库列表回退到 write/push', false, String(error?.message ?? error));
  }
}
{
  const { ghFn, calls } = makeGh();
  fetchMaintainerAuthority({ owner: 'Acme', repo: 'Widget', ghFn });
  check('默认已有权限时不请求 media type', !calls.some((args) => (
    args.some((arg) => String(arg).includes('application/vnd.github.v3.repository+json'))
  )));
  check('默认已有权限时不拉 Team 仓库列表', !calls.some((args) => (
    args.includes('orgs/acme/teams/maintainers/repos') && !args.includes('orgs/acme/teams/maintainers/repos/Acme/Widget')
  )));
}
{
  const { ghFn } = makeGh({ codeownersPath: 'CODEOWNERS' });
  const authority = fetchMaintainerAuthority({ owner: 'Acme', repo: 'Widget', ghFn });
  check('第二位置回退', authority.codeowners.path === 'CODEOWNERS');
}
{
  const { ghFn } = makeGh({ codeownersPath: 'docs/CODEOWNERS' });
  const authority = fetchMaintainerAuthority({ owner: 'Acme', repo: 'Widget', ghFn });
  check('第三位置回退', authority.codeowners.path === 'docs/CODEOWNERS');
}

// 任何不完整来源都 fail closed。
throws('无 CODEOWNERS 拒绝', () => {
  const { ghFn } = makeGh({ codeownersPath: 'missing' });
  fetchMaintainerAuthority({ owner: 'Acme', repo: 'Widget', ghFn });
}, /没有可读取/);
throws('高优先级 CODEOWNERS 非 404 失败时不降级到下一位置', () => {
  const { ghFn } = makeGh({
    codeownersPath: 'CODEOWNERS',
    contentsOverrides: { '.github/CODEOWNERS': bad('HTTP 403 Forbidden') },
  });
  fetchMaintainerAuthority({ owner: 'Acme', repo: 'Widget', ghFn });
}, /403/);
throws('默认分支缺失拒绝', () => {
  const { ghFn } = makeGh({ repoMeta: {} });
  fetchMaintainerAuthority({ owner: 'Acme', repo: 'Widget', ghFn });
}, /读取 Acme\/Widget 默认分支失败/);
throws('默认分支 GraphQL 读不到仓库拒绝', () => {
  const { ghFn } = makeGh({ repoMeta: null });
  fetchMaintainerAuthority({ owner: 'Acme', repo: 'Widget', ghFn });
}, /默认分支/);
throws('默认分支 GraphQL 带 errors 即使有 data 也拒绝', () => {
  const { ghFn: inner } = makeGh();
  const ghFn = (args, options) => (args[1] === 'graphql'
    ? ok({ data: { repository: { defaultBranchRef: { name: 'main' } } }, errors: [{ message: 'partial' }] })
    : inner(args, options));
  fetchMaintainerAuthority({ owner: 'Acme', repo: 'Widget', ghFn });
}, /默认分支/);
{
  // 错误码必须保留:上游靠 MAINTAINER_AUTHORITY_UNAVAILABLE 区分"权限材料读不到"和别的异常。
  const { ghFn: inner } = makeGh();
  const ghFn = (args, options) => (args[1] === 'graphql' ? bad('HTTP 502') : inner(args, options));
  try {
    fetchMaintainerAuthority({ owner: 'Acme', repo: 'Widget', ghFn });
    check('默认分支读失败保留错误码', false, '没有抛错');
  } catch (error) {
    check('默认分支读失败保留错误码', error.code === 'MAINTAINER_AUTHORITY_UNAVAILABLE', String(error?.code));
  }
}
throws('commit SHA 异常拒绝', () => {
  const { ghFn } = makeGh({ commitMeta: { sha: 'short' } });
  fetchMaintainerAuthority({ owner: 'Acme', repo: 'Widget', ghFn });
}, /SHA 无效/);
throws('读取期间默认分支变化拒绝', () => {
  const base = makeGh();
  let commitReads = 0;
  const ghFn = (args, options) => {
    if (args.includes('repos/Acme/Widget/commits/main')) {
      commitReads += 1;
      if (commitReads === 2) return ok({ sha: 'b'.repeat(40) });
    }
    return base.ghFn(args, options);
  };
  fetchMaintainerAuthority({ owner: 'Acme', repo: 'Widget', ghFn });
}, /读取期间发生变化/);
throws('secret Team 拒绝', () => {
  const { ghFn } = makeGh({ teamMeta: { privacy: 'secret' } });
  fetchMaintainerAuthority({ owner: 'Acme', repo: 'Widget', ghFn });
}, /必须是 GitHub 可见 Team/);
throws('只读 Team 拒绝', () => {
  const { ghFn } = makeGh({ teamRepo: { permissions: { pull: true, push: false, maintain: false, admin: false } } });
  fetchMaintainerAuthority({ owner: 'Acme', repo: 'Widget', ghFn });
}, /没有可验证的 write\/maintain\/admin 权限/);
throws('Team 仓库权限形状异常拒绝', () => {
  const { ghFn } = makeGh({ teamRepo: {} });
  fetchMaintainerAuthority({ owner: 'Acme', repo: 'Widget', ghFn });
}, /没有可验证的 write\/maintain\/admin 权限/);
throws('204 且 media 只读仍拒绝', () => {
  const { ghFn } = makeGh({
    teamRepoDefault: empty204(),
    teamRepoMedia: { permissions: { pull: true, push: false, maintain: false, admin: false }, role_name: 'read' },
    teamReposList: [[]],
  });
  fetchMaintainerAuthority({ owner: 'Acme', repo: 'Widget', ghFn });
}, /没有可验证的 write\/maintain\/admin 权限/);
throws('204 且列表没有该仓库仍拒绝', () => {
  const { ghFn } = makeGh({
    teamRepoDefault: empty204(),
    teamRepoMedia: empty204(),
    teamReposList: [[{
      full_name: 'Acme/Other',
      permissions: { pull: true, push: true, maintain: false, admin: false },
    }]],
  });
  fetchMaintainerAuthority({ owner: 'Acme', repo: 'Widget', ghFn });
}, /没有可验证的 write\/maintain\/admin 权限/);
throws('默认 Team 仓库权限 403 不伪装成 204', () => {
  const { ghFn } = makeGh({
    teamRepoDefault: bad('HTTP 403: Resource not accessible by personal access token'),
  });
  fetchMaintainerAuthority({ owner: 'Acme', repo: 'Widget', ghFn });
}, /403/);
throws('Team API 失败拒绝', () => {
  const { ghFn } = makeGh({ teamResult: bad('HTTP 403 Forbidden') });
  fetchMaintainerAuthority({ owner: 'Acme', repo: 'Widget', ghFn, maintainerAllowlist: ['fmfsaisai'] });
}, /403/);
throws('分页结果形状异常拒绝', () => {
  const { ghFn } = makeGh({ teamResult: ok({ login: 'alice' }) });
  fetchMaintainerAuthority({ owner: 'Acme', repo: 'Widget', ghFn });
}, /分页.*形状异常/);
throws('成员对象异常拒绝', () => {
  const { ghFn } = makeGh({ members: [[{ login: 'alice' }, {}]] });
  fetchMaintainerAuthority({ owner: 'Acme', repo: 'Widget', ghFn });
}, /无效账号/);
throws('空 Team 拒绝', () => {
  const { ghFn } = makeGh({ members: [[]] });
  fetchMaintainerAuthority({ owner: 'Acme', repo: 'Widget', ghFn });
}, /没有可验证的有效成员/);
throws('CODEOWNERS 响应形状异常拒绝', () => {
  const { ghFn } = makeGh({
    contentsOverrides: {
      '.github/CODEOWNERS': ok({ type: 'file', encoding: 'none', content: null }),
    },
  });
  fetchMaintainerAuthority({ owner: 'Acme', repo: 'Widget', ghFn });
}, /不是可读取的 base64/);

// digest 只跟有效权限变化；抓取时间、默认分支 SHA、blob SHA 不影响。
const baseAuthority = {
  version: MAINTAINER_AUTHORITY_VERSION,
  repository: 'Acme/Widget',
  fetchedAt: '2026-08-24T00:00:00Z',
  base: { ref: 'main', sha: 'a'.repeat(40) },
  codeowners: {
    path: '.github/CODEOWNERS', blobSha: 'blob-a', org: 'acme', teamSlug: 'maintainers', teamHandle: '@acme/maintainers',
    teamPrivacy: 'closed', repositoryPermission: 'push',
  },
  teamMembers: ['alice', 'bob'],
  teamMemberCount: 2,
  allowlistedMembers: [],
  allowlistedMemberCount: 0,
  members: ['alice', 'bob'],
  memberCount: 2,
};
const baseDigest = computeMaintainerAuthorityDigest(baseAuthority);
check('无关审计字段不改 digest', baseDigest === computeMaintainerAuthorityDigest({
  ...baseAuthority,
  fetchedAt: '2026-08-25T00:00:00Z',
  base: { ref: 'main', sha: 'b'.repeat(40) },
  codeowners: { ...baseAuthority.codeowners, blobSha: 'blob-b' },
}));
check('成员顺序与大小写不改 digest', baseDigest === computeMaintainerAuthorityDigest({
  ...baseAuthority, members: ['BOB', 'Alice'],
}));
check('成员变化会改 digest', baseDigest !== computeMaintainerAuthorityDigest({
  ...baseAuthority,
  allowlistedMembers: ['carol'], allowlistedMemberCount: 1,
  members: ['alice', 'bob', 'carol'], memberCount: 3,
}));
check('有效成员不变但来源变化仍会改 digest', baseDigest !== computeMaintainerAuthorityDigest({
  ...baseAuthority,
  teamMembers: ['alice'], teamMemberCount: 1,
  allowlistedMembers: ['bob'], allowlistedMemberCount: 1,
}));
check('根 Team 变化会改 digest', baseDigest !== computeMaintainerAuthorityDigest({
  ...baseAuthority,
  codeowners: { ...baseAuthority.codeowners, teamSlug: 'owners', teamHandle: '@acme/owners' },
}));
check('Team 仓库权限变化会改 digest', baseDigest !== computeMaintainerAuthorityDigest({
  ...baseAuthority,
  codeowners: { ...baseAuthority.codeowners, repositoryPermission: 'maintain' },
}));

const snapshot = { ...baseAuthority, digest: baseDigest, runToken: '12345678-abcd' };
check('合法快照通过', validateMaintainerAuthoritySnapshot(snapshot, {
  owner: 'Acme', repo: 'Widget', lockToken: '12345678-abcd', expectedDigest: baseDigest,
}) === snapshot);
throws('旧锁 token 拒绝', () => validateMaintainerAuthoritySnapshot(snapshot, {
  owner: 'Acme', repo: 'Widget', lockToken: 'other-token', expectedDigest: baseDigest,
}), /不属于当前 review 锁/);
throws('错误仓库拒绝', () => validateMaintainerAuthoritySnapshot(snapshot, {
  owner: 'Acme', repo: 'Other', lockToken: '12345678-abcd', expectedDigest: baseDigest,
}), /仓库不匹配/);
throws('成员未规范化拒绝', () => validateMaintainerAuthoritySnapshot({
  ...snapshot, teamMembers: ['Bob', 'alice'],
}, { owner: 'Acme', repo: 'Widget', lockToken: '12345678-abcd' }), /去重、排序的小写/);
throws('最终成员不是并集拒绝', () => validateMaintainerAuthoritySnapshot({
  ...snapshot, members: ['alice'], memberCount: 1,
}, { owner: 'Acme', repo: 'Widget', lockToken: '12345678-abcd' }), /不是 Team 与补充白名单的并集/);
throws('快照篡改拒绝', () => validateMaintainerAuthoritySnapshot({
  ...snapshot,
  allowlistedMembers: ['carol'], allowlistedMemberCount: 1,
  members: ['alice', 'bob', 'carol'], memberCount: 3,
}, { owner: 'Acme', repo: 'Widget', lockToken: '12345678-abcd' }), /digest 校验失败/);
throws('expected digest 变化拒绝', () => validateMaintainerAuthoritySnapshot(snapshot, {
  owner: 'Acme', repo: 'Widget', lockToken: '12345678-abcd', expectedDigest: `sha256:${'f'.repeat(64)}`,
}), /权限已变化/);

const memberPolicy = evaluateMaintainerApprovalPolicy({
  authorLogin: 'ALICE', viewerLogin: 'Bob', authority: snapshot,
});
check('维护者作者免独立 Approve', memberPolicy.authorIsMaintainer && memberPolicy.approvalRequired === false);
check('另一位维护者 viewer 可 Approve', memberPolicy.viewerCanApprove && !memberPolicy.viewerIsAuthor);
check('非维护者作者需要 Approve', evaluateMaintainerApprovalPolicy({
  authorLogin: 'outsider', authority: snapshot,
}).approvalRequired);
check('维护者作者获得 approval exemption', evaluateApprovalExemption({
  authorLogin: 'alice', authority: snapshot,
}).exempt);
const allowlistAuthority = {
  ...snapshot,
  allowlistedMembers: ['fmfsaisai'], allowlistedMemberCount: 1,
  members: ['alice', 'bob', 'fmfsaisai'], memberCount: 3,
};
const allowlistPolicy = evaluateMaintainerApprovalPolicy({
  authorLogin: 'fmfsaisai', viewerLogin: 'fmfsaisai', authority: allowlistAuthority,
});
check('补充白名单作者免独立 Approve', allowlistPolicy.authorIsMaintainer && allowlistPolicy.approvalRequired === false);
check('viewer=作者时不得自批', allowlistPolicy.viewerIsMaintainer &&
  allowlistPolicy.viewerIsAuthor && !allowlistPolicy.viewerCanApprove);
const crossMaintainerPolicy = evaluateMaintainerApprovalPolicy({
  authorLogin: 'fmfsaisai', viewerLogin: 'alice', authority: allowlistAuthority,
});
check('另一位维护者可为白名单维护者作者 Approve',
  crossMaintainerPolicy.authorIsMaintainer && crossMaintainerPolicy.viewerCanApprove);
check('补充白名单来源可审计',
  allowlistPolicy.authorAuthoritySource === 'maintainer-allowlist' &&
  evaluateApprovalExemption({ authorLogin: 'fmfsaisai', authority: allowlistAuthority }).source === 'maintainer-allowlist');
check('selfFix/static rules 不提供 exemption', !evaluateApprovalExemption({
  authorLogin: 'magiclizi', authority: snapshot, rules: { selfFixAuthors: ['magiclizi'] },
}).exempt);

// ── [MIVO-PATCH team-admin-exempt] repo-admins 下经团队获得 admin 的作者免维护者确认门与界面证据门（PraiseZhu/Review-PR#300）──
{
  const permCalls = [];
  const adminRes = fetchRepoAuthorAdminPermission({
    owner: 'Acme', repo: 'Widget', login: 'TeamAdmin',
    ghFn: (args) => {
      permCalls.push(args);
      return ok({ permission: 'admin', role_name: 'admin', user: { login: 'TeamAdmin', type: 'User', permissions: { admin: true } } });
    },
  });
  eq('单作者权限：真人 admin 判 true', adminRes, { verified: true, admin: true });
  eq('单作者权限：调用 collaborators/<login>/permission', permCalls[0],
    ['api', '--method', 'GET', 'repos/Acme/Widget/collaborators/teamadmin/permission']);

  eq('单作者权限：write 判 false', fetchRepoAuthorAdminPermission({
    owner: 'Acme', repo: 'Widget', login: 'regularuser',
    ghFn: () => ok({ permission: 'write', role_name: 'write', user: { login: 'regularuser', type: 'User', permissions: { admin: false } } }),
  }), { verified: true, admin: false });

  eq('单作者权限：返回 Bot 类型不判 admin', fetchRepoAuthorAdminPermission({
    owner: 'Acme', repo: 'Widget', login: 'svcaccount',
    ghFn: () => ok({ permission: 'admin', role_name: 'admin', user: { login: 'svcaccount', type: 'Bot', permissions: { admin: true } } }),
  }), { verified: true, admin: false });

  let botCalled = false;
  const botRes = fetchRepoAuthorAdminPermission({
    owner: 'Acme', repo: 'Widget', login: 'automation[bot]',
    ghFn: () => { botCalled = true; return ok({ permission: 'admin' }); },
  });
  check('单作者权限：bot 登录名不查接口且不判 admin', !botCalled && !botRes.verified && !botRes.admin && /bot 账号/.test(botRes.error));

  const failRes = fetchRepoAuthorAdminPermission({
    owner: 'Acme', repo: 'Widget', login: 'teamadmin',
    ghFn: () => bad('HTTP 403 Forbidden'),
  });
  check('单作者权限：gh 失败按非 admin 并带原因', !failRes.verified && !failRes.admin && /HTTP 403 Forbidden/.test(failRes.error));

  const throwRes = fetchRepoAuthorAdminPermission({
    owner: 'Acme', repo: 'Widget', login: 'teamadmin',
    ghFn: () => { throw new Error('network timeout'); },
  });
  check('单作者权限：抛错按非 admin 并带原因', !throwRes.verified && !throwRes.admin && /network timeout/.test(throwRes.error));

  const badJsonRes = fetchRepoAuthorAdminPermission({
    owner: 'Acme', repo: 'Widget', login: 'teamadmin',
    ghFn: () => ({ ok: true, stdout: '{invalid', stderr: '', status: 0 }),
  });
  check('单作者权限：非法 JSON 按非 admin 并带原因', !badJsonRes.verified && !badJsonRes.admin && Boolean(badJsonRes.error));

  // SC1 / SC2 / SC3 / SC4: 真实跑 context.mjs + decideGate + pr-write-guard + signoff-hold --signoff-mode notice
  const dir = mkdtempSync(join(tmpdir(), 'team-admin-exempt-test-'));
  try {
    const repoRoot = join(dir, 'repo');
    mkdirSync(repoRoot);
    for (const args of [['init', '--quiet'], ['remote', 'add', 'origin', 'https://github.com/o/r.git']]) {
      const init = spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8', windowsHide: true });
      check(`git ${args[0]} 成功`, init.status === 0, init.stderr);
    }
    const fixtureFile = join(dir, 'fixture.json');
    const mockFile = join(dir, 'mock.mjs');
    writeFileSync(mockFile, `import { readFileSync, writeFileSync } from 'node:fs';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const original = childProcess.spawnSync;
childProcess.spawnSync = (command, args, options) => {
  if (command !== 'gh') return original(command, args, options);
  const f = JSON.parse(readFileSync(process.env.TEAM_ADMIN_FIXTURE, 'utf8'));
  const done = (value) => ({ status: 0, signal: null, stdout: typeof value === 'string' ? value : JSON.stringify(value), stderr: '' });
  const fail = (message) => ({ status: 1, signal: null, stdout: '', stderr: message });
  if (args[0] === 'pr' && args[1] === 'diff') return done(f.diff);
  if (args[0] === 'pr' && args[1] === 'view') {
    const fields = args[args.indexOf('--json') + 1];
    if (fields === 'statusCheckRollup') return done({ statusCheckRollup: [] });
    return done(f.meta);
  }
  if (args[0] === 'api' && args[1] === 'graphql') {
    const query = JSON.parse(options.input).query;
    if (query.includes('reviewThreads(')) return done({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: f.reviewThreads ?? [] } } } } });
    if (query.includes('defaultBranchRef') && !query.includes('pullRequest(')) return done({ data: { repository: { defaultBranchRef: { name: 'main' } } } });
    return done({ data: { viewer: { login: 'directadmin' }, repository: { defaultBranchRef: { name: 'main' }, pullRequest: { id: 'PR_fixture' } } } });
  }
  if (args[0] === 'api' && args[1] === 'user') return done('directadmin\\n');
  if (args[0] === 'issue' && args[1] === 'create') return done('https://github.com/o/r/issues/88\\n');
  if (args[0] === 'issue' && args[1] === 'comment') return done('');
  if (args[0] === 'issue' && args[1] === 'close') return done('');
  if (args[0] === 'pr' && args[1] === 'comment') return done('');
  const endpoint = args.find((arg) => typeof arg === 'string' && arg.startsWith('repos/'));
  if (args[0] === 'api' && endpoint) {
    const methodAt = args.indexOf('--method');
    const method = methodAt >= 0 ? String(args[methodAt + 1]).toUpperCase() : 'GET';
    if (endpoint.endsWith('/files')) return done([f.files.map((item) => ({ filename: item.path, ...item }))]);
    if (endpoint.endsWith('/reviews') && method === 'POST') {
      const payload = JSON.parse(options?.input ?? '{}');
      const created = {
        id: 902,
        state: payload.event === 'APPROVE' ? 'APPROVED' : String(payload.event ?? 'COMMENTED'),
        commit_id: payload.commit_id ?? f.meta.headRefOid,
        submitted_at: '2026-12-16T02:00:00Z',
        user: { login: f.viewer ?? 'praisebuild[bot]', type: 'Bot' },
        body: payload.body ?? '',
        html_url: 'https://github.com/o/r/pull/42#pullrequestreview-902',
      };
      f.reviews = [...(f.reviews ?? []), created];
      writeFileSync(process.env.TEAM_ADMIN_FIXTURE, JSON.stringify(f));
      return done(created);
    }
    if (endpoint.includes('/reviews/') && endpoint.endsWith('/dismissals') && method === 'PUT') {
      const reviewId = Number(endpoint.split('/reviews/')[1].split('/dismissals')[0]);
      f.reviews = (f.reviews ?? []).map((rev) => (rev.id === reviewId ? { ...rev, state: 'DISMISSED' } : rev));
      f.dismissCalls = [...(f.dismissCalls ?? []), { reviewId, body: JSON.parse(options?.input ?? '{}') }];
      writeFileSync(process.env.TEAM_ADMIN_FIXTURE, JSON.stringify(f));
      return done({ id: reviewId, state: 'DISMISSED' });
    }
    if (endpoint.endsWith('/reviews')) return done([f.reviews ?? []]);
    if (endpoint.endsWith('/comments')) return done([[]]);
    if (endpoint.endsWith('/commits')) return done([[{ sha: f.meta.headRefOid, commit: { committer: { date: '2026-12-16T00:00:00Z' }, message: 'fix: ui' } }]]);
    if (endpoint === 'repos/o/r/commits/main') return done({ sha: f.meta.baseRefOid });
    if (endpoint === 'repos/o/r/collaborators') return done([[{ login: 'directadmin', type: 'User', permissions: { admin: true } }]]);
    if (endpoint.includes('/collaborators/') && endpoint.endsWith('/permission')) {
      const login = decodeURIComponent(endpoint.split('/collaborators/')[1].split('/permission')[0]).toLowerCase();
      const resp = f.permissions?.[login];
      if (!resp) return fail('HTTP 404 Not Found');
      return resp.ok === false ? fail(resp.stderr || 'HTTP 403 Forbidden') : done(resp.body);
    }
    if (endpoint.includes('/actions/runs?')) return done({ workflow_runs: [] });
    if (endpoint.includes('/compare/')) return done({ behind_by: 0, merge_base_commit: { commit: { committer: { date: '2026-12-16T00:00:00Z' } } } });
  }
  throw new Error('Unexpected gh call: ' + JSON.stringify(args));
};
syncBuiltinESMExports();
`);
    const rulesFile = fileURLToPath(new URL('../config/repos/xindong__cindy-mivo-plugin/pr-rules.json', import.meta.url));
    const baseEnv = {
      ...process.env,
      REVIEW_PR_REPO_ROOT: repoRoot,
      REVIEW_PR_STATE_DIR: join(dir, 'state'),
      REVIEW_PR_RULES_FILE: rulesFile,
      NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import=${pathToFileURL(mockFile).href}`].filter(Boolean).join(' '),
      TEAM_ADMIN_FIXTURE: fixtureFile,
    };
    const stateOut = spawnSync(process.execPath, ['--input-type=module', '-e',
      `import { STATE_DIR } from ${JSON.stringify(new URL('./lib.mjs', import.meta.url).href)}; process.stdout.write(STATE_DIR);`],
    { cwd: repoRoot, env: baseEnv, encoding: 'utf8', windowsHide: true });
    check('解析测试 STATE_DIR 成功', stateOut.status === 0, stateOut.stderr);
    const stateDir = stateOut.stdout;
    const headSha = 'a'.repeat(40);
    const baseSha = 'b'.repeat(40);
    const lockToken = 'team-admin-fixture-lock';
    const repoAdminAuthority = {
      version: MAINTAINER_AUTHORITY_VERSION,
      repository: 'o/r',
      source: MAINTAINER_SOURCE_REPO_ADMINS,
      fetchedAt: '2026-12-16T00:00:00.000Z',
      base: { ref: 'main', sha: baseSha },
      codeowners: { path: null, teamHandle: null },
      teamMembers: [], teamMemberCount: 0,
      allowlistedMembers: [], allowlistedMemberCount: 0,
      members: ['directadmin'], memberCount: 1,
      runToken: lockToken,
    };
    repoAdminAuthority.digest = computeMaintainerAuthorityDigest(repoAdminAuthority);
    writeFileSync(join(stateDir, 'lock.json'), JSON.stringify({ token: lockToken }));
    writeFileSync(join(stateDir, `maintainer-authority-${lockToken}.json`), JSON.stringify(repoAdminAuthority));

    const uiFile = 'modules/canvas/src/workspace/editor/Toolbar.tsx';
    const uiDiff = `diff --git a/${uiFile} b/${uiFile}\n--- a/${uiFile}\n+++ b/${uiFile}\n@@ -1 +1 @@\n-old\n+new\n`;
    const runContextFor = (author, permissions) => {
      writeFileSync(fixtureFile, JSON.stringify({
        diff: uiDiff,
        files: [{ path: uiFile, additions: 1, deletions: 1 }],
        permissions,
        meta: {
          number: 42, title: 'fix: adjust toolbar spacing',
          body: '## 改动与效果\n调整按钮间距\n\n## 验证\n单测通过\n\n## 风险与回滚\n低风险，可 revert',
          state: 'OPEN', isDraft: false, mergedAt: null, createdAt: '2026-12-16T00:00:00Z',
          headRefName: 'fix/toolbar', headRefOid: headSha, baseRefName: 'main', baseRefOid: baseSha,
          isCrossRepository: false, author: { login: author }, labels: [],
          mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviewDecision: 'REVIEW_REQUIRED',
          url: 'https://github.com/o/r/pull/42',
        },
      }));
      const res = spawnSync(process.execPath, [fileURLToPath(new URL('./context.mjs', import.meta.url)), '42', '--lock-token', lockToken],
        { cwd: repoRoot, env: baseEnv, encoding: 'utf8', windowsHide: true });
      check(`context.mjs(${author}) 退出码 0`, res.status === 0, res.stdout + res.stderr);
      return JSON.parse(res.stdout);
    };

    // SC1 + SC2: 经团队获得 admin 的作者（不在 admin 列表内，单独查权限为 admin）
    const teamAdminCtx = runContextFor('teamadmin', {
      teamadmin: { ok: true, body: { permission: 'admin', role_name: 'admin', user: { login: 'teamadmin', type: 'User', permissions: { admin: true } } } },
    });
    check('SC1: 经团队 admin 作者不进入维护者集合', teamAdminCtx.approvalPolicy.authorIsMaintainer === false);
    check('SC1: 经团队 admin 作者确认门判为豁免', teamAdminCtx.signoff.authorExempt === true);
    eq('SC1: 记明单独查权限通过', teamAdminCtx.signoff.authorAdminCheck, { verified: true, admin: true });
    check('SC1: 确认门不阻断且不挂 awaiting-discussion', teamAdminCtx.signoff.blocking === false && teamAdminCtx.signoff.labels.desired === false);
    const teamAdminDecision = decideGate(teamAdminCtx);
    check('SC1: 判门不拦 PR（stage=review）', teamAdminDecision.stage === 'review', JSON.stringify(teamAdminDecision));
    eq('SC1: 判门动作仅为通知型确认 issue', teamAdminDecision.actions,
      [{ script: 'signoff-hold', mode: 'full', kind: 'product', issueMode: 'notice' }]);

    // 真实跑 signoff-hold.mjs --signoff-mode notice：经 pr-write-guard 校验放行，自动创建并关闭通知 issue，不打 awaiting-discussion
    const noticePayload = join(dir, 'notice-payload.json');
    writeFileSync(noticePayload, JSON.stringify({
      issueTitle: '维护者确认 · PR #42（产品 / UI 变更）',
      issueBody: '变更摘要：调整按钮间距',
      commentBody: '本次改动已自动发通知 issue：{{ISSUE_URL}}',
    }));
    const holdRes = spawnSync(process.execPath, [
      fileURLToPath(new URL('./signoff-hold.mjs', import.meta.url)),
      '42', '--kind', 'product', '--signoff-mode', 'notice', '--payload-file', noticePayload,
      '--lock-token', lockToken, '--expected-head', headSha, '--expected-authority-digest', repoAdminAuthority.digest,
    ], { cwd: repoRoot, env: baseEnv, encoding: 'utf8', windowsHide: true });
    check('SC1: signoff-hold --signoff-mode notice 成功执行', holdRes.status === 0, holdRes.stdout + holdRes.stderr);
    const holdOut = JSON.parse(holdRes.stdout);
    check('SC1: 通知型 issue 创建并自动关闭且不挂标签',
      holdOut.ok === true && holdOut.notice === true && holdOut.issueCreated === true && holdOut.commented === true && holdOut.issueClosed === true && holdOut.labels === undefined,
      holdRes.stdout);

    // pr-write-guard: 经团队 admin 的作者拒绝普通 hold，允许 signoff-notice
    const makeGuard = (purpose, author, permResponse) => createPrWriteGuard(
      { owner: 'o', repo: 'r', pr: 42, lockToken, expectedHead: headSha, expectedAuthorityDigest: repoAdminAuthority.digest, purpose },
      {
        assertActiveReviewLock: () => {},
        fetchMaintainerAuthority: () => repoAdminAuthority,
        gh: (args) => {
          if (args[0] === 'api' && args[1] === 'user') return { ok: true, stdout: 'directadmin\n', stderr: '' };
          if (args.some((a) => typeof a === 'string' && a.endsWith('/permission'))) return permResponse;
          return { ok: true, stdout: '', stderr: '' };
        },
        ghJson: () => ({ state: 'OPEN', isDraft: false, headRefOid: headSha, author: { login: author }, updatedAt: '2026-12-16T00:00:00Z' }),
        recordSelfWrite: () => {},
      },
    );
    throws('SC1: pr-write-guard 拒绝经团队 admin 的普通 hold', () => makeGuard(
      'hold', 'teamadmin', ok({ permission: 'admin', role_name: 'admin', user: { login: 'teamadmin', type: 'User' } }),
    )(['issue', 'create']), /仓库 admin 作者免前置确认门/);

    // SC2: 同一经团队 admin 作者改界面且缺截图，界面证据门按 admin 判不打回
    check('SC2: 经团队 admin 缺界面截图时 uiEvidenceMissing=true 但不打回',
      teamAdminCtx.format.uiEvidenceMissing === true && teamAdminCtx.format.uiEvidenceRequired === false && teamAdminCtx.format.formatPass === true);
    eq('SC2: uiEvidenceAuthorAdmin 记为 admin', teamAdminCtx.format.uiEvidenceAuthorAdmin, { verified: true, admin: true });

    // 对照：普通非 admin 作者改同一界面，确认门拦且界面证据门打回
    const regularCtx = runContextFor('regularuser', {
      regularuser: { ok: true, body: { permission: 'write', role_name: 'write', user: { login: 'regularuser', type: 'User', permissions: { admin: false } } } },
    });
    check('对照 SC1/SC2: 普通非 admin 作者确认门阻断且缺截图打回',
      regularCtx.signoff.authorExempt === false && regularCtx.signoff.blocking === true &&
      regularCtx.format.uiEvidenceRequired === true && regularCtx.format.formatPass === false);

    // SC3: 放行权不变——经团队 admin 在别人的确认 issue 评「同意放行」或 Approve，都不算维护者放行
    const otherPrRelease = selectDiscussionIssueReleases({
      issue: {
        title: '维护者确认 · PR #99',
        body: '关联 PR:#99\n\n<!-- review-pr:signoff-mode=normal -->',
        comments: [{ author: { login: 'teamadmin', type: 'User' }, body: '同意放行', createdAt: '2026-12-16T01:00:00Z' }],
      },
      pr: 99, maintainers: repoAdminAuthority.members, authorLogin: 'regularuser',
      syncBots: ['github-actions[bot]'], slackEnabled: true, commentEnabled: true,
      prCreatedAt: '2026-12-16T00:00:00Z', repoAdminSource: true,
    });
    check('SC3: 经团队 admin 在别人确认 issue 评论「同意放行」不算放行', otherPrRelease.issueCommentRelease === null);
    const otherPrReview = evaluateMaintainerReview({
      reviews: [{ author: { login: 'teamadmin', __typename: 'User' }, state: 'APPROVED', submittedAt: '2026-12-16T01:00:00Z', body: '' }],
      maintainers: repoAdminAuthority.members, latestCommitDate: '2026-12-16T00:00:00Z', authorLogin: 'regularuser',
    });
    check('SC3: 经团队 admin 在别人 PR Approve 不算维护者放行', otherPrReview.released === null);
    check('SC3: 经团队 admin viewer 仍非维护者', evaluateMaintainerApprovalPolicy({
      authorLogin: 'regularuser', viewerLogin: 'teamadmin', authority: repoAdminAuthority,
    }).viewerIsMaintainer === false);
    const directRelease = selectDiscussionIssueReleases({
      issue: {
        title: '维护者确认 · PR #99',
        body: '关联 PR:#99\n\n<!-- review-pr:signoff-mode=normal -->',
        comments: [{ author: { login: 'directadmin', type: 'User' }, body: '同意放行', createdAt: '2026-12-16T01:00:00Z' }],
      },
      pr: 99, maintainers: repoAdminAuthority.members, authorLogin: 'regularuser',
      syncBots: ['github-actions[bot]'], slackEnabled: true, commentEnabled: true,
      prCreatedAt: '2026-12-16T00:00:00Z', repoAdminSource: true,
    });
    check('SC3 对照: 维护者集合内的直接 admin 评论「同意放行」照常生效', directRelease.issueCommentRelease?.by === 'directadmin');

    // SC4: 单独读作者权限失败时按非豁免、非 admin 处理，记录写明原因
    const failedPermCtx = runContextFor('teamadmin', {
      teamadmin: { ok: false, stderr: 'HTTP 403 Forbidden: resource not accessible' },
    });
    check('SC4: 读权限失败按非豁免处理并阻断确认门',
      failedPermCtx.signoff.authorExempt === false && failedPermCtx.signoff.blocking === true && failedPermCtx.signoff.labels.desired === true);
    check('SC4: signoff.authorAdminCheck 记明失败原因',
      failedPermCtx.signoff.authorAdminCheck?.verified === false &&
      failedPermCtx.signoff.authorAdminCheck?.admin === false &&
      /HTTP 403 Forbidden/.test(failedPermCtx.signoff.authorAdminCheck?.error ?? ''));
    check('SC4: format.uiEvidenceAuthorAdmin 记明失败原因且界面证据门不放行',
      failedPermCtx.format.uiEvidenceAuthorAdmin?.verified === false &&
      failedPermCtx.format.uiEvidenceAuthorAdmin?.admin === false &&
      /HTTP 403 Forbidden/.test(failedPermCtx.format.uiEvidenceAuthorAdmin?.error ?? '') &&
      failedPermCtx.format.uiEvidenceRequired === true);
    check('SC4: 读权限失败时判门拦在 maintainer-signoff', decideGate(failedPermCtx).outcome === 'maintainer-signoff');
    throws('SC4: pr-write-guard 读权限失败时拒绝 signoff-notice', () => makeGuard(
      'signoff-notice', 'teamadmin', bad('HTTP 403 Forbidden'),
    )(['issue', 'create']), /非豁免作者不发通知 issue/);

    // SC8: 已被误拦的 PR（审查机此前因「缺界面证据」发了 CHANGES_REQUESTED），换版后下一轮审查判作者为 admin，
    // 格式门放行、自解死锁放行送审，审查通过后改判 APPROVED（或自撤这条 CHANGES_REQUESTED），不再挡合并。
    const staleFormatReview = {
      id: 901,
      user: { login: 'praisebuild[bot]', type: 'Bot' },
      state: 'CHANGES_REQUESTED',
      commit_id: headSha,
      submitted_at: '2026-12-16T00:05:00Z',
      body: `<!-- review-pr:gate-review kind=format head=${headSha} -->\n\n缺界面证据：请补充改动后的截图`,
    };
    const appViewerEnv = { ...baseEnv, REVIEW_PR_VIEWER_LOGIN: 'praisebuild[bot]' };
    const writeBlockedFixture = () => writeFileSync(fixtureFile, JSON.stringify({
      viewer: 'praisebuild[bot]',
      diff: uiDiff,
      files: [{ path: uiFile, additions: 1, deletions: 1 }],
      reviews: [staleFormatReview],
      permissions: {
        teamadmin: { ok: true, body: { permission: 'admin', role_name: 'admin', user: { login: 'teamadmin', type: 'User', permissions: { admin: true } } } },
      },
      meta: {
        number: 42, title: 'fix: adjust toolbar spacing',
        body: '## 改动与效果\n调整按钮间距\n\n## 验证\n单测通过\n\n## 风险与回滚\n低风险，可 revert',
        state: 'OPEN', isDraft: false, mergedAt: null, createdAt: '2026-12-16T00:00:00Z',
        headRefName: 'fix/toolbar', headRefOid: headSha, baseRefName: 'main', baseRefOid: baseSha,
        isCrossRepository: false, author: { login: 'teamadmin' }, labels: [],
        mergeable: 'MERGEABLE', mergeStateStatus: 'BLOCKED', reviewDecision: 'CHANGES_REQUESTED',
        url: 'https://github.com/o/r/pull/42',
      },
    }));
    writeBlockedFixture();
    const sc8CtxRes = spawnSync(process.execPath, [fileURLToPath(new URL('./context.mjs', import.meta.url)), '42', '--lock-token', lockToken],
      { cwd: repoRoot, env: appViewerEnv, encoding: 'utf8', windowsHide: true });
    check('SC8: 已被误拦 PR 重跑 context 退出码 0', sc8CtxRes.status === 0, sc8CtxRes.stdout + sc8CtxRes.stderr);
    const sc8Ctx = JSON.parse(sc8CtxRes.stdout);
    check('SC8: 换版后格式门不再因缺截图打回', sc8Ctx.format.uiEvidenceRequired === false && sc8Ctx.format.formatPass === true);
    check('SC8: 审查机此前发的格式门 CR 判为 self-resolvable、可进重审',
      sc8Ctx.gate.selfBlockedResolvable === true && sc8Ctx.gate.blockClass === 'self-resolvable' && sc8Ctx.gate.gatePass === true && sc8Ctx.auto.action === 'review');
    const sc8Decision = decideGate(sc8Ctx);
    check('SC8: 判门直接放行送审，不挂 ui-evidence 挂起门，不再发 request-changes',
      sc8Decision.stage === 'review' && !sc8Decision.pendingGates && !sc8Decision.actions.some((a) => a.script === 'request-changes'),
      JSON.stringify(sc8Decision));

    // 路径 A（审查机默认发布路径）：approve-reviewed-pr --review-clean 以 APPROVED 覆盖先前的格式门 CHANGES_REQUESTED
    const approveRes = spawnSync(process.execPath, [
      fileURLToPath(new URL('./approve-reviewed-pr.mjs', import.meta.url)),
      '42', '--review-clean', '--lock-token', lockToken,
      '--expected-head', headSha, '--expected-authority-digest', repoAdminAuthority.digest,
    ], { cwd: repoRoot, env: appViewerEnv, encoding: 'utf8', windowsHide: true });
    check('SC8: approve-reviewed-pr 改判 APPROVED 覆盖误拦 CR 退出码 0', approveRes.status === 0, approveRes.stdout + approveRes.stderr);
    const approveOut = JSON.parse(approveRes.stdout);
    check('SC8: 已提交 APPROVED 且回执核验通过', approveOut.approved === true && approveOut.approval?.status === 'verified', approveRes.stdout);

    // 路径 B（自撤审查路径）：dismiss-own-review --review-clean 直接撤掉这条格式门 CHANGES_REQUESTED (#901)
    writeBlockedFixture();
    const dismissRes = spawnSync(process.execPath, [
      fileURLToPath(new URL('./dismiss-own-review.mjs', import.meta.url)),
      '42', '--review-clean', '--lock-token', lockToken,
      '--expected-head', headSha, '--expected-authority-digest', repoAdminAuthority.digest,
    ], { cwd: repoRoot, env: appViewerEnv, encoding: 'utf8', windowsHide: true });
    check('SC8: dismiss-own-review 自撤误拦 CR 退出码 0', dismissRes.status === 0, dismissRes.stdout + dismissRes.stderr);
    const dismissOut = JSON.parse(dismissRes.stdout);
    check('SC8: 成功撤掉误拦的 review #901',
      dismissOut.ok === true && JSON.stringify(dismissOut.dismissed) === '[901]' && dismissOut.dismissedCount === 1 && dismissOut.errors.length === 0,
      dismissRes.stdout);

    // Mini 上线一次性唤醒：此前停在 format / maintainer-signoff / changes-requested 的 PR 会被标 retry 一次，进入换版后的下一轮审查
    const wakeOut = toOutcomeWake({
      roundState: { prs: { 42: { outcome: 'format' }, 43: { outcome: 'maintainer-signoff' }, 44: { outcome: 'review-only' }, 45: { outcome: 'changes-requested' } } },
      alreadyDone: false,
      outcomes: ['format', 'maintainer-signoff', 'changes-requested'],
    });
    eq('SC8: 一次性唤醒标记唤醒 format / maintainer-signoff / changes-requested，不动其它 outcome', wakeOut.wake, [42, 43, 45]);
    const roundSource = readFileSync(fileURLToPath(new URL('../../mivo/prereview/round.mjs', import.meta.url)), 'utf8');
    check('SC8: round.mjs 已登记 team-admin-exempt-cr-wake.json 一次性唤醒（含 changes-requested）',
      roundSource.includes("['team-admin-exempt-cr-wake.json', { outcomes: ['format', 'maintainer-signoff', 'changes-requested'], event: 'wake-team-admin-exempt-cr' }]"));
    check('SC8: round.mjs executeGateAction 支持 dismiss-stale-format-review 动作',
      roundSource.includes("case 'dismiss-stale-format-review':") && roundSource.includes("'--allow-same-head-format'"));

    // SC8 真实路径：自发 format 门禁 CHANGES_REQUESTED（同 head）+ 1 条外部机器人未解决 thread
    // → 前一轮已写成 changes-requested → 换版唤醒 → context 标出 staleFormatGateReviewIds 且不再判 review-changes-requested
    // → decideGate 挂 dismiss-stale-format-review → dismiss-stale-reviews --gate-clean --allow-same-head-format 自动撤掉该 review（不靠作者推新提交）
    const botThread = {
      id: 'PRRT_bot_1',
      isResolved: false,
      isOutdated: false,
      path: uiFile,
      line: 1,
      comments: {
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: [{
          id: 'PRRC_bot_1',
          author: { login: 'external-bot', __typename: 'Bot' },
          body: 'Automated suggestion on error handling',
          createdAt: '2026-12-16T00:02:00Z',
          updatedAt: '2026-12-16T00:02:00Z',
          url: 'https://github.com/o/r/pull/42#discussion_r1',
        }],
      },
    };
    const humanThread = {
      id: 'PRRT_human_1',
      isResolved: false,
      isOutdated: false,
      path: uiFile,
      line: 1,
      comments: {
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: [{
          id: 'PRRC_human_1',
          author: { login: 'directadmin', __typename: 'User' },
          body: 'Please rename this variable',
          createdAt: '2026-12-16T00:03:00Z',
          updatedAt: '2026-12-16T00:03:00Z',
          url: 'https://github.com/o/r/pull/42#discussion_r2',
        }],
      },
    };
    const writeRealPathFixture = ({ reviews = [staleFormatReview], reviewThreads = [botThread] } = {}) => writeFileSync(fixtureFile, JSON.stringify({
      viewer: 'praisebuild[bot]',
      diff: uiDiff,
      files: [{ path: uiFile, additions: 1, deletions: 1 }],
      reviews,
      reviewThreads,
      dismissCalls: [],
      permissions: {
        teamadmin: { ok: true, body: { permission: 'admin', role_name: 'admin', user: { login: 'teamadmin', type: 'User', permissions: { admin: true } } } },
      },
      meta: {
        number: 42, title: 'fix: adjust toolbar spacing',
        body: '## 改动与效果\n调整按钮间距\n\n## 验证\n单测通过\n\n## 风险与回滚\n低风险，可 revert',
        state: 'OPEN', isDraft: false, mergedAt: null, createdAt: '2026-12-16T00:00:00Z',
        headRefName: 'fix/toolbar', headRefOid: headSha, baseRefName: 'main', baseRefOid: baseSha,
        isCrossRepository: false, author: { login: 'teamadmin' }, labels: [],
        mergeable: 'MERGEABLE', mergeStateStatus: 'BLOCKED', reviewDecision: 'CHANGES_REQUESTED',
        url: 'https://github.com/o/r/pull/42',
      },
    }));

    // 真实路径 A：有外部机器人未解决 thread 时，仍识别失效的同 head format CR 并由前置判门自动撤回
    writeRealPathFixture({ reviews: [staleFormatReview], reviewThreads: [botThread] });
    const realPathCtxRes = spawnSync(process.execPath, [fileURLToPath(new URL('./context.mjs', import.meta.url)), '42', '--lock-token', lockToken],
      { cwd: repoRoot, env: appViewerEnv, encoding: 'utf8', windowsHide: true });
    check('SC8 真实路径: context.mjs 退出码 0', realPathCtxRes.status === 0, realPathCtxRes.stdout + realPathCtxRes.stderr);
    const realPathCtx = JSON.parse(realPathCtxRes.stdout);
    eq('SC8 真实路径: context 标出失效的同 head format 门禁 CR id', realPathCtx.gate.staleFormatGateReviewIds, [901]);
    check('SC8 真实路径: 不再把失效的 format 门禁 CR 判成 review-changes-requested',
      realPathCtx.gate.blockClass === 'threads-unresolved' && realPathCtx.auto.action === 'review',
      JSON.stringify({ blockClass: realPathCtx.gate.blockClass, auto: realPathCtx.auto }));
    const realPathDecision = decideGate(realPathCtx);
    check('SC8 真实路径: 判门进入 review（仅挂 bot-threads）且附带 dismiss-stale-format-review 动作',
      realPathDecision.stage === 'review' &&
      JSON.stringify(realPathDecision.pendingGates) === '["bot-threads"]' &&
      realPathDecision.actions.some((a) => a.script === 'dismiss-stale-format-review'),
      JSON.stringify(realPathDecision));

    const staleDismissRes = spawnSync(process.execPath, [
      fileURLToPath(new URL('./dismiss-stale-reviews.mjs', import.meta.url)),
      '42', '--gate-clean', '--allow-same-head-format', '--lock-token', lockToken, '--expected-head', headSha,
    ], { cwd: repoRoot, env: appViewerEnv, encoding: 'utf8', windowsHide: true });
    check('SC8 真实路径: dismiss-stale-reviews --allow-same-head-format 退出码 0', staleDismissRes.status === 0, staleDismissRes.stdout + staleDismissRes.stderr);
    const staleDismissOut = JSON.parse(staleDismissRes.stdout);
    const afterDismissFixture = JSON.parse(readFileSync(fixtureFile, 'utf8'));
    check('SC8 真实路径: 真实调用 PUT dismissals 撤掉同 head format CR #901',
      staleDismissOut.ok === true && staleDismissOut.dismissedCount === 1 &&
      Array.isArray(staleDismissOut.dismissed) && staleDismissOut.dismissed[0]?.id === 901 &&
      afterDismissFixture.dismissCalls.length === 1 && afterDismissFixture.dismissCalls[0].reviewId === 901 &&
      afterDismissFixture.reviews.find((r) => r.id === 901)?.state === 'DISMISSED',
      staleDismissRes.stdout);

    // 撤回后下一轮幂等：staleFormatGateReviewIds 为空，不再重复触发 dismiss
    afterDismissFixture.meta.reviewDecision = 'APPROVED';
    writeFileSync(fixtureFile, JSON.stringify(afterDismissFixture));
    const afterDismissCtxRes = spawnSync(process.execPath, [fileURLToPath(new URL('./context.mjs', import.meta.url)), '42', '--lock-token', lockToken],
      { cwd: repoRoot, env: appViewerEnv, encoding: 'utf8', windowsHide: true });
    const afterDismissCtx = JSON.parse(afterDismissCtxRes.stdout);
    eq('SC8 真实路径: 撤回后复跑 context 无残留 staleFormatGateReviewIds', afterDismissCtx.gate.staleFormatGateReviewIds, []);
    check('SC8 真实路径: 撤回后判门不再重复附带 dismiss-stale-format-review',
      !decideGate(afterDismissCtx).actions.some((a) => a.script === 'dismiss-stale-format-review'));

    // 真实路径 B：即使 PR 上还有人类未解决 thread，判门拦在 threads-unresolved 时仍会先撤掉失效的 format 门禁 CR
    writeRealPathFixture({ reviews: [staleFormatReview], reviewThreads: [humanThread] });
    const humanThreadCtx = JSON.parse(spawnSync(process.execPath, [fileURLToPath(new URL('./context.mjs', import.meta.url)), '42', '--lock-token', lockToken],
      { cwd: repoRoot, env: appViewerEnv, encoding: 'utf8', windowsHide: true }).stdout);
    const humanThreadDecision = decideGate(humanThreadCtx);
    check('SC8 人类 thread 场景: 保持 threads-unresolved 阻断，同时仍附带 dismiss-stale-format-review',
      humanThreadDecision.outcome === 'threads-unresolved' &&
      humanThreadDecision.actions.some((a) => a.script === 'dismiss-stale-format-review'),
      JSON.stringify(humanThreadDecision));

    // 安全边界 1：同 head 的内容审查 CHANGES_REQUESTED（无 gate-review kind=format 标记）绝不误撤、仍判 changes-requested
    const contentCr = {
      id: 902,
      user: { login: 'praisebuild[bot]', type: 'Bot' },
      state: 'CHANGES_REQUESTED',
      commit_id: headSha,
      submitted_at: '2026-12-16T00:06:00Z',
      body: '## Findings\n\n[P1] 真实逻辑缺陷',
    };
    writeRealPathFixture({ reviews: [contentCr], reviewThreads: [botThread] });
    const contentCrCtx = JSON.parse(spawnSync(process.execPath, [fileURLToPath(new URL('./context.mjs', import.meta.url)), '42', '--lock-token', lockToken],
      { cwd: repoRoot, env: appViewerEnv, encoding: 'utf8', windowsHide: true }).stdout);
    eq('SC8 安全边界: 同 head 内容审查 CR 不进 staleFormatGateReviewIds', contentCrCtx.gate.staleFormatGateReviewIds, []);
    check('SC8 安全边界: 同 head 内容审查 CR 仍判 review-changes-requested 且不挂 dismiss 动作',
      contentCrCtx.gate.blockClass === 'review-changes-requested' &&
      decideGate(contentCrCtx).outcome === 'changes-requested' &&
      !decideGate(contentCrCtx).actions.some((a) => a.script === 'dismiss-stale-format-review'));
    const contentDismissRes = spawnSync(process.execPath, [
      fileURLToPath(new URL('./dismiss-stale-reviews.mjs', import.meta.url)),
      '42', '--gate-clean', '--allow-same-head-format', '--lock-token', lockToken, '--expected-head', headSha,
    ], { cwd: repoRoot, env: appViewerEnv, encoding: 'utf8', windowsHide: true });
    check('SC8 安全边界: dismiss-stale-reviews 不撤同 head 内容审查 CR（0 PUT）',
      contentDismissRes.status === 0 && JSON.parse(contentDismissRes.stdout).dismissed === false &&
      JSON.parse(readFileSync(fixtureFile, 'utf8')).dismissCalls.length === 0,
      contentDismissRes.stdout);

    // 安全边界 2：同 head 的 kind=security 门禁 CR 绝不被 --allow-same-head-format 撤掉
    const securityGateCr = {
      id: 903,
      user: { login: 'praisebuild[bot]', type: 'Bot' },
      state: 'CHANGES_REQUESTED',
      commit_id: headSha,
      submitted_at: '2026-12-16T00:07:00Z',
      body: `<!-- review-pr:gate-review kind=security head=${headSha} -->\n\n命中凭证`,
    };
    writeRealPathFixture({ reviews: [securityGateCr], reviewThreads: [botThread] });
    const secDismissRes = spawnSync(process.execPath, [
      fileURLToPath(new URL('./dismiss-stale-reviews.mjs', import.meta.url)),
      '42', '--gate-clean', '--allow-same-head-format', '--lock-token', lockToken, '--expected-head', headSha,
    ], { cwd: repoRoot, env: appViewerEnv, encoding: 'utf8', windowsHide: true });
    check('SC8 安全边界: --allow-same-head-format 不撤同 head kind=security CR（0 PUT）',
      secDismissRes.status === 0 && JSON.parse(secDismissRes.stdout).dismissed === false &&
      JSON.parse(readFileSync(fixtureFile, 'utf8')).dismissCalls.length === 0,
      secDismissRes.stdout);

    // 安全边界 3：--expected-head 不一致时 fail-closed 拒撤（exit 2，0 PUT）
    writeRealPathFixture({ reviews: [staleFormatReview], reviewThreads: [botThread] });
    const headMismatchRes = spawnSync(process.execPath, [
      fileURLToPath(new URL('./dismiss-stale-reviews.mjs', import.meta.url)),
      '42', '--gate-clean', '--allow-same-head-format', '--lock-token', lockToken, '--expected-head', 'c'.repeat(40),
    ], { cwd: repoRoot, env: appViewerEnv, encoding: 'utf8', windowsHide: true });
    check('SC8 安全边界: --expected-head 不一致时退出码 2 且 0 PUT',
      headMismatchRes.status === 2 && JSON.parse(readFileSync(fixtureFile, 'utf8')).dismissCalls.length === 0,
      headMismatchRes.stdout + headMismatchRes.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (failed > 0) {
  console.error(`\n${failed} 个用例失败`);
  process.exit(1);
}
console.log('maintainer-authority.test.mjs: 全部用例通过');
