// Source: xindong/mivo-canvas-plugin@9cd49f5ad746753c1bcbd97562ce3c749cdd7ed5:scripts/ops/gh-app-router/classify.test.mjs
import { describe, expect, test } from './test-assertions.mjs'
import { WRITE_CATEGORIES } from './app-token.mjs'
import { classify, isGateExempt, isReadOnly, needsStdin, parseFlags, ROUTE_SWITCHES } from './classify.mjs'

const REPO = 'xindong/mivo-canvas-plugin'
const opts = (extra = {}) => ({ repos: [REPO], env: {}, ...extra })
const run = (args, extra) => {
  const { route, reason } = classify(args, opts(extra))
  return `${route}:${reason}`
}

const ISSUE_ASSESS_QUERY =
  'query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){issue(number:$number){lastEditedAt}}}'
const gqlFields = (query, ...rest) => ['api', 'graphql', '-f', `query=${query}`, ...rest]

describe('gh api REST：走 App', () => {
  const cases = [
    [`api repos/${REPO}/pulls/1/files`],
    [`api repos/${REPO}/pulls/1/files --include`],
    [`api repos/${REPO}/pulls/1/commits --paginate`],
    [`api repos/${REPO}/pulls --paginate --slurp`],
    [`api repos/${REPO}/issues --method GET -f state=open`],
    [`api repos/${REPO}/issues -X GET`],
    [`api repos/${REPO}/issues -XGET`],
    [`api repos/${REPO}/issues --method=get`],
    [`api repos/${REPO}/issues --hostname github.com`],
    [`api repos/${REPO}/contents/README.md -H Accept:application/vnd.github.raw`],
    [`api /repos/${REPO}/pulls`],
    [`api repos/XINDONG/Mivo-Canvas-Plugin/pulls`],
    [`api repos/${REPO}/actions/runs?head_sha=abc&per_page=100`],
    [`api repos/${REPO}/issues?state=all&per_page=100&page=2`],
    [`api https://api.github.com/repos/${REPO}/pulls/1/reviews`],
    [`api repos/${REPO}/actions/runs/9/jobs`],
    [`api repos/${REPO}/actions/variables/NAME`],
    [`api repos/${REPO}/commits/abc/check-runs --jq .total_count`],
  ]
  test.each(cases)('%s', (line) => {
    expect(run(line.split(' '))).toBe('app:rest_get')
  })
})

describe('gh api GraphQL：走 App', () => {
  test('issue-assess 真实形态（-f / -F 变量）', () => {
    const args = gqlFields(ISSUE_ASSESS_QUERY, '-f', 'owner=xindong', '-f', 'name=mivo-canvas-plugin', '-F', 'number=3')
    expect(run(args)).toBe('app:graphql_query')
  })
  test('--input - 读 stdin JSON', () => {
    const body = JSON.stringify({ query: ISSUE_ASSESS_QUERY, variables: { owner: 'xindong', name: 'mivo-canvas-plugin', number: 1 } })
    expect(run(['api', 'graphql', '--input', '-'], { stdinText: body })).toBe('app:graphql_query')
  })
  test('字面量仓库参数', () => {
    expect(run(gqlFields(`{repository(owner:"xindong", name:"mivo-canvas-plugin"){id}}`))).toBe('app:graphql_query')
  })
  test('别名与 __typename', () => {
    expect(run(gqlFields(`{ __typename r: repository(owner:"xindong", name:"mivo-canvas-plugin"){id} }`))).toBe('app:graphql_query')
  })
  test('-F query=@file 通过注入的 readFile 读取', () => {
    const readFile = (p) => {
      expect(p).toBe('q.graphql')
      return `{repository(owner:"xindong", name:"mivo-canvas-plugin"){id}}`
    }
    expect(run(['api', 'graphql', '-F', 'query=@q.graphql'], { readFile })).toBe('app:graphql_query')
  })
  test('query=@- 读 stdin', () => {
    const stdinText = `{repository(owner:"xindong", name:"mivo-canvas-plugin"){id}}`
    expect(run(['api', 'graphql', '-F', 'query=@-'], { stdinText })).toBe('app:graphql_query')
  })
  test('注释与字符串里的括号花括号不影响扫描', () => {
    const q = `# comment { ( \n{repository(owner:"xindong", name:"mivo-canvas-plugin"){ issue(number:1){ title(x:"a}b(") } }}`
    expect(run(gqlFields(q))).toBe('app:graphql_query')
  })
  test('操作后跟 fragment 定义', () => {
    const q = `{repository(owner:"xindong", name:"mivo-canvas-plugin"){...F}} fragment F on Repository { id }`
    expect(run(gqlFields(q))).toBe('app:graphql_query')
  })
})

describe('GraphQL 跨仓选择字段：走 PraiseZhu', () => {
  test.each([
    ['owner.repositories', '{repository(owner:"xindong",name:"mivo-canvas-plugin"){owner{repositories(first:100){nodes{nameWithOwner}}}}}'],
    ['forks connection', '{repository(owner:"xindong",name:"mivo-canvas-plugin"){forks(first:100){nodes{nameWithOwner}}}}'],
    ['parent repository', '{repository(owner:"xindong",name:"mivo-canvas-plugin"){parent{nameWithOwner}}}'],
    ['template repository', '{repository(owner:"xindong",name:"mivo-canvas-plugin"){templateRepository{nameWithOwner}}}'],
    ['pull request head and base repositories', '{repository(owner:"xindong",name:"mivo-canvas-plugin"){pullRequest(number:1){headRepository{nameWithOwner} baseRepository{nameWithOwner}}}}'],
    ['owner.repository lookup', '{repository(owner:"xindong",name:"mivo-canvas-plugin"){owner{repository(name:"other"){nameWithOwner}}}}'],
    ['aliased nested repository', '{repository(owner:"xindong",name:"mivo-canvas-plugin"){owner{other: repository(name:"other"){nameWithOwner}}}}'],
    ['nested repository in fragment', '{repository(owner:"xindong",name:"mivo-canvas-plugin"){owner{...OwnerRepo}}} fragment OwnerRepo on RepositoryOwner {other: repository(name:"other"){nameWithOwner}}'],
    ['aliased repositories in fragment', '{repository(owner:"xindong",name:"mivo-canvas-plugin"){owner{...Repos}}} fragment Repos on Organization {otherRepos: repositories(first:100){nodes{nameWithOwner}}}'],
  ])('%s', (_label, query) => {
    expect(run(gqlFields(query))).toBe('user:graphql_sensitive')
  })
})

describe('gh api GraphQL node / nodes：走 App', () => {
  const PR_NODE = 'PR_kwDOabc'
  const NODE_THREADS_QUERY =
    `query{node(id:"${PR_NODE}"){... on PullRequest{reviewThreads(first:100){nodes{id isResolved isOutdated path} pageInfo{hasNextPage endCursor}}}}}`
  const NODE_VAR_QUERY =
    'query($id:ID!,$cursor:String){node(id:$id){... on PullRequestReviewThread{comments(first:100,after:$cursor){nodes{id body author{login}} pageInfo{hasNextPage endCursor}}}}}'

  test('-f query= 字面量 id', () => {
    expect(run(gqlFields(NODE_THREADS_QUERY))).toBe('app:graphql_node')
    expect(classify(gqlFields(NODE_THREADS_QUERY), opts()).cmd).toBe('api graphql')
  })
  // #1144 审查：pullRequests/issues 按词边界匹配，近名字段不得被误判走 PraiseZhu。
  test.each([
    ['closingIssuesReferences', `{node(id:"${PR_NODE}"){... on PullRequest{closingIssuesReferences(first:5){nodes{number}}}}}`],
    ['issueCount 别名', `{node(id:"${PR_NODE}"){... on PullRequest{issueCount: id}}}`],
    ['pullRequestCount 别名', `{node(id:"${PR_NODE}"){... on PullRequest{pullRequestCount: id}}}`],
    ['issuesCount 后缀别名', `{node(id:"${PR_NODE}"){... on PullRequest{issuesCount: id}}}`],
    ['pullRequestsCount 后缀别名', `{node(id:"${PR_NODE}"){... on PullRequest{pullRequestsCount: id}}}`],
  ])('近名字段 %s 仍走 App', (_name, query) => {
    expect(run(gqlFields(query))).toBe('app:graphql_node')
  })
  test('-f query= 加 -F 变量', () => {
    expect(run(gqlFields(NODE_VAR_QUERY, '-F', 'id=PRRT_x'))).toBe('app:graphql_node')
  })
  test('-F query=@file 通过注入的 readFile 读取', () => {
    const readFile = (p) => {
      expect(p).toBe('q.graphql')
      return NODE_THREADS_QUERY
    }
    expect(run(['api', 'graphql', '-F', 'query=@q.graphql'], { readFile })).toBe('app:graphql_node')
  })
  test('--input - 读 stdin JSON', () => {
    const stdinText = JSON.stringify({ query: NODE_VAR_QUERY, variables: { id: 'PRRT_x' } })
    expect(run(['api', 'graphql', '--input', '-'], { stdinText })).toBe('app:graphql_node')
  })
  test('query=@- 读 stdin', () => {
    expect(run(['api', 'graphql', '-F', 'query=@-'], { stdinText: NODE_THREADS_QUERY })).toBe('app:graphql_node')
  })
  test.each([
    ['nodes(ids:)', '{nodes(ids:["PR_a","PR_b"]){id}}'],
    ['最简 node', '{node(id:"x"){id}}'],
    ['别名', '{pr: node(id:"x"){id}}'],
    ['快照 timelineItems 形态', `query{node(id:"${PR_NODE}"){... on PullRequest{timelineItems(first:100,itemTypes:[READY_FOR_REVIEW_EVENT,CONVERT_TO_DRAFT_EVENT]){nodes{__typename ... on ReadyForReviewEvent{id createdAt}}}}}}`],
    ['fragment', '{node(id:"x"){...F}} fragment F on PullRequest { id }'],
    ['混用白名单仓与 __typename', '{__typename repository(owner:"xindong",name:"mivo-canvas-plugin"){id} n: node(id:"x"){id}}'],
  ])('%s', (_label, query) => {
    expect(run(gqlFields(query))).toBe('app:graphql_node')
  })
})

describe('gh api GraphQL node / nodes：走 PraiseZhu', () => {
  test.each([
    ['node 在前混用非白名单仓', '{node(id:"x"){id} repository(owner:"PraiseZhu",name:"Review-PR"){id}}', 'user:repo_not_allowlisted'],
    ['node 在后混用非白名单仓', '{repository(owner:"PraiseZhu",name:"Review-PR"){id} node(id:"x"){id}}', 'user:repo_not_allowlisted'],
    ['混用变量未解析的仓', 'query($o:String!,$n:String!){node(id:"x"){id} repository(owner:$o,name:$n){id}}', 'user:repo_unknown'],
    ['组织下的仓库列表', 'query($id:ID!){node(id:$id){... on Organization{repositories(first:100){nodes{nameWithOwner isPrivate}}}}}', 'user:graphql_sensitive'],
    ['User 类型片段', '{node(id:"U_x"){... on User{login}}}', 'user:graphql_node_identity'],
    ['fragment 定义在组织上', '{node(id:"x"){...F}} fragment F on Organization { login }', 'user:graphql_node_identity'],
    ['不带类型片段直接取 repositories', '{nodes(ids:["O_x"]){... on RepositoryOwner{repositories(first:10){totalCount}}}}', 'user:graphql_sensitive'],
    ['on 与类型名之间夹逗号', '{node(id:"U_x"){... on,User{contributionsCollection{commitContributionsByRepository{repository{nameWithOwner}}}}}}', 'user:graphql_sensitive'],
    ['on 与类型名之间夹注释', '{node(id:"U_x"){... on # type\nUser{login}}}', 'user:graphql_node_identity'],
    ['fragment 定义里夹注释', '{node(id:"x"){...F}} fragment F on # type\nUser { login }', 'user:graphql_node_identity'],
    ['类型名不在仓库对象名单内', '{node(id:"x"){... on Bot{login}}}', 'user:graphql_node_identity'],
    ['PR 下取作者的组织','{node(id:"PR_x"){... on PullRequest{author{... on User{organizations(first:5){nodes{login}}}}}}}', 'user:graphql_node_identity'],
    ['PR 的 assignees 直接取 User.pullRequests(QA #1084)', '{node(id:"PR_x"){... on PullRequest{assignees(first:5){nodes{pullRequests(first:5){nodes{url}}}}}}}', 'user:graphql_node_identity'],
    ['PR 的 assignees 直接取 User.issues(QA #1084)', '{node(id:"PR_x"){... on PullRequest{assignees(first:5){nodes{issues(first:5){totalCount}}}}}}', 'user:graphql_node_identity'],
    ['node 加其它根字段', '{node(id:"x"){id} rateLimit{remaining}}', 'user:graphql_root_field'],
    ['node 里含 viewer 字段', '{node(id:"x"){... on PullRequest{viewerDidAuthor}}}', 'user:graphql_viewer'],
    ['node 加 viewer 根', '{node(id:"x"){id} viewer{login}}', 'user:graphql_viewer'],
    ['mutation 带 node', 'mutation{node(id:"x"){id}}', 'user:graphql_mutation'],
    ['node 里含 reviewRequests', '{node(id:"x"){... on PullRequest{reviewRequests(first:1){totalCount}}}}', 'user:graphql_sensitive'],
    ['node 里含 projectItems', '{node(id:"x"){... on PullRequest{projectItems(first:1){totalCount}}}}', 'user:graphql_sensitive'],
    ['node 查询含 @me', '{node(id:"x"){id} search(query:"author:@me",type:ISSUE,first:1){issueCount}}', 'user:at_me'],
  ])('%s', (_label, query, expected) => {
    expect(run(gqlFields(query))).toBe(expected)
  })
  test('--method GET', () => {
    expect(run(['api', 'graphql', '--method', 'GET', '-f', 'query={node(id:"x"){id}}'])).toBe('user:graphql_method')
  })
})

describe('gh pr/issue/run/variable 只读：走 App', () => {
  const cases = [
    `pr view 12 --repo ${REPO} --json state,headRefOid`,
    `pr view 12 -R ${REPO} --json state`,
    `pr view 12 -R${REPO} --json state`,
    `pr view 12 --repo=${REPO} --json state`,
    `pr view 12 -R github.com/${REPO} --json state`,
    `pr view https://github.com/${REPO}/pull/12 --json state`,
    `pr diff 12 -R ${REPO}`,
    `pr checks 12 -R ${REPO} --json name,state`,
    `issue view 3 -R ${REPO} --json state,comments`,
    `issue list -R ${REPO} --json number --state all --limit 100`,
    `pr list -R ${REPO} --json number --state open`,
    `run view 99 -R ${REPO} --log-failed`,
    `run list -R ${REPO} -w ci.yml --json databaseId`,
    `run download 99 -R ${REPO} -D out`,
    `variable get NAME -R ${REPO}`,
    `variable list -R ${REPO}`,
    // `ls` 是 list 的短别名，和规范写法是同一个请求。
    `pr ls -R ${REPO} --json number`,
    `issue ls -R ${REPO} --json number`,
    `run ls -R ${REPO} --json databaseId`,
    `variable ls -R ${REPO}`,
  ]
  test.each(cases)('%s', (line) => {
    expect(classify(line.split(' '), opts()).route).toBe('app')
  })
  test('只靠 GH_REPO 指定仓', () => {
    expect(run(['pr', 'view', '1', '--json', 'state'], { env: { GH_REPO: REPO } })).toBe('app:pr_read')
  })
  test('reason 对应子命令类别', () => {
    expect(run(['issue', 'view', '3', '-R', REPO, '--json', 'state'])).toBe('app:issue_read')
    expect(run(['run', 'view', '3', '-R', REPO])).toBe('app:run_read')
    expect(run(['variable', 'list', '-R', REPO])).toBe('app:variable_read')
  })
})

describe('写请求：走 PraiseZhu', () => {
  test.each([
    [['api', `repos/${REPO}/issues/1/comments`, '-f', 'body=x'], 'user:fields_without_get'],
    [['api', `repos/${REPO}/issues`, '-F', 'x=1'], 'user:fields_without_get'],
    [['api', `repos/${REPO}/issues`, '--input', '-'], 'user:fields_without_get'],
    [['api', `repos/${REPO}/issues`, '--input', 'f.json'], 'user:fields_without_get'],
    [['api', `repos/${REPO}/issues/1`, '--method', 'PATCH'], 'user:write_method'],
    [['api', `repos/${REPO}/issues/1`, '--method', 'POST'], 'user:write_method'],
    [['api', `repos/${REPO}/issues/1`, '--method', 'PUT'], 'user:write_method'],
    [['api', `repos/${REPO}/issues/1`, '--method', 'DELETE'], 'user:write_method'],
    [['api', `repos/${REPO}/issues/1`, '-XPOST'], 'user:write_method'],
    [['api', `repos/${REPO}/issues/1`, '--method=DELETE'], 'user:write_method'],
    [['api', `repos/${REPO}/issues`, '--method', 'GET', '--input', 'f'], 'user:input_body'],
    [['api', `repos/${REPO}/issues`, '--method', 'GET', '-F', 'body=@f.txt'], 'user:field_from_file'],
    [['pr', 'comment', '1', '-R', REPO, '--body-file', '-'], 'user:write_command'],
    [['pr', 'review', '1'], 'user:write_command'],
    [['pr', 'edit', '1'], 'user:write_command'],
    [['pr', 'ready', '1'], 'user:write_command'],
    [['pr', 'merge', '1'], 'user:write_command'],
    [['issue', 'close', '1'], 'user:write_command'],
    [['issue', 'comment', '1'], 'user:write_command'],
    [['issue', 'edit', '1'], 'user:write_command'],
    [['issue', 'create'], 'user:write_command'],
    [['run', 'cancel', '1'], 'user:write_command'],
    [['run', 'rerun', '1'], 'user:write_command'],
    [['workflow', 'run', 'ci.yml'], 'user:write_command'],
    [['variable', 'set', 'X'], 'user:write_command'],
    [['label', 'create', 'x'], 'user:write_command'],
  ])('%j', (args, expected) => {
    expect(run(args)).toBe(expected)
  })

  test('graphql mutation（-f 与 stdin JSON 两种形态）', () => {
    const mutation = 'mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){clientMutationId}}'
    expect(run(gqlFields(mutation, '-f', 'id=x'))).toBe('user:graphql_mutation')
    const body = JSON.stringify({ query: mutation, variables: { id: 'x' } })
    expect(run(['api', 'graphql', '--input', '-'], { stdinText: body })).toBe('user:graphql_mutation')
  })
})

describe('依赖身份：走 PraiseZhu', () => {
  test.each([
    [['api', 'user'], 'user:identity_endpoint'],
    [['api', 'user', '--jq', '.login'], 'user:identity_endpoint'],
    [['api', 'user/repos'], 'user:identity_endpoint'],
    [['api', `repos/${REPO}`], 'user:identity_endpoint'],
    [['api', `repos/${REPO}/pulls/1`], 'user:merge_state_endpoint'],
    [['api', `repos/${REPO}/pulls/1`, '--include'], 'user:merge_state_endpoint'],
    [['api', `repos/${REPO}/pulls/1`, '--jq', '.mergeable_state'], 'user:merge_state_endpoint'],
    [['api', `https://api.github.com/repos/${REPO}/pulls/1`], 'user:merge_state_endpoint'],
    [['api', `/repos/XINDONG/Mivo-Canvas-Plugin/pulls/42?per_page=1`], 'user:merge_state_endpoint'],
    [['pr', 'view', '1', '-R', REPO, '--json', 'number,mergeStateStatus'], 'user:sensitive_json_field'],
    [['pr', 'list', '-R', REPO, '--json', 'number, MergeStateStatus'], 'user:sensitive_json_field'],
    // --json 可以重复：任何一个值里带敏感字段都要判给 PraiseZhu，不能只看最后一个。
    [['pr', 'view', '1', '-R', REPO, '--json', 'mergeStateStatus', '--json', 'number'], 'user:sensitive_json_field'],
    [['pr', 'view', '1', '-R', REPO, '--json', 'number', '--json', 'mergeStateStatus'], 'user:sensitive_json_field'],
    [['pr', 'list', '-R', REPO, '--json', 'mergeStateStatus', '--json', 'number'], 'user:sensitive_json_field'],
    [['pr', 'view', '1', '-R', REPO, '--json=mergeStateStatus', '--json=number'], 'user:sensitive_json_field'],
    // URL 片段不发给 API，但会绕过单个 PR 对象的判断，按看不懂的路径处理。
    [['api', `repos/${REPO}/pulls/1#frag`], 'user:unsafe_path'],
    [['api', `repos/${REPO}/pulls/1#frag`, '--jq', '.mergeable_state'], 'user:unsafe_path'],
    [['api', `https://api.github.com/repos/${REPO}/pulls/1#frag`], 'user:unsafe_path'],
    [['api', `repos/${REPO}/pulls/1%23frag`], 'user:unsafe_path'],
    [['api', 'rate_limit'], 'user:non_repo_endpoint'],
    [['api', 'search/issues?q=x'], 'user:non_repo_endpoint'],
    [['api', 'notifications'], 'user:non_repo_endpoint'],
    [['pr', 'list', '-R', REPO, '--json', 'number', '--author', '@me'], 'user:at_me'],
    [['api', `repos/${REPO}/issues?assignee=@me`], 'user:at_me'],
  ])('%j', (args, expected) => {
    expect(run(args)).toBe(expected)
  })

  test.each([
    [['pr', 'view', '1', '-R', REPO, '--json', 'number', '--json', 'state'], 'app:pr_read'],
    [['pr', 'list', '-R', REPO, '--json', 'number,state'], 'app:pr_read'],
  ])('重复 --json 但不带敏感字段仍走 App %j', (args, expected) => {
    expect(run(args)).toBe(expected)
  })

  test.each([
    ['{viewer{login}}', 'user:graphql_viewer'],
    ['{repository(owner:"xindong",name:"mivo-canvas-plugin"){viewerPermission}}', 'user:graphql_viewer'],
    ['{repository(owner:"xindong",name:"mivo-canvas-plugin"){pullRequest(number:1){viewerDidAuthor}}}', 'user:graphql_viewer'],
    ['{repository(owner:"xindong",name:"mivo-canvas-plugin"){pullRequest(number:1){viewerCanUpdate}}}', 'user:graphql_viewer'],
    ['{rateLimit{remaining}}', 'user:graphql_root_field'],
    ['{repository(owner:"xindong",name:"mivo-canvas-plugin"){pullRequest(number:1){mergeStateStatus}}}', 'user:graphql_merge_state'],
    ['{node(id:"x"){... on PullRequest{mergeable mergeStateStatus}}}', 'user:graphql_merge_state'],
    ['{nodes(ids:["x"]){... on PullRequest{MERGESTATESTATUS}}}', 'user:graphql_merge_state'],
  ])('graphql %s', (query, expected) => {
    expect(run(gqlFields(query))).toBe(expected)
  })
})

describe('管理与组织接口：走 PraiseZhu', () => {
  test.each([
    'branches/main/protection',
    'branches/main/protection/required_signatures',
    'rulesets',
    'rulesets/1',
    'rule-suites',
    'collaborators',
    'collaborators/x',
    'teams',
    'pulls/1/requested_reviewers',
    'actions/secrets',
  ])('repos/.../%s', (tail) => {
    expect(run(['api', `repos/${REPO}/${tail}`])).toBe('user:admin_endpoint')
  })
  test('branches 暂不放行；orgs 不是 repos', () => {
    expect(run(['api', `repos/${REPO}/branches/main`])).toBe('user:endpoint_not_allowlisted')
    expect(run(['api', `repos/${REPO}/actions/cache`])).toBe('user:endpoint_not_allowlisted')
    expect(run(['api', 'orgs/xindong/teams'])).toBe('user:non_repo_endpoint')
  })
  test.each([
    ['team', '{repository(owner:"xindong",name:"mivo-canvas-plugin"){teams{id}}}'],
    ['reviewRequests', '{repository(owner:"xindong",name:"mivo-canvas-plugin"){pullRequest(number:1){reviewRequests{totalCount}}}}'],
    ['collaborators', '{repository(owner:"xindong",name:"mivo-canvas-plugin"){collaborators{totalCount}}}'],
    ['branchProtectionRules', '{repository(owner:"xindong",name:"mivo-canvas-plugin"){branchProtectionRules{totalCount}}}'],
  ])('graphql %s', (_label, query) => {
    expect(run(gqlFields(query))).toBe('user:graphql_sensitive')
  })
  test('variable --org / --env', () => {
    expect(run(['variable', 'list', '-R', REPO, '--org', 'x'])).toBe('user:org_or_env')
    expect(run(['variable', 'get', 'N', '-R', REPO, '--env', 'y'])).toBe('user:org_or_env')
  })
})

describe('Metadata 读：走 App', () => {
  test.each([
    'collaborators/PraiseZhu/permission',
    'collaborators/a-b-1/permission',
    'collaborators/x/permission?per_page=1',
    'rules/branches/main',
    'rules/branches/main?per_page=100',
    'rules/branches/integration%2Fcanvas-s2',
    'rules/branches/Feature%2fOne',
  ])('repos/.../%s', (tail) => {
    expect(run(['api', `repos/${REPO}/${tail}`])).toBe('app:rest_metadata')
  })
  test('前缀写法不影响结论', () => {
    expect(run(['api', `/repos/${REPO}/collaborators/x/permission`])).toBe('app:rest_metadata')
    expect(run(['api', `https://api.github.com/repos/${REPO}/rules/branches/main`])).toBe('app:rest_metadata')
    expect(run(['api', `repos/${REPO}/rules/branches/main`, '--jq', '.[].type', '--paginate'])).toBe('app:rest_metadata')
  })
  test.each([
    ['collaborators 列表', 'collaborators', 'user:admin_endpoint'],
    ['collaborators/<login>', 'collaborators/x', 'user:admin_endpoint'],
    ['permission 后还有子路径', 'collaborators/x/permission/extra', 'user:admin_endpoint'],
    ['少一段', 'collaborators/permission', 'user:admin_endpoint'],
    ['别的第三段', 'collaborators/x/other', 'user:admin_endpoint'],
    ['login 以连字符开头', 'collaborators/-x/permission', 'user:admin_endpoint'],
    ['login 以连字符结尾', 'collaborators/x-/permission', 'user:admin_endpoint'],
    ['login 含下划线', 'collaborators/a_b/permission', 'user:admin_endpoint'],
    ['login 含方括号（bot）', 'collaborators/dependabot%5Bbot%5D/permission', 'user:admin_endpoint'],
    ['login 超过 39 位', `collaborators/${'a'.repeat(40)}/permission`, 'user:admin_endpoint'],
    ['login 里的 %2F 在中间段', 'collaborators/a%2Fb/permission', 'user:unsafe_path'],
    ['rules 根', 'rules', 'user:admin_endpoint'],
    ['rules/branches 少一段', 'rules/branches', 'user:admin_endpoint'],
    ['rules/branches 多一段', 'rules/branches/main/extra', 'user:admin_endpoint'],
    ['rules 的别的子路径', 'rules/other/main', 'user:admin_endpoint'],
  ])('%s：repos/.../%s', (_label, tail, expected) => {
    expect(run(['api', `repos/${REPO}/${tail}`])).toBe(expected)
  })
  test('非 GET、非白名单仓仍走 PraiseZhu', () => {
    expect(run(['api', `repos/${REPO}/collaborators/x/permission`, '--method', 'PUT'])).toBe('user:write_method')
    expect(run(['api', `repos/${REPO}/rules/branches/main`, '-f', 'a=b'])).toBe('user:fields_without_get')
    expect(run(['api', 'repos/xindong/mivo-canvas/collaborators/x/permission'])).toBe('user:repo_not_allowlisted')
    expect(run(['api', 'repos/xindong/mivo-canvas/rules/branches/main'])).toBe('user:repo_not_allowlisted')
  })
})

describe('%2F（分支名里的 /）只在 commits / rules/branches / branches 的末段放行', () => {
  test.each([
    [`api repos/${REPO}/commits/feature%2Fone`, 'app:rest_get'],
    [`api repos/${REPO}/commits/feature%2fone%2Ftwo`, 'app:rest_get'],
    [`api repos/${REPO}/rules/branches/feature%2Fone`, 'app:rest_metadata'],
    // branches/<ref> 本身仍不放行（分支对象里的 protection 摘要随身份变化），但不再是 unsafe_path。
    [`api repos/${REPO}/branches/feature%2Fone`, 'user:endpoint_not_allowlisted'],
    [`api repos/${REPO}/commits/a%252Fb`, 'app:rest_get'], // 只解码一次：%252F 解出来是字面的 %2F，不是斜杠
  ])('%s', (line, expected) => {
    expect(run(line.split(' '))).toBe(expected)
  })

  test.each([
    ['末段之外的 %2F：commits/<ref>/子路径', `commits/feature%2Fone/check-runs`],
    ['末段之外的 %2F：branches/<ref>/protection', 'branches/feature%2Fone/protection'],
    ['末段之外的 %2F：rules/branches 之前', 'rules%2Fbranches/main'],
    ['其它位置的 %2F：contents', 'contents/a%2Fb'],
    ['其它位置的 %2F：contents 带子路径', 'contents/a%2Fb/c'],
    ['其它位置的 %2F：pulls', 'pulls/1%2F2'],
    ['其它位置的 %2F：git/branches', 'git/branches/a%2Fb'],
    ['同一路径两处 %2F', 'commits%2Fx/a%2Fb'],
    ['空分量：结尾', 'commits/a%2F'],
    ['空分量：开头', 'commits/%2Fa'],
    ['空分量：连续', 'commits/a%2F%2Fb'],
    ['分量是 ..', 'commits/a%2F..%2Fb'],
    ['分量是 . ', 'commits/a%2F.%2Fb'],
    ['开头是 ..', 'commits/..%2Fb'],
    ['%2e%2e 编码的 ..', 'commits/a%2F%2e%2e%2Fb'],
    ['反斜杠', 'commits/a%5Cb'],
    ['%2F 与片段', 'commits/a%2Fb%23c'],
    ['字面片段', 'commits/a%2Fb#c'],
  ])('%s → unsafe_path', (_label, tail) => {
    expect(run(['api', `repos/${REPO}/${tail}`])).toBe('user:unsafe_path')
  })

  test('owner / repo 段里的 %2F 不能借 commits 末段的例外', () => {
    expect(run(['api', 'repos/xindong%2Fmivo-canvas-plugin/commits/x'])).toBe('user:unsafe_path')
    expect(run(['api', 'repos/xindong/mivo-canvas-plugin%2Fcommits/x'])).toBe('user:unsafe_path')
    expect(run(['api', 'user%2Fx'])).toBe('user:unsafe_path')
    expect(run(['api', 'orgs/xindong/commits/a%2Fb'])).toBe('user:unsafe_path')
  })
})

describe('gh label list：走 App', () => {
  test.each([
    ['--json name,color,description,id', ['--json', 'name,color,description,id']],
    ['--json name', ['--json', 'name']],
    ['重复 --json', ['--json', 'name', '--json', 'color,id']],
    ['--json=…', ['--json=name,description']],
    ['字段大小写与空格', ['--json', 'Name, COLOR']],
    ['--limit / --sort / --order', ['--json', 'name', '-L', '100', '--sort', 'name', '--order', 'desc']],
    ['--jq', ['--json', 'name', '-q', '.[].name']],
  ])('%s', (_label, rest) => {
    expect(run(['label', 'list', '-R', REPO, ...rest])).toBe('app:label_read')
    expect(classify(['label', 'list', '-R', REPO, ...rest], opts()).cmd).toBe('label list')
  })

  test.each([
    ['没写 -R（靠 cwd 推断）', ['label', 'list', '--json', 'name'], 'user:repo_unknown'],
    ['非白名单仓', ['label', 'list', '-R', 'xindong/mivo-canvas', '--json', 'name'], 'user:repo_not_allowlisted'],
    ['没有 --json（人读输出）', ['label', 'list', '-R', REPO], 'user:human_output'],
    ['字段超出白名单：url', ['label', 'list', '-R', REPO, '--json', 'name,url'], 'user:json_field_not_allowlisted'],
    ['字段超出白名单：createdAt', ['label', 'list', '-R', REPO, '--json', 'createdAt'], 'user:json_field_not_allowlisted'],
    ['重复 --json 的第二个值超出白名单', ['label', 'list', '-R', REPO, '--json', 'name', '--json', 'isDefault'], 'user:json_field_not_allowlisted'],
    ['重复 --json 的第一个值超出白名单', ['label', 'list', '-R', REPO, '--json', 'updatedAt', '--json', 'name'], 'user:json_field_not_allowlisted'],
    ['空字段', ['label', 'list', '-R', REPO, '--json', 'name,'], 'user:json_field_not_allowlisted'],
    ['空值', ['label', 'list', '-R', REPO, '--json', ''], 'user:json_field_not_allowlisted'],
    ['--web', ['label', 'list', '-R', REPO, '--json', 'name', '--web'], 'user:web'],
    ['--search', ['label', 'list', '-R', REPO, '--json', 'name', '-S', 'bug'], 'user:search'],
    ['看不懂的参数', ['label', 'list', '-R', REPO, '--json', 'name', '--foo'], 'user:unsupported_flag'],
    ['-R 与 URL 位置参数指向不同仓', ['label', 'list', '-R', REPO, 'https://github.com/xindong/mivo-canvas/pull/1', '--json', 'name'], 'user:repo_conflict'],
    ['label create', ['label', 'create', 'x', '-R', REPO], 'user:write_command'],
    ['label edit', ['label', 'edit', 'x', '-R', REPO, '--name', 'y'], 'user:write_command'],
    ['label delete', ['label', 'delete', 'x', '-R', REPO, '--yes'], 'user:write_command'],
    ['label clone', ['label', 'clone', 'xindong/mivo-canvas', '-R', REPO], 'user:write_command'],
    ['label ls 别名不在放行范围', ['label', 'ls', '-R', REPO, '--json', 'name'], 'user:write_command'],
    ['label 裸命令', ['label'], 'user:write_command'],
  ])('%s', (_label, args, expected) => {
    expect(run(args)).toBe(expected)
  })
})

// routes 开关：默认全关，关着时必须和没有开关时逐条一致；只有打开的那一个开关放行对应的那几条。
const ROUTES_OFF = [
  ['不传', undefined],
  ['空对象', {}],
  ['全 false', { adminRead: false, secretsRead: false }],
  ['null', null],
  ['非布尔真值（字符串）', { adminRead: 'true', secretsRead: 'true' }],
  ['非布尔真值（数字）', { adminRead: 1, secretsRead: 1 }],
]
const withRoutes = (routes, extra = {}) => ({ routes, ...extra })
// 所有开关组合：新增开关时自动进入矩阵，身份相关的读必须在每种组合下都判 user。
const routeCombos = () => {
  const combos = []
  for (let mask = 0; mask < (1 << ROUTE_SWITCHES.length); mask += 1) {
    const routes = {}
    ROUTE_SWITCHES.forEach((key, i) => { routes[key] = Boolean(mask & (1 << i)) })
    combos.push([JSON.stringify(routes), routes])
  }
  return combos
}

describe('routes 开关的名字', () => {
  test('读只有 adminRead / secretsRead（身份相关的读不设开关），另有写开关 writes', () => {
    expect(ROUTE_SWITCHES).toEqual(['adminRead', 'secretsRead', 'writes'])
    expect(ROUTE_SWITCHES).not.toContain('mergeState')
  })
})

describe('身份相关的读：任何开关、任何组合都判 PraiseZhu', () => {
  const PR_ONE = `repos/${REPO}/pulls/1`
  const gql = (inner) => `{repository(owner:"xindong",name:"mivo-canvas-plugin"){pullRequest(number:1){${inner}}}}`
  // 「这一类」的输入：mergeStateStatus / mergeable_state / current_user_can_bypass / permissions / viewer / @me，
  // 以及随身份可见性变化的字段。每条都必须永远是 user，不能被任何 routes 组合改回 app。
  // [标题, argv, 期望]
  const IDENTITY_DEPENDENT = [
    ['pr view --json mergeStateStatus', ['pr', 'view', '1', '-R', REPO, '--json', 'number,mergeStateStatus'], 'user:sensitive_json_field'],
    ['pr list --json（大小写与空格）', ['pr', 'list', '-R', REPO, '--json', 'number, MergeStateStatus'], 'user:sensitive_json_field'],
    ['pr ls 别名', ['pr', 'ls', '-R', REPO, '--json', 'mergeStateStatus'], 'user:sensitive_json_field'],
    ['重复 --json：敏感字段在前', ['pr', 'view', '1', '-R', REPO, '--json', 'mergeStateStatus', '--json', 'number'], 'user:sensitive_json_field'],
    ['重复 --json：敏感字段在后', ['pr', 'view', '1', '-R', REPO, '--json', 'number', '--json', 'mergeStateStatus'], 'user:sensitive_json_field'],
    ['--json=… 写法重复', ['pr', 'list', '-R', REPO, '--json=mergeStateStatus', '--json=number'], 'user:sensitive_json_field'],
    ['pr view --json reviewRequests', ['pr', 'view', '1', '-R', REPO, '--json', 'reviewRequests'], 'user:sensitive_json_field'],
    ['pr view --json headRepository', ['pr', 'view', '1', '-R', REPO, '--json', 'headRepository'], 'user:sensitive_json_field'],
    ['issue view --json mergeStateStatus', ['issue', 'view', '1', '-R', REPO, '--json', 'mergeStateStatus'], 'user:sensitive_json_field'],
    ['pr checks --json mergeStateStatus', ['pr', 'checks', '1', '-R', REPO, '--json', 'mergeStateStatus'], 'user:sensitive_json_field'],
    ['GraphQL repository mergeStateStatus', ['api', 'graphql', '-f', `query=${gql('mergeStateStatus')}`], 'user:graphql_merge_state'],
    ['GraphQL node mergeStateStatus', ['api', 'graphql', '-f', 'query={node(id:"x"){... on PullRequest{mergeable mergeStateStatus}}}'], 'user:graphql_merge_state'],
    ['GraphQL nodes（大写）', ['api', 'graphql', '-f', 'query={nodes(ids:["x"]){... on PullRequest{MERGESTATESTATUS}}}'], 'user:graphql_merge_state'],
    ['GraphQL viewer', ['api', 'graphql', '-f', `query={viewer{login} repository(owner:"xindong",name:"mivo-canvas-plugin"){id}}`], 'user:graphql_viewer'],
    ['GraphQL node 账号类型', ['api', 'graphql', '-f', 'query={node(id:"x"){... on User{id}}}'], 'user:graphql_node_identity'],
    ['REST 单个 PR', ['api', PR_ONE], 'user:merge_state_endpoint'],
    ['REST 单个 PR --include', ['api', PR_ONE, '--include'], 'user:merge_state_endpoint'],
    ['REST 单个 PR --jq', ['api', PR_ONE, '--jq', '.mergeable_state'], 'user:merge_state_endpoint'],
    ['REST 单个 PR 带 URL 前缀', ['api', `https://api.github.com/${PR_ONE}`], 'user:merge_state_endpoint'],
    ['REST 单个 PR 大写仓名 + 查询串', ['api', '/repos/XINDONG/Mivo-Canvas-Plugin/pulls/42?per_page=1'], 'user:merge_state_endpoint'],
    // GitHub 对 `:number` 取前导整数：`pulls/1.`、`pulls/1.5`、`pulls/1e0`、`pulls/1abc` 都返回 PR 1 的完整对象，
    // 所以 5 段的 `pulls/<任意写法>` 不能按数字形态放行。
    ['REST 单个 PR 段号带后缀（1.）', ['api', `repos/${REPO}/pulls/1.`], 'user:merge_state_endpoint'],
    ['REST 单个 PR 段号带后缀（1.5）', ['api', `repos/${REPO}/pulls/1.5`], 'user:merge_state_endpoint'],
    ['REST 单个 PR 段号科学计数（1e0）', ['api', `repos/${REPO}/pulls/1e0`], 'user:merge_state_endpoint'],
    ['REST 单个 PR 段号尾随字母（1abc）', ['api', `repos/${REPO}/pulls/1abc`], 'user:merge_state_endpoint'],
    ['REST 单个 PR 段号带前导零', ['api', `repos/${REPO}/pulls/007`], 'user:merge_state_endpoint'],
    ['REST 单个 PR 段号带正号', ['api', `repos/${REPO}/pulls/+1`], 'user:merge_state_endpoint'],
    ['REST 子资源（files）仍走 App', ['api', `${PR_ONE}/files`], 'app:rest_get'],
    ['REST rulesets/<id>（current_user_can_bypass）', ['api', `repos/${REPO}/rulesets/123`], 'user:admin_endpoint'],
    ['REST rulesets/<id>/history', ['api', `repos/${REPO}/rulesets/123/history`], 'user:admin_endpoint'],
    ['REST 裸仓对象（permissions）', ['api', `repos/${REPO}`], 'user:identity_endpoint'],
    ['REST user', ['api', 'user'], 'user:identity_endpoint'],
    ['@me', ['pr', 'view', '1', '-R', REPO, '--json', 'state', '--author', '@me'], 'user:at_me'],
  ]

  test.each(routeCombos())('routes=%s 时逐条一致', (_label, routes) => {
    for (const [label, args, expected] of IDENTITY_DEPENDENT) {
      expect([label, run(args, withRoutes(routes))]).toEqual([label, expected])
    }
  })

  test.each(ROUTES_OFF)('routes=%s（关闭/非法值）时同样一致', (_label, routes) => {
    for (const [label, args, expected] of IDENTITY_DEPENDENT) {
      expect([label, run(args, withRoutes(routes))]).toEqual([label, expected])
    }
  })

  test('残留的 routes.mergeState 键在分类层也放不开身份相关的读', () => {
    // 真正的护栏在配置层（loadConfig 把未知键判 config_invalid）；这里证明分类层不认这个键。
    for (const [label, args, expected] of IDENTITY_DEPENDENT) {
      expect([label, run(args, withRoutes({ mergeState: true }))]).toEqual([label, expected])
    }
  })

  test('身份无关的 App 读不受影响', () => {
    for (const [, routes] of routeCombos()) {
      expect(run(['pr', 'view', '1', '-R', REPO, '--json', 'number,state'], withRoutes(routes))).toBe('app:pr_read')
      expect(run(['api', `${PR_ONE}/files`], withRoutes(routes))).toBe('app:rest_get')
      expect(run(['api', `${PR_ONE}/requested_reviewers`], withRoutes(routes))).toBe('user:admin_endpoint')
    }
  })

  test('目标仓、片段、写请求、-R 的判断不变', () => {
    const on = withRoutes({ adminRead: true, secretsRead: true })
    expect(run(['pr', 'view', '1', '--json', 'mergeStateStatus'], on)).toBe('user:sensitive_json_field')
    expect(run(['pr', 'view', '1', '--json', 'state'], on)).toBe('user:repo_unknown')
    expect(run(['pr', 'view', '1', '-R', 'xindong/mivo-canvas', '--json', 'state'], on)).toBe('user:repo_not_allowlisted')
    expect(run(['pr', 'view', '1', '-R', 'xindong/mivo-canvas', '--json', 'mergeStateStatus'], on)).toBe('user:sensitive_json_field')
    expect(run(['pr', 'view', '1', '-R', REPO, '--json', 'state', '--web'], on)).toBe('user:web')
    expect(run(['api', 'repos/xindong/mivo-canvas/pulls/1'], on)).toBe('user:repo_not_allowlisted')
    expect(run(['api', `${PR_ONE}#frag`], on)).toBe('user:unsafe_path')
    expect(run(['api', `${PR_ONE}%23frag`], on)).toBe('user:unsafe_path')
    expect(run(['api', PR_ONE, '--method', 'PATCH'], on)).toBe('user:write_method')
    expect(run(['api', PR_ONE, '-f', 'state=closed'], on)).toBe('user:fields_without_get')
  })
})

describe('routes.adminRead：Administration 读', () => {
  const on = withRoutes({ adminRead: true })
  const allowed = [
    'branches/main/protection',
    'branches/Release-1.0/protection',
    'branches/main/protection/required_signatures',
    'branches/main/protection?per_page=1',
    'rulesets/rule-suites',
    'rulesets/rule-suites?per_page=100&ref=refs%2Fheads%2Fmain',
    'actions/runners',
    'actions/runners?per_page=100',
  ]
  // 开关关着时各端点现有的分类，必须原样保留。
  const offReason = (tail) => (tail.startsWith('actions/runners') ? 'user:endpoint_not_allowlisted' : 'user:admin_endpoint')

  test.each(allowed)('打开：GET repos/.../%s', (tail) => {
    expect(run(['api', `repos/${REPO}/${tail}`], on)).toBe('app:rest_admin_read')
    expect(run(['api', `repos/${REPO}/${tail}`, '--method', 'GET', '--paginate', '--jq', '.'], on)).toBe('app:rest_admin_read')
  })

  test.each(allowed)('关着：GET repos/.../%s 与现在一致', (tail) => {
    const args = ['api', `repos/${REPO}/${tail}`]
    const expected = offReason(tail)
    expect(run(args)).toBe(expected)
    for (const [, routes] of ROUTES_OFF) expect(run(args, withRoutes(routes))).toBe(expected)
    expect(run(args, withRoutes({ secretsRead: true }))).toBe(expected)
  })

  test.each([
    ['branches/<ref> 本身', 'branches/main', 'user:endpoint_not_allowlisted'],
    ['protection 的别的子资源', 'branches/main/protection/enforce_admins', 'user:admin_endpoint'],
    ['protection 的子资源', 'branches/main/protection/required_pull_request_reviews', 'user:admin_endpoint'],
    ['required_signatures 之后还有路径', 'branches/main/protection/required_signatures/x', 'user:admin_endpoint'],
    ['别的父路径下的 protection', 'git/branches/main/protection', 'user:admin_endpoint'],
    ['rulesets 列表', 'rulesets', 'user:admin_endpoint'],
    ['rulesets/<id>（current_user_can_bypass 按调用者算，永远走 PraiseZhu）', 'rulesets/123', 'user:admin_endpoint'],
    ['rulesets/<非数字>', 'rulesets/abc', 'user:admin_endpoint'],
    ['rulesets/<id> 的子路径', 'rulesets/1/history', 'user:admin_endpoint'],
    ['rule-suites 的单项', 'rulesets/rule-suites/1', 'user:admin_endpoint'],
    ['裸 rule-suites', 'rule-suites', 'user:admin_endpoint'],
    ['runners 的单项', 'actions/runners/1', 'user:endpoint_not_allowlisted'],
    ['runners 下载', 'actions/runners/downloads', 'user:endpoint_not_allowlisted'],
    ['secrets 不被 adminRead 带出：列表', 'actions/secrets', 'user:admin_endpoint'],
    ['secrets 不被 adminRead 带出：单项', 'actions/secrets/NAME', 'user:admin_endpoint'],
    ['collaborators 列表', 'collaborators', 'user:admin_endpoint'],
    ['teams', 'teams', 'user:admin_endpoint'],
    ['hooks', 'hooks', 'user:admin_endpoint'],
    ['keys', 'keys', 'user:admin_endpoint'],
    ['分支名里的 %2F 在 protection 之前（非末段）', 'branches/feature%2Fone/protection', 'user:unsafe_path'],
    ['rulesets 里的 %2F', 'rulesets/a%2Fb', 'user:unsafe_path'],
  ])('打开时仍走 PraiseZhu：%s', (_label, tail, expected) => {
    expect(run(['api', `repos/${REPO}/${tail}`], on)).toBe(expected)
  })

  test('任何非 GET 仍走 PraiseZhu', () => {
    for (const tail of allowed) {
      const path = `repos/${REPO}/${tail}`
      expect(run(['api', path, '--method', 'PUT'], on)).toBe('user:write_method')
      expect(run(['api', path, '-X', 'DELETE'], on)).toBe('user:write_method')
      expect(run(['api', path, '--method', 'PATCH', '-f', 'a=b'], on)).toBe('user:write_method')
      expect(run(['api', path, '-f', 'a=b'], on)).toBe('user:fields_without_get')
      expect(run(['api', path, '--input', 'f.json'], on)).toBe('user:fields_without_get')
      expect(run(['api', path, '--method', 'GET', '--input', 'f.json'], on)).toBe('user:input_body')
    }
  })

  test('目标仓、host、片段的判断不变', () => {
    expect(run(['api', 'repos/xindong/mivo-canvas/branches/main/protection'], on)).toBe('user:repo_not_allowlisted')
    expect(run(['api', `repos/${REPO}/branches/main/protection`, '--hostname', 'ghe.example.com'], on)).toBe('user:not_github_host')
    expect(run(['api', `repos/${REPO}/branches/main/protection#x`], on)).toBe('user:unsafe_path')
    expect(run(['api', `repos/${REPO}/branches/main/protection`, '-H', 'X-HTTP-Method-Override: DELETE'], on)).toBe('user:custom_header')
    expect(run(['api', `repos/${REPO}/rulesets/1`], withRoutes({ adminRead: true }, { stdoutIsTTY: true }))).toBe('user:interactive')
  })

  test('GraphQL 的 protection / ruleset 仍走 PraiseZhu', () => {
    expect(run(gqlFields('{repository(owner:"xindong",name:"mivo-canvas-plugin"){branchProtectionRules{totalCount}}}'), on)).toBe('user:graphql_sensitive')
    expect(run(gqlFields('{repository(owner:"xindong",name:"mivo-canvas-plugin"){rulesets{totalCount}}}'), on)).toBe('user:graphql_sensitive')
  })
})

describe('routes.secretsRead：Secrets 读', () => {
  const on = withRoutes({ secretsRead: true })
  const path = `repos/${REPO}/actions/secrets/MY_SECRET`

  test('打开：GET actions/secrets/<name> 走 App', () => {
    expect(run(['api', path], on)).toBe('app:rest_secrets_read')
    expect(run(['api', path, '-X', 'GET', '--jq', '.name'], on)).toBe('app:rest_secrets_read')
    expect(run(['api', `/${path}?x=1`], on)).toBe('app:rest_secrets_read')
  })

  test.each(ROUTES_OFF)('关着（%s）：与现在一致', (_label, routes) => {
    expect(run(['api', path], withRoutes(routes))).toBe('user:admin_endpoint')
    expect(run(['api', path], withRoutes({ adminRead: true }))).toBe('user:admin_endpoint')
  })

  test.each([
    ['列表', 'actions/secrets', 'user:admin_endpoint'],
    ['单项的子路径', 'actions/secrets/NAME/extra', 'user:admin_endpoint'],
    ['environments 的 secrets', 'environments/prod/secrets/NAME', 'user:admin_endpoint'],
    ['dependabot secrets', 'dependabot/secrets/NAME', 'user:admin_endpoint'],
    ['名字里的 %2F', 'actions/secrets/a%2Fb', 'user:unsafe_path'],
    ['名字里的 ..', 'actions/secrets/%2e%2e', 'user:unsafe_path'],
    ['variables 本来就走 App', 'actions/variables/NAME', 'app:rest_get'],
    ['不带出 adminRead 的端点', 'branches/main/protection', 'user:admin_endpoint'],
    ['不带出 runners', 'actions/runners', 'user:endpoint_not_allowlisted'],
  ])('打开时：%s', (_label, tail, expected) => {
    expect(run(['api', `repos/${REPO}/${tail}`], on)).toBe(expected)
  })

  test('非 GET、非白名单仓仍走 PraiseZhu', () => {
    expect(run(['api', path, '--method', 'PUT', '-f', 'encrypted_value=x'], on)).toBe('user:write_method')
    expect(run(['api', path, '--method', 'DELETE'], on)).toBe('user:write_method')
    expect(run(['api', path, '-f', 'encrypted_value=x'], on)).toBe('user:fields_without_get')
    expect(run(['api', 'repos/xindong/mivo-canvas/actions/secrets/NAME'], on)).toBe('user:repo_not_allowlisted')
  })
})

describe('routes：两个开关互不带出', () => {
  test('同时打开时各放各的，其余不变', () => {
    const all = withRoutes({ adminRead: true, secretsRead: true })
    expect(run(['api', `repos/${REPO}/pulls/1`], all)).toBe('user:merge_state_endpoint')
    expect(run(['api', `repos/${REPO}/pulls/1/files`], all)).toBe('app:rest_get')
    expect(run(['api', `repos/${REPO}/branches/main/protection`], all)).toBe('app:rest_admin_read')
    expect(run(['api', `repos/${REPO}/actions/secrets/N`], all)).toBe('app:rest_secrets_read')
    expect(run(['api', `repos/${REPO}/collaborators`], all)).toBe('user:admin_endpoint')
    expect(run(['api', `repos/${REPO}/teams`], all)).toBe('user:admin_endpoint')
    expect(run(['api', `repos/${REPO}/rulesets`], all)).toBe('user:admin_endpoint')
    expect(run(['api', `repos/${REPO}/rulesets/1`], all)).toBe('user:admin_endpoint') // current_user_can_bypass 按调用者算，任何开关都不放行
    expect(run(['api', `repos/${REPO}/actions/secrets`], all)).toBe('user:admin_endpoint')
    expect(run(['api', 'user'], all)).toBe('user:identity_endpoint')
    expect(run(['api', `repos/${REPO}`], all)).toBe('user:identity_endpoint')
  })
})

describe('非白名单仓：走 PraiseZhu', () => {
  test('REST / graphql / 命令 / URL', () => {
    expect(run(['api', 'repos/PraiseZhu/Review-PR/pulls'])).toBe('user:repo_not_allowlisted')
    expect(run(['api', 'repos/xindong/mivo-canvas/pulls'])).toBe('user:repo_not_allowlisted')
    expect(run(gqlFields('{repository(owner:"PraiseZhu",name:"Review-PR"){id}}'))).toBe('user:repo_not_allowlisted')
    expect(run(['pr', 'view', '1', '-R', 'xindong/mivo-canvas', '--json', 'state'])).toBe('user:repo_not_allowlisted')
    expect(run(['pr', 'view', 'https://github.com/xindong/mivo-canvas/pull/1', '--json', 'state'])).toBe('user:repo_not_allowlisted')
  })
  test('白名单可含多个仓', () => {
    const r = classify(['api', 'repos/xindong/mivo-canvas/pulls'], { repos: [REPO, 'xindong/mivo-canvas'] })
    expect(r.route).toBe('app')
  })
})

describe('路径与目标不确定：走 PraiseZhu', () => {
  test.each([
    [`api repos/${REPO}/pulls/../../../PraiseZhu/Review-PR/pulls`, 'user:unsafe_path'],
    [`api repos/${REPO}/%2e%2e/%2e%2e/PraiseZhu/Review-PR/pulls`, 'user:unsafe_path'],
    [`api repos/${REPO}/contents/a%2Fb`, 'user:unsafe_path'],
    [`api repos/${REPO}//pulls`, 'user:unsafe_path'],
    [`api repos/${REPO}/pulls/`, 'user:unsafe_path'],
    ['api repos/{owner}/{repo}/pulls', 'user:placeholder'],
    ['api https://evil.example/x', 'user:foreign_url'],
    ['api repositories/123/issues', 'user:non_repo_endpoint'],
    ['api repos/xindong', 'user:unsafe_path'],
  ])('%s', (line, expected) => {
    expect(run(line.split(' '))).toBe(expected)
  })
  test('没写 -R（靠 cwd 推断）/ 冲突', () => {
    expect(run(['pr', 'view', '1', '--json', 'state'])).toBe('user:repo_unknown')
    expect(run(['pr', 'view', 'https://github.com/xindong/mivo-canvas/pull/1', '-R', REPO, '--json', 'state'])).toBe('user:repo_conflict')
  })
  test('graphql 根字段与变量', () => {
    expect(run(gqlFields('{search(query:"x",type:ISSUE,first:1){issueCount}}'))).toBe('user:graphql_root_field')
    expect(run(gqlFields('{organization(login:"xindong"){id}}'))).toBe('user:graphql_root_field')
    expect(run(gqlFields('{__typename}'))).toBe('user:graphql_root_field')
    expect(run(gqlFields('query($o:String!,$n:String!){repository(owner:$o,name:$n){id}}'))).toBe('user:repo_unknown')
    expect(run(gqlFields('query($o:String!,$n:String!){repository(owner:$o,name:$n){id}}', '-F', 'o=123', '-f', 'n=x'))).toBe('user:repo_unknown')
  })
  test('graphql 解析失败', () => {
    const repo = '{repository(owner:"xindong",name:"mivo-canvas-plugin"){id}}'
    expect(run(gqlFields(`${repo} ${repo}`))).toBe('user:graphql_unparsed')
    expect(run(gqlFields('{...F} fragment F on Query { repository(owner:"xindong",name:"mivo-canvas-plugin"){id} }'))).toBe('user:graphql_unparsed')
    expect(run(gqlFields('{repository(owner:"xindong,name:"mivo-canvas-plugin"){id}}'))).toBe('user:graphql_unparsed')
    expect(run(['api', 'graphql', '--input', '-'], { stdinText: 'not json' })).toBe('user:graphql_unparsed')
    expect(run(['api', 'graphql', '--input', '-'])).toBe('user:graphql_unparsed')
    expect(run(gqlFields('{repository(owner:"xindong",name:"mivo-canvas-plugin"){id}'))).toBe('user:graphql_unparsed')
  })
  test('graphql 形态与读文件失败', () => {
    expect(run(['api', 'graphql', '--method', 'GET', '-f', 'query={x}'])).toBe('user:graphql_method')
    expect(run(['api', 'graphql'])).toBe('user:graphql_shape')
    expect(run(['api', 'graphql', '--input', 'x.json', '-f', 'a=b'])).toBe('user:graphql_shape')
    const readFile = () => { throw new Error('ENOENT') }
    expect(run(['api', 'graphql', '-F', 'query=@missing.graphql'], { readFile })).toBe('user:graphql_unreadable')
  })
})

describe('其它兜底', () => {
  test.each([
    [['api', `repos/${REPO}/pulls`, '--hostname', 'ghe.example.com'], 'user:not_github_host'],
    [['pr', 'view', '1', '-R', 'ghe.example.com/o/r', '--json', 'state'], 'user:not_github_host'],
    [['pr', 'view', 'https://ghe.example.com/o/r/pull/1', '--json', 'state'], 'user:not_github_host'],
    [['api', `repos/${REPO}/pulls`, '--verbose'], 'user:debug_output'],
    [['api', `repos/${REPO}/pulls`, '-H', 'Authorization: token x'], 'user:custom_header'],
    [['api', `repos/${REPO}/pulls`, '-H', 'X-HTTP-Method-Override: DELETE'], 'user:custom_header'],
    [['api', `repos/${REPO}/pulls`, '--foo'], 'user:unsupported_flag'],
    [['api', `repos/${REPO}/pulls`, '-iq', '.x'], 'user:unsupported_flag'],
    [['pr', 'view', '1', '-R', REPO], 'user:human_output'],
    [['pr', 'view', '1', '-R', REPO, '--json', 'reviewRequests'], 'user:sensitive_json_field'],
    [['issue', 'view', '1', '-R', REPO, '--json', 'state,projectItems'], 'user:sensitive_json_field'],
    [['pr', 'view', '1', '-R', REPO, '--json', 'number,headRepository'], 'user:sensitive_json_field'],
    [['pr', 'list', '-R', REPO, '--json', 'number, headRepositoryOwner'], 'user:sensitive_json_field'],
    [['pr', 'view', '1', '-R', REPO, '--json', 'state', '-w'], 'user:web'],
    [['run', 'view', '1', '-R', REPO, '--web'], 'user:web'],
    [['pr', 'checks', '1', '-R', REPO, '--watch'], 'user:streaming'],
    [['run', 'watch', '1'], 'user:streaming'],
    [['pr', 'list', '-R', REPO, '--json', 'number', '-S', 'x'], 'user:search'],
    [['pr', 'ls', '-R', REPO, '--json', 'number', '-S', 'x'], 'user:search'], // ls 别名按 pr list 判
    [['issue', 'ls', '-R', REPO], 'user:human_output'],
    [['pr', 'delete', '1', '-R', REPO], 'user:unknown_command'], // 写命令的别名照旧不走 App
    [['auth', 'status'], 'user:auth'],
    [['auth', 'token'], 'user:auth'],
    [['repo', 'view'], 'user:unknown_command'],
    [['workflow', 'view'], 'user:unknown_command'],
    [['release', 'list'], 'user:unknown_command'],
    [[], 'user:no_command'],
    [['--version'], 'user:help'],
    [['pr', 'list', '--help'], 'user:help'],
    // 审查 #1755 P2（重复类 readonly-retry-eligibility）：`--help` 是 gh 的全局布尔，吃 `=true|false`，按 pflag
    // 最后一次赋值生效。`=false` 是真请求（`gh api user --help=0` 实测发出请求），不能当 help 或看不懂的选项。
    [['api', 'user', '--help=false'], 'user:identity_endpoint'],
    [['api', 'user', '--help=0'], 'user:identity_endpoint'],
    [['pr', 'view', '1', '-R', REPO, '--json', 'state', '--help', '--help=false'], 'app:pr_read'],
    [['api', 'user', '--help=false', '--help'], 'user:help'], // 最后一次是开：help
    [['api', 'user', '--help=true'], 'user:help'],
    [['api', 'user', '-h=false'], 'user:help'], // 未注册的 -h…：pflag 直接按 help 处理（gh 2.92 实测打 help）
    [['api', 'user', '--help=yes'], 'user:unsupported_flag'], // 非法布尔值：gh 自己报 invalid argument
    [['api'], 'user:api_shape'],
    [['api', 'a', 'b'], 'user:api_shape'],
  ])('%j', (args, expected) => {
    expect(run(args)).toBe(expected)
  })
  test('环境变量：GH_HOST / GH_DEBUG', () => {
    expect(run(['api', `repos/${REPO}/pulls`], { env: { GH_HOST: 'ghe.example.com' } })).toBe('user:not_github_host')
    expect(run(['api', `repos/${REPO}/pulls`], { env: { GH_HOST: 'GitHub.com' } })).toBe('app:rest_get')
    expect(run(['api', `repos/${REPO}/pulls`], { env: { GH_DEBUG: 'api' } })).toBe('user:debug_output')
  })
  test('终端里直接敲的命令保持原样', () => {
    expect(run(['api', `repos/${REPO}/pulls`], { stdoutIsTTY: true })).toBe('user:interactive')
  })
  test('cmd 字段不含参数值', () => {
    expect(classify(['api', `repos/${REPO}/pulls`], opts()).cmd).toBe('api')
    expect(classify(gqlFields(ISSUE_ASSESS_QUERY), opts()).cmd).toBe('api graphql')
    expect(classify(['pr', 'view', '1', '-R', REPO, '--json', 'state'], opts()).cmd).toBe('pr view')
    expect(classify(['repo', 'view', 'secret-name'], opts()).cmd).toBe('other')
  })
})

describe('needsStdin', () => {
  test.each([
    [['api', 'graphql', '--input', '-'], true],
    [['api', 'graphql', '-F', 'query=@-'], true],
    [['api', 'graphql', '-f', 'query={x}'], false],
    [['api', `repos/${REPO}/issues`, '--input', '-'], false],
    [['pr', 'comment', '1', '--body-file', '-'], false],
    [['api', 'graphql', '--bogus', '--input', '-'], false],
    // help 不发请求，别为它去读 stdin（`api graphql --input - --help` 在终端里会卡住包装器）。
    [['api', 'graphql', '--input', '-', '--help'], false],
    [['api', 'graphql', '--input', '-', '-h'], false],
    [['api', 'graphql', '--input', '-', '--help=false'], true], // `=false` 是真请求，stdin 照旧转发
  ])('%j', (args, expected) => {
    expect(needsStdin(args)).toBe(expected)
  })
})

describe('parseFlags', () => {
  const spec = {
    long: new Map([['repo', 'value'], ['web', 'bool']]),
    short: new Map([['R', 'repo'], ['w', 'web']]),
  }
  test('支持 = / 空格 / 紧贴 / -- 之后的位置参数', () => {
    const p = parseFlags(['--repo=a/b', '-R', 'c/d', '-Re/f', '-R=g/h', '-w', '--', '-x', 'y'], spec)
    expect(p.values.get('repo')).toEqual(['a/b', 'c/d', 'e/f', 'g/h'])
    expect(p.bools.has('web')).toBe(true)
    expect(p.positionals).toEqual(['-x', 'y'])
    expect(p.unknown).toBe(false)
  })
  test('布尔选项的 =true / =false 按 pflag 语义解析（=false 等价于没写）', () => {
    for (const yes of ['--web=true', '--web=TRUE', '--web=1', '--web=t', '-w=true', '-w=1', '-w=t']) {
      const p = parseFlags([yes], spec)
      expect({ arg: yes, bools: [...p.bools], unknown: p.unknown }).toEqual({ arg: yes, bools: ['web'], unknown: false })
    }
    for (const no of ['--web=false', '--web=FALSE', '--web=0', '--web=f', '-w=false', '-w=0', '-w=f']) {
      const p = parseFlags([no], spec)
      expect({ arg: no, bools: [...p.bools], unknown: p.unknown }).toEqual({ arg: no, bools: [], unknown: false })
    }
  })
  // 审查 #1755 P2：pflag 对同一个布尔选项是最后一次赋值生效。`=false` 必须把前面裸 `--web` / `-w` 加进去的记录清掉，
  // 否则重复选项先开后关仍被当成已设置（绕过并发槽、丢掉只读重试资格）。
  test('重复布尔选项按最后一次赋值生效（先开后关 = 关，先关后开 = 开）', () => {
    for (const args of [['--web', '--web=false'], ['-w', '-w=false'], ['--web', '-w=0'], ['-w', '--web=f']]) {
      const p = parseFlags(args, spec)
      expect({ args, bools: [...p.bools], unknown: p.unknown }).toEqual({ args, bools: [], unknown: false })
    }
    for (const args of [['--web=false', '--web'], ['-w=false', '-w'], ['--web=false', '-w=t']]) {
      const p = parseFlags(args, spec)
      expect({ args, bools: [...p.bools], unknown: p.unknown }).toEqual({ args, bools: ['web'], unknown: false })
    }
    // 中间夹着一个读不懂的值：整个 argv 仍算 unknown，不会因为后面的 false 就变成看得懂。
    expect(parseFlags(['--web', '--web=yes', '--web=false'], spec).unknown).toBe(true)
  })
  test('缺值、非法的布尔值、合并短参数都算 unknown', () => {
    expect(parseFlags(['--repo'], spec).unknown).toBe(true)
    expect(parseFlags(['--web=yes'], spec).unknown).toBe(true) // strconv.ParseBool 不认 yes
    expect(parseFlags(['--web='], spec).unknown).toBe(true)
    expect(parseFlags(['-w='], spec).unknown).toBe(true)
    expect(parseFlags(['-w=truex'], spec).unknown).toBe(true)
    expect(parseFlags(['-wR', 'x'], spec).unknown).toBe(true)
  })
  // 审查 #1755 P2（重复类 readonly-retry-eligibility）：gh 没给任何子命令注册 `-h` 的简写（除了把 `-h` 当值的命令），
  // pflag 对未注册的 `-h…` 直接按 help 处理。`shortHelp` 打开时记 `implicitHelp`，不算「看不懂的参数」。
  test('未注册的 -h… 记 implicitHelp（含 =false），而不是 unknown', () => {
    for (const arg of ['-h', '-h=false', '-h=1', '-hfoo']) {
      const p = parseFlags([arg, '--repo', 'a/b'], spec, { shortHelp: true })
      expect({ arg, implicitHelp: p.implicitHelp, unknown: p.unknown, repo: p.values.get('repo') }).toEqual({ arg, implicitHelp: true, unknown: false, repo: ['a/b'] })
    }
    // 没打开 shortHelp（把 `-h` 当值的命令）：仍算看不懂，不默认是 help。
    expect(parseFlags(['-h=false'], spec).unknown).toBe(true)
    expect(parseFlags(['-h=false'], spec).implicitHelp).toBe(false)
    // 别的未知短参数不受影响。
    expect(parseFlags(['-z'], spec, { shortHelp: true }).unknown).toBe(true)
  })
})

describe('isReadOnly：限流重试资格（独立于身份分流）', () => {
  const readOnly = (cmd, extra) => isReadOnly(cmd.split(' '), extra)
  const gqlBody = (query) => JSON.stringify({ query })

  test.each([
    ['api user'],
    [`api repos/${REPO}/pulls/1`], // 单个 PR 对象走 PraiseZhu，但仍是只读
    [`api repos/${REPO}/issues -X GET`],
    [`api repos/${REPO}/issues --method GET -f state=open`],
    ['api repos/other/repo/pulls'], // 非白名单仓
    ['api rate_limit'],
    [`pr view 1 -R ${REPO} --json mergeStateStatus`],
    [`pr view 1 -R ${REPO}`],
    [`pr list -R ${REPO} --json number`],
    [`pr list -R ${REPO} --search x`], // --search 只是分流限制（判给 PraiseZhu），请求本身仍是纯读
    [`issue list -R ${REPO} --search x`],
    [`variable list -R ${REPO} --env production`],
    [`variable get FOO -R ${REPO} --org xindong`],
    [`issue view 1 -R ${REPO} --json title`],
    [`run view 1 -R ${REPO}`],
    [`run list -R ${REPO} -w ci.yml`], // run list 的 -w 是 --workflow
    [`variable list -R ${REPO}`],
    [`pr ls -R ${REPO} --json number`], // ls 是 list 的短别名
    [`issue ls -R ${REPO}`],
    [`run ls -R ${REPO} -w ci.yml`], // 别名也用 run list 的 spec：-w 是 --workflow，不是 help
    [`variable ls -R ${REPO} --env production`],
    [`pr ls -R ${REPO} --search x`], // 别名不该因为写法不同就丢掉重试资格
    [`label list -R ${REPO} --json name,color`],
    [`label list -R ${REPO} --json name,url`], // 字段超出放行范围只是分流限制（判给 PraiseZhu），请求本身仍是纯读
    [`label list -R ${REPO} --json name -S bug`],
    // pflag 的布尔等号写法是合法的只读请求（`--include=false` 等于没写，`--paginate=false` 等于不分页）。
    ['api user --include=true'],
    ['api user --include=false'],
    ['api user -i=true'],
    ['api user -i=false'],
    ['api user --paginate=true'],
    [`api repos/${REPO}/pulls/1 --paginate --include=true`],
    [`pr view 1 -R ${REPO} --json state --web=false`],
    // 审查 #1755 P2：重复布尔选项按最后一次赋值生效，先开后关的 --web 不该让只读请求丢掉重试资格。
    [`pr view 1 -R ${REPO} --web --web=false`],
    [`pr view 1 -R ${REPO} -w -w=f`],
    ['api user --include --include=false'],
    ['api user -i -i=0'],
    // 审查 #1755 P2（重复类 readonly-retry-eligibility）：全局 `--help=false` / `--help --help=false` 会真的发请求，
    // 必须保留只读资格（否则限流后一次都不重试）。
    ['api user --help=false'],
    ['api user --help --help=false'],
    ['api user --help=0'],
    [`api repos/${REPO}/pulls/1 --help=false`],
    [`pr view 1 -R ${REPO} --json state --help=false`],
    [`pr view 1 -R ${REPO} --json state --help --help=false`],
    [`pr ls -R ${REPO} --json number --help=false`], // 别名与规范写法一致
    [`run view 1 -R ${REPO} --help=false`],
    [`variable get FOO -R ${REPO} --help=false`],
    [`issue list -R ${REPO} --search x --help=false`], // 路由限制 + 关掉的 help 同时出现
  ])('只读：%s', (cmd) => {
    expect(readOnly(cmd)).toBe(true)
  })

  test.each([
    [`api -X POST repos/${REPO}/issues/1/comments`],
    [`api repos/${REPO}/issues/1/comments -f body=x`], // 带字段没写 GET → POST
    [`api repos/${REPO}/issues/1 -X PATCH`],
    [`api repos/${REPO}/issues/1 --method=DELETE`],
    [`api -XPUT repos/${REPO}/pulls/1/merge`],
    [`api repos/${REPO}/issues -X GET -X POST`], // 重复 --method 取最后一个
    [`api repos/${REPO}/issues --input body.json`],
    [`api repos/${REPO}/issues -F body=@-`],
    [`api repos/${REPO}/issues -F body=@notes.txt`],
    [`api repos/${REPO}/issues -H X-HTTP-Method-Override:DELETE`],
    [`api repos/${REPO}/issues --bogus`],
    ['api'],
    [`pr comment 1 -R ${REPO} --body x`],
    [`pr merge 1 -R ${REPO}`],
    [`issue create -R ${REPO}`],
    [`pr view 1 -R ${REPO} --web`],
    [`pr checks 1 -R ${REPO} --watch`],
    [`pr list -R ${REPO} --search x --web`], // 路由限制与开浏览器同时出现：开浏览器那项仍让请求不可重放
    [`run watch 1 -R ${REPO}`],
    [`run view 1 -R ${REPO} --bogus`],
    ['auth status'],
    ['repo view'],
    ['label create x'],
    [`pr delete 1 -R ${REPO}`], // 写命令的短别名（delete = close）不能因为别名被当成只读
    [`issue close 1 -R ${REPO}`],
    [`pr ls -R ${REPO} --json number --web`],
    [`pr view 1 -R ${REPO} --json state --web=true`], // =true 是开浏览器，不能重放
    ['api user --include=yes'], // 非法的布尔值：gh 自己会报错，不猜语义
    ['api user -i=yes'],
    ['api user -iH'], // 合并短参数
    ['label ls'], // 不在 READ_COMMANDS 的 ls：照旧不算只读
    // 真 help 不发请求，也就没有可重放的东西；`-h…`（含 `=false`）在未注册它的命令里由 pflag 按 help 处理。
    ['api user --help'],
    ['api user --help=true'],
    ['api user --help=false --help'], // 最后一次是开
    ['api user --help=yes'], // 非法布尔值：gh 自己报错，不猜语义
    ['api user -h'],
    ['api user -h=false'],
    [`pr view 1 -R ${REPO} --json state -h=true`],
    [''],
  ])('不是只读：%s', (cmd) => {
    expect(readOnly(cmd)).toBe(false)
  })

  test('GraphQL：查询（含 viewer / mergeStateStatus，这些走 PraiseZhu 但仍只读）算只读', () => {
    expect(isReadOnly(gqlFields('{viewer{login}}'))).toBe(true)
    expect(isReadOnly(gqlFields('{repository(owner:"xindong",name:"mivo-canvas-plugin"){pullRequest(number:1){mergeStateStatus}}}'))).toBe(true)
    expect(isReadOnly(gqlFields(ISSUE_ASSESS_QUERY, '-F', 'owner=xindong'))).toBe(true)
    expect(isReadOnly(['api', 'graphql', '--method', 'POST', '-f', 'query={viewer{login}}'])).toBe(true)
  })

  test('GraphQL：mutation / subscription（含夹在 viewer 字样里、字符串和注释里的）一律不算只读', () => {
    expect(isReadOnly(gqlFields('mutation{addStar(input:{starrableId:"x"}){clientMutationId}}'))).toBe(false)
    expect(isReadOnly(gqlFields('mutation{updateViewer{viewer{login}}}'))).toBe(false)
    expect(isReadOnly(gqlFields('subscription{x}'))).toBe(false)
    expect(isReadOnly(gqlFields('{viewer{login}} # mutation'))).toBe(false)
    expect(isReadOnly(gqlFields('{repository(owner:"a",name:"b"){description(x:"mutation")}}'))).toBe(false)
  })

  test('GraphQL：取不到查询文本 / 方法不是 POST / 形态奇怪 → 不算只读', () => {
    expect(isReadOnly(['api', 'graphql'])).toBe(false)
    expect(isReadOnly(['api', 'graphql', '--method', 'GET', '-f', 'query={viewer{login}}'])).toBe(false)
    expect(isReadOnly(['api', 'graphql', '-f', 'query={viewer{login}}', '--bogus'])).toBe(false)
    expect(isReadOnly(['api', 'graphql', '--input', '-'])).toBe(false) // stdin 没给
    expect(isReadOnly(['api', 'graphql', '--input', 'q.json'], { readFile: () => { throw new Error('nope') } })).toBe(false)
    expect(isReadOnly(['api', 'graphql', '-f', 'query'])).toBe(false)
  })

  test('GraphQL：--input - 的 stdin 和 query=@文件 按内容判断', () => {
    expect(isReadOnly(['api', 'graphql', '--input', '-'], { stdinText: gqlBody('{viewer{login}}') })).toBe(true)
    expect(isReadOnly(['api', 'graphql', '--input', '-'], { stdinText: gqlBody('mutation{x}') })).toBe(false)
    expect(isReadOnly(['api', 'graphql', '--input', '-'], { stdinText: 'not json' })).toBe(false)
    expect(isReadOnly(['api', 'graphql', '-F', 'query=@q.graphql'], { readFile: () => '{viewer{login}}' })).toBe(true)
    expect(isReadOnly(['api', 'graphql', '-F', 'query=@q.graphql'], { readFile: () => 'mutation{x}' })).toBe(false)
  })

  test('ls 别名与规范写法的判定一致（分流、reason、只读资格都不该因写法不同而变化）', () => {
    const pairs = [
      [['pr', 'list', '-R', REPO, '--json', 'number'], ['pr', 'ls', '-R', REPO, '--json', 'number']],
      [['issue', 'list', '-R', REPO, '--json', 'number'], ['issue', 'ls', '-R', REPO, '--json', 'number']],
      [['run', 'list', '-R', REPO, '-w', 'ci.yml'], ['run', 'ls', '-R', REPO, '-w', 'ci.yml']],
      [['variable', 'list', '-R', REPO, '--env', 'production'], ['variable', 'ls', '-R', REPO, '--env', 'production']],
      [['pr', 'list', '-R', REPO, '--json', 'number', '--search', 'x'], ['pr', 'ls', '-R', REPO, '--json', 'number', '--search', 'x']],
    ]
    for (const [canonical, aliased] of pairs) {
      expect(isReadOnly(aliased)).toBe(isReadOnly(canonical))
      const want = classify(canonical, opts())
      expect(classify(aliased, opts())).toMatchObject({ route: want.route, reason: want.reason })
    }
  })

  test('不改分流结果：这些请求仍按原样判给 user', () => {
    expect(run(['api', 'user'])).toBe('user:identity_endpoint')
    expect(run(gqlFields('{viewer{login}}'))).toBe('user:graphql_viewer')
  })
})

describe('isGateExempt：不占并发槽的调用', () => {
  const exempt = (cmd, extra) => isGateExempt(cmd.split(' '), extra)

  test('没有任何参数', () => {
    expect(isGateExempt([])).toBe(true)
  })

  test.each([
    ['--version'],
    ['help'],
    ['pr view --help'],
    ['auth status'],
    ['run watch 1 -R x/y'],
    ['pr checks 1 -R x/y --watch'],
    ['api user --verbose'],
  ])('豁免：%s', (cmd) => {
    expect(exempt(cmd)).toBe(true)
  })

  test('豁免：终端里敲的、GH_DEBUG', () => {
    expect(exempt('api user', { stdoutIsTTY: true })).toBe(true)
    expect(exempt('api user', { env: { GH_DEBUG: 'api' } })).toBe(true)
  })

  test('豁免不受 classify 的 reason 遮挡：@me 参数下的 --watch / run watch 仍豁免', () => {
    expect(run(['pr', 'checks', '1', '--watch', '--jq', '.[]|@me'])).toBe('user:at_me')
    expect(exempt('pr checks 1 --watch --jq @me')).toBe(true)
    expect(exempt('run watch 1 --jq @me')).toBe(true)
  })

  test.each([
    ['api user'],
    [`api repos/${REPO}/pulls/1/files`],
    ['api graphql -f query={viewer{login}}'],
    [`pr view 1 -R ${REPO} --json state`],
    [`pr comment 1 -R ${REPO} --body x`],
    ['run list -w ci.yml'],
    ['repo view'],
    // 审查 #1755 P2：同一布尔选项先开后关时，真实请求必须照常占槽。
    ['pr checks 1 -R x/y --watch --watch=false'],
    ['api user --help --help=false'],
    ['pr view 1 -R x/y --help=false'],
    ['api user --help=0'], // =false 的另一种写法：真请求，照常占槽
    ['api user --help=yes'], // 非法布尔值：看不清，保守地占槽
    // 审查 #1755 P2：没建模的命令里短 `-h` 是值选项，不是 help。
    ['repo edit OWNER/REPO -h https://example.com'],
    ['repo create OWNER/REPO -h https://example.com'],
    ['config set -h github.com key value'],
  ])('占槽：%s', (cmd) => {
    expect(exempt(cmd)).toBe(false)
  })

  // help / watch / api --verbose 只认真正的布尔选项：当成带值选项的值（`--body -h`）的、`--` 之后的位置参数都不算。
  test.each([
    ['-h'],
    ['--help'],
    ['pr create --help'],
    ['pr --help'],
    ['pr view 1 -R x/y -h'],
    ['repo edit OWNER/REPO --help'],
    // QA #1755：`-h` 在这些命令里是带值选项，吃掉下一个参数；同一 argv 里真正的 `--help` 仍是 help，不占槽。
    ['repo edit OWNER/REPO -h https://example.com --help'],
    ['repo create OWNER/REPO -h https://example.com --help'],
    ['config set -h github.com key value --help'],
    // 审查 #1755 P2（重复类 readonly-retry-eligibility）：未注册的 `-h…` 是 help（gh 2.92 实测 `-h=false` 也打 help），
    // 不发请求，不占槽。
    ['api user -h=false'],
    ['pr view 1 -R x/y -h=1'],
    ['api user --help=false --help'], // 最后一次是开
    ['pr comment 1 --body x --help'],
    ['pr comment 1 -b x -h'],
    ['pr checks 1 --required --watch'],
    ['pr checks 1 --watch --interval 5'],
    ['run watch 123'],
    ['api user --jq .login --verbose'],
  ])('豁免：真正的布尔选项：%s', (cmd) => {
    expect(exempt(cmd)).toBe(true)
  })

  test.each([
    ['pr comment 1 --body -h'],
    ['pr comment 1 --body --help'],
    ['pr comment 1 --body --watch'],
    ['pr comment 1 -b -h'],
    ['pr comment 1 -b --watch'],
    ['pr comment 1 --body x'],
    ['pr comment 1 --body=--help'],
    ['pr create --title --help'],
    ['pr create -t -h'],
    ['pr view 1 -R -h'],
    ['pr view 1 --json -h'],
    ['pr checks 1 --jq --watch'],
    ['pr checks 1 -q --watch'],
    ['api user --jq --verbose'],
    ['api repos/x/y -H --help'],
    ['api user -f --help'],
    ['pr comment 1 -- --help'],
    ['pr comment 1 -- --watch'],
    ['pr checks 1 -- --watch'],
    ['pr comment 1 --some-new-flag --help'], // 不认识的选项：看不清哪个参数是值，保守地占槽
  ])('占槽：help / watch 字样出现在值位置、`--` 之后或看不清时：%s', (cmd) => {
    expect(exempt(cmd)).toBe(false)
  })
})

// 审查 #1755 P2（重复类 readonly-retry-eligibility，连续 3 轮）：`--help` 是 gh 的 root persistent flag，cobra 允许
// 它出现在命令前（`gh --help=false api user`）、命令与子命令之间（`gh pr --help=false view 1`），也允许与子命令后的
// 写法混用，并始终按 pflag 的「最后一次赋值生效」。旧实现只把 argv[0]/argv[1] 当命令：前置写法让真实请求被当成
// unknown_command 或 help —— 只读资格丢了（限流后一次都不重试），豁免判反了（真实请求不占并发槽）。
// 这里按「位置 × 取值 × 消费点」逐项钉住：分流、只读资格、并发槽豁免、stdin 触发。
describe('全局 --help 的位置：命令前 / 命令与子命令之间', () => {
  const readOnly = (cmd) => isReadOnly(cmd.split(' '))
  const exempt = (cmd) => isGateExempt(cmd.split(' '))

  test.each([
    // 命令前：关掉 help 之后是真实请求，按命令本身的分流规则判。
    ['--help=false api user', 'user:identity_endpoint', true, false],
    ['--help --help=false api user', 'user:identity_endpoint', true, false],
    ['--help=0 api user', 'user:identity_endpoint', true, false],
    [`--help=false api repos/${REPO}/pulls`, 'app:rest_get', true, false],
    // 命令与子命令之间。
    [`pr --help=false view 1 -R ${REPO} --json state`, 'app:pr_read', true, false],
    [`--help=false pr view 1 -R ${REPO} --json state`, 'app:pr_read', true, false],
    [`pr --help=false ls -R ${REPO} --json number`, 'app:pr_read', true, false],
    [`issue --help=false list -R ${REPO} --json number`, 'app:issue_read', true, false],
    [`run --help=false view 1 -R ${REPO}`, 'app:run_read', true, false],
    [`variable --help=false get FOO -R ${REPO}`, 'app:variable_read', true, false],
    // 多处混用：仍然只看最后一次赋值。
    [`--help pr view 1 --help=false -R ${REPO} --json state`, 'app:pr_read', true, false],
    ['--help=false api --help=false user', 'user:identity_endpoint', true, false],
    ['--help=false --help=false api user', 'user:identity_endpoint', true, false],
    // 单字命令（api）的命令后写法：位置同样合法，不是「看不懂的参数」。
    ['api --help=false user', 'user:identity_endpoint', true, false],
    // 最后是开：真 help，不发请求、不算只读、不占槽。
    ['--help=false --help api user', 'user:help', false, true],
    [`--help=false pr view 1 --help`, 'user:help', false, true],
    ['api --help user', 'user:help', false, true],
    ['-h=false api user', 'user:help', false, true], // 未注册的 -h…：gh 2.92 实测 `-h=false` 也打 usage
    ['-h api user', 'user:help', false, true],
    // 看不懂的布尔值照旧 fail-closed（gh 自己会报 invalid argument）。
    ['--help=yes api user', 'user:unknown_command', false, false],
  ])('%s → %s（只读 %s / 豁免 %s）', (cmd, want, wantReadOnly, wantExempt) => {
    expect(run(cmd.split(' '))).toBe(want)
    expect(readOnly(cmd)).toBe(wantReadOnly)
    expect(exempt(cmd)).toBe(wantExempt)
  })

  // 规范化只处理「命令位置之前」的写法：命令后面的 help 如果落在带值选项的值位置，仍是值，不能因此丢槽或丢只读。
  test.each([
    ['pr create --body --help'],
    ['--help=false pr create --body --help'],
    ['repo edit OWNER/REPO -h https://example.com'],
    ['--help=false repo edit OWNER/REPO -h https://example.com'],
    ['api repos/x/y -H --help'],
    ['--help=false api repos/x/y -H --help'],
  ])('前置 --help 不影响值位置的 help 字样（仍占槽）：%s', (cmd) => {
    expect(exempt(cmd)).toBe(false)
    expect(readOnly(cmd)).toBe(false)
  })

  // 反过来：前置的真 `--help` 本身就是 help（`gh --help pr create --body --help` 实测打印子命令 usage），
  // 即使末尾那个 `--help` 落在 `--body` 的值位置也不发请求。
  test('前置真 --help：后面同名字样落在值位置也不发请求', () => {
    expect(exempt('--help pr create --body --help')).toBe(true)
    expect(readOnly('--help pr create --body --help')).toBe(false)
  })

  // `--help=false` 是真请求，`needsStdin` 必须照旧读 stdin（否则 graphql --input - 会卡住包装器或发空 query）。
  test.each([
    ['--help=false api graphql --input -', true],
    ['api --help=false graphql --input -', true],
    ['--help --help=false api graphql --input -', true],
    ['--help api graphql --input -', false],
    ['--help=false --help api graphql --input -', false],
    ['--help api graphql --input - --help=false', true],
  ])('needsStdin：%s → %s', (cmd, expected) => {
    expect(needsStdin(cmd.split(' '))).toBe(expected)
  })
})

// routes.writes：白名单内的写改用 App 写令牌，判 app-write 并带类别。默认全关；打开后只有白名单内、形状恰好吻合的写放行，
// 其它写仍是 user，原因沿用原来的（write_command / write_method / fields_without_get）。永远不放：merge、APPROVE、repo、release、
// secret、workflow enable|disable、白名单外的变量名、GraphQL mutation（含 resolveReviewThread）。
const WRITES = { routes: { writes: true } }
const decideW = (args, extra = {}) => classify(args, opts({ ...WRITES, ...extra }))
const runW = (args, extra = {}) => run(args, { ...WRITES, ...extra })
const api = (method, tail, ...rest) => ['api', '--method', method, `repos/${REPO}/${tail}`, ...rest]
const withBody = (body) => ({ stdinText: JSON.stringify(body) })
const INPUT_STDIN = ['--input', '-']

// [标题, argv, 额外 classify 选项, 期望 reason, 期望 cmd, 期望类别]
const WRITE_ALLOWED = [
  ['workflow run review-pr.yml', ['workflow', 'run', 'review-pr.yml', '-R', REPO], {}, 'workflow_run', 'workflow run', 'actions'],
  ['workflow run：--ref 与 -f/-F 字段', ['workflow', 'run', 'review-pr.yml', '-R', REPO, '--ref', 'main', '-f', 'pr=12', '-F', 'round=2'], {}, 'workflow_run', 'workflow run', 'actions'],
  ['workflow run：等号写法', ['workflow', 'run', 'review-pr.yml', `--repo=${REPO}`, '--ref=main', '--raw-field=pr=1', '--field=n=2'], {}, 'workflow_run', 'workflow run', 'actions'],
  ['run cancel', ['run', 'cancel', '123', '-R', REPO], {}, 'run_cancel', 'run cancel', 'actions'],
  ['run rerun', ['run', 'rerun', '123', '-R', REPO], {}, 'run_rerun', 'run rerun', 'actions'],
  ['run rerun --failed', ['run', 'rerun', '123', '-R', REPO, '--failed'], {}, 'run_rerun', 'run rerun', 'actions'],
  ['api POST actions/runs/<id>/approve', api('POST', 'actions/runs/123/approve'), {}, 'run_approve', 'api', 'actions'],
  ['api POST actions/runs/<id>/rerun（-X 写法）', ['api', '-X', 'POST', `repos/${REPO}/actions/runs/123/rerun`], {}, 'run_rerun', 'api', 'actions'],
  ['variable set MIVO_PREREVIEW_HEARTBEAT', ['variable', 'set', 'MIVO_PREREVIEW_HEARTBEAT', '-R', REPO, '--body', '2026-11-06T00:00:00Z'], {}, 'variable_set', 'variable set', 'actions_variables'],
  ['variable set MIVO_REVIEW_KEY_PREFER_BACKUP_UNTIL', ['variable', 'set', 'MIVO_REVIEW_KEY_PREFER_BACKUP_UNTIL', '-R', REPO, '-b', 'x'], {}, 'variable_set', 'variable set', 'actions_variables'],
  ['variable set MIVO_REVIEW_KEY_STATUS', ['variable', 'set', 'MIVO_REVIEW_KEY_STATUS', '-R', REPO, '--body=ok'], {}, 'variable_set', 'variable set', 'actions_variables'],
  ['variable delete MIVO_REVIEW_KEY_STATUS', ['variable', 'delete', 'MIVO_REVIEW_KEY_STATUS', '-R', REPO], {}, 'variable_delete', 'variable delete', 'actions_variables'],
  ['issue create', ['issue', 'create', '-R', REPO, '--title', 't', '--body', 'b', '--label', 'bug'], {}, 'issue_create', 'issue create', 'issues'],
  ['issue create：短选项与 --body-file', ['issue', 'create', '-R', REPO, '-t', 't', '-F', 'body.md', '-l', 'a', '-l', 'b'], {}, 'issue_create', 'issue create', 'issues'],
  ['issue comment', ['issue', 'comment', '5', '-R', REPO, '--body', 'hi'], {}, 'issue_comment', 'issue comment', 'issues'],
  ['issue comment：合并短参数 -bx', ['issue', 'comment', '5', '-R', REPO, '-bx'], {}, 'issue_comment', 'issue comment', 'issues'],
  ['issue comment --body-file -', ['issue', 'comment', '5', '-R', REPO, '--body-file', '-'], {}, 'issue_comment', 'issue comment', 'issues'],
  ['issue close', ['issue', 'close', '5', '-R', REPO, '--comment', 'done', '--reason', 'completed'], {}, 'issue_close', 'issue close', 'issues'],
  ['label create 受管标签', ['label', 'create', 'review:merge-ready', '-R', REPO, '--color', 'ededed', '--description', 'x'], {}, 'label_create', 'label create', 'issues'],
  ['label edit 受管标签（只改颜色与描述）', ['label', 'edit', 'status:ci-running', '-R', REPO, '-c', 'ededed', '-d', 'x'], {}, 'label_edit', 'label edit', 'issues'],
  ['api DELETE issues/<N>/labels/review:merge-ready', api('DELETE', 'issues/5/labels/review:merge-ready'), {}, 'issue_label_remove', 'api', 'issues'],
  ['api DELETE issues/<N>/labels/touches:docs-only（%3A 编码）', api('DELETE', 'issues/5/labels/touches%3Adocs-only'), {}, 'issue_label_remove', 'api', 'issues'],
  ['api DELETE issues/<N>/labels/awaiting-discussion', api('DELETE', 'issues/5/labels/awaiting-discussion'), {}, 'issue_label_remove', 'api', 'issues'],
  ['api DELETE issues/<N>/labels/need-whitelist:product（旧门禁标签只许删）', api('DELETE', 'issues/5/labels/need-whitelist:product'), {}, 'issue_label_remove', 'api', 'issues'],
  ['api POST issues/<N>/labels（-f labels[]）', api('POST', 'issues/5/labels', '-f', 'labels[]=review:merge-ready', '-f', 'labels[]=x'), {}, 'issue_labels_add', 'api', 'issues'],
  ['api POST issues/<N>/labels --input - 数组', api('POST', 'issues/5/labels', ...INPUT_STDIN), withBody(['status:ci-running']), 'issue_labels_add', 'api', 'issues'],
  ['api POST issues/<N>/labels --input - {labels}', api('POST', 'issues/5/labels', ...INPUT_STDIN), withBody({ labels: ['awaiting-discussion', 'x'] }), 'issue_labels_add', 'api', 'issues'],
  ['api POST issues/<N>/comments（-f body）', api('POST', 'issues/5/comments', '-f', 'body=hi'), {}, 'issue_comment_api', 'api', 'issues'],
  ['api POST issues/<N>/comments（-F body，带输出选项）', api('POST', 'issues/5/comments', '-F', 'body=hi', '--include', '--jq', '.id'), {}, 'issue_comment_api', 'api', 'issues'],
  ['pr comment', ['pr', 'comment', '5', '-R', REPO, '--body', 'hi'], {}, 'pr_comment', 'pr comment', 'pull_requests'],
  ['pr comment --body-file -', ['pr', 'comment', '5', '-R', REPO, '-F', '-'], {}, 'pr_comment', 'pr comment', 'pull_requests'],
  ['api POST pulls/<N>/reviews（-f REQUEST_CHANGES）', api('POST', 'pulls/5/reviews', '-f', 'event=REQUEST_CHANGES', '-f', 'body=x', '-f', 'commit_id=abc'), {}, 'pr_review_api', 'api', 'pull_requests'],
  ['api POST pulls/<N>/reviews（-f COMMENT）', api('POST', 'pulls/5/reviews', '-f', 'event=COMMENT'), {}, 'pr_review_api', 'api', 'pull_requests'],
  ['api POST pulls/<N>/reviews --input - REQUEST_CHANGES', api('POST', 'pulls/5/reviews', ...INPUT_STDIN),
    withBody({ event: 'REQUEST_CHANGES', body: 'x', commit_id: 'abc', comments: [{ path: 'a', body: 'x' }, { path: 'b', body: 'y' }] }), 'pr_review_api', 'api', 'pull_requests'],
  ['api POST pulls/<N>/reviews --input - COMMENT', api('POST', 'pulls/5/reviews', ...INPUT_STDIN), withBody({ event: 'COMMENT', body: 'x' }), 'pr_review_api', 'api', 'pull_requests'],
  ['api PUT pulls/<N>/reviews/<id>/dismissals（-f）', api('PUT', 'pulls/5/reviews/9/dismissals', '-f', 'message=m', '-f', 'event=DISMISS'), {}, 'pr_review_dismiss', 'api', 'pull_requests'],
  ['api PUT dismissals --input - 只有 message', api('PUT', 'pulls/5/reviews/9/dismissals', ...INPUT_STDIN), withBody({ message: 'm' }), 'pr_review_dismiss', 'api', 'pull_requests'],
  ['api PUT dismissals --input - 带 event', api('PUT', 'pulls/5/reviews/9/dismissals', ...INPUT_STDIN), withBody({ message: 'm', event: 'DISMISS' }), 'pr_review_dismiss', 'api', 'pull_requests'],
  ['api PUT dismissals --input 文件', api('PUT', 'pulls/5/reviews/9/dismissals', '--input', 'dismiss.json'),
    { readFile: (path) => (path === 'dismiss.json' ? '{"message":"m"}' : (() => { throw new Error('no file') })()) }, 'pr_review_dismiss', 'api', 'pull_requests'],
]

describe('routes.writes 关着：所有写仍是 user，原因与没有这个开关时逐条一致', () => {
  const WRITES_OFF = [
    ['不传', undefined],
    ['空对象', {}],
    ['writes: false', { writes: false }],
    ['null', null],
    ['字符串 true', { writes: 'true' }],
    ['数字 1', { writes: 1 }],
    ['字符串 on', { writes: 'on' }],
    ['其它开关全开', { adminRead: true, secretsRead: true }],
  ]
  // 原来的 reason：非 api 写命令是 write_command；带显式方法的 api 写是 write_method。
  test.each(WRITES_OFF)('routes=%s', (_label, routes) => {
    for (const [title, argv, extra, , cmd] of WRITE_ALLOWED) {
      const expected = cmd === 'api' ? 'user:write_method' : 'user:write_command'
      expect([title, run(argv, { ...extra, routes })]).toEqual([title, expected])
    }
  })

  test('其它写命令与写端点同样不变', () => {
    expect(run(['pr', 'merge', '5', '-R', REPO])).toBe('user:write_command')
    expect(run(['workflow', 'enable', 'review-pr.yml', '-R', REPO])).toBe('user:write_command')
    expect(run(['label', 'create', 'x', '-R', REPO])).toBe('user:write_command')
    expect(run(api('POST', 'pulls/5/reviews', '-f', 'event=APPROVE'))).toBe('user:write_method')
    expect(run(['api', `repos/${REPO}/issues/5/comments`, '-f', 'body=x'])).toBe('user:fields_without_get')
  })
})

describe('routes.writes 打开：白名单内的写判 app-write，带类别', () => {
  test.each(WRITE_ALLOWED)('%s', (_title, argv, extra, reason, cmd, category) => {
    expect(decideW(argv, extra)).toEqual({ route: 'app-write', reason, cmd, category })
  })

  test('类别恰好是令牌模块认的那四类（两边不会各写各的）', () => {
    const seen = new Set(WRITE_ALLOWED.map(([, , , , , category]) => category))
    expect([...seen].sort()).toEqual([...WRITE_CATEGORIES].sort())
  })

  test.each([
    ['GH_REPO 代替 -R', ['issue', 'comment', '5', '--body', 'hi'], { env: { GH_REPO: REPO } }],
    ['-R 压过 GH_REPO', ['issue', 'comment', '5', '-R', REPO, '--body', 'hi'], { env: { GH_REPO: 'xindong/mivo-canvas' } }],
    ['仓库名大小写不敏感', ['issue', 'comment', '5', '-R', 'XINDONG/Mivo-Canvas-Plugin', '--body', 'hi'], {}],
    ['仓库写成 URL', ['issue', 'comment', '5', '-R', `https://github.com/${REPO}`, '--body', 'hi'], {}],
    ['REST 路径带 URL 前缀与前导斜杠', ['api', '--method', 'POST', `https://api.github.com/repos/${REPO}/issues/5/comments`, '-f', 'body=x'], {}],
    ['REST 路径带前导斜杠', ['api', '--method', 'post', `/repos/${REPO}/issues/5/comments`, '-f', 'body=x'], {}],
    ['命令前的 --help=false', ['--help=false', 'issue', 'comment', '5', '-R', REPO, '--body', 'hi'], {}],
  ])('%s', (_title, argv, extra) => {
    expect(decideW(argv, extra).route).toBe('app-write')
  })

  test('读请求不受写开关影响：仍是 app / user，没有 category', () => {
    expect(decideW(['api', `repos/${REPO}/pulls/1/files`])).toEqual({ route: 'app', reason: 'rest_get', cmd: 'api' })
    expect(decideW(['pr', 'view', '1', '-R', REPO, '--json', 'state'])).toEqual({ route: 'app', reason: 'pr_read', cmd: 'pr view' })
    expect(decideW(['pr', 'view', '1', '-R', REPO, '--json', 'mergeStateStatus']).route).toBe('user')
  })
})

describe('routes.writes 打开：永远不走 App 的写（逐条）', () => {
  const WRITE_CMD = 'user:write_command'
  const WRITE_API = 'user:write_method'
  // [标题, argv, 额外 classify 选项, 期望]
  const NEVER = [
    // pr merge / APPROVE / repo / release / secret / workflow enable|disable
    ['pr merge', ['pr', 'merge', '5', '-R', REPO], {}, WRITE_CMD],
    ['pr merge --admin', ['pr', 'merge', '5', '-R', REPO, '--squash', '--admin'], {}, WRITE_CMD],
    ['pr review --approve', ['pr', 'review', '5', '-R', REPO, '--approve'], {}, WRITE_CMD],
    ['pr review --request-changes（命令形式不在白名单）', ['pr', 'review', '5', '-R', REPO, '--request-changes', '-b', 'x'], {}, WRITE_CMD],
    ['pr edit', ['pr', 'edit', '5', '-R', REPO], {}, WRITE_CMD],
    ['pr close', ['pr', 'close', '5', '-R', REPO], {}, WRITE_CMD],
    ['pr ready', ['pr', 'ready', '5', '-R', REPO], {}, WRITE_CMD],
    ['pr create', ['pr', 'create', '-R', REPO, '--title', 't', '--body', 'b'], {}, WRITE_CMD],
    ['repo delete', ['repo', 'delete', REPO, '--yes'], {}, 'user:unknown_command'],
    ['repo edit', ['repo', 'edit', REPO, '--visibility', 'public'], {}, 'user:unknown_command'],
    ['release create', ['release', 'create', 'v1', '-R', REPO], {}, 'user:unknown_command'],
    ['release delete', ['release', 'delete', 'v1', '-R', REPO], {}, 'user:unknown_command'],
    ['secret set', ['secret', 'set', 'X', '-R', REPO, '--body', 'v'], {}, 'user:unknown_command'],
    ['secret delete', ['secret', 'delete', 'X', '-R', REPO], {}, 'user:unknown_command'],
    ['workflow enable', ['workflow', 'enable', 'review-pr.yml', '-R', REPO], {}, WRITE_CMD],
    ['workflow disable', ['workflow', 'disable', 'review-pr.yml', '-R', REPO], {}, WRITE_CMD],
    ['issue edit', ['issue', 'edit', '5', '-R', REPO, '--title', 't'], {}, WRITE_CMD],
    ['issue delete', ['issue', 'delete', '5', '-R', REPO, '--yes'], {}, WRITE_CMD],
    ['issue reopen', ['issue', 'reopen', '5', '-R', REPO], {}, WRITE_CMD],
    ['issue lock', ['issue', 'lock', '5', '-R', REPO], {}, WRITE_CMD],
    ['issue transfer', ['issue', 'transfer', '5', 'xindong/other', '-R', REPO], {}, WRITE_CMD],
    ['run delete', ['run', 'delete', '5', '-R', REPO], {}, WRITE_CMD],
    ['label delete', ['label', 'delete', 'review-pr', '-R', REPO, '--yes'], {}, WRITE_CMD],
    ['label clone', ['label', 'clone', 'xindong/other', '-R', REPO], {}, WRITE_CMD],
    ['label 裸命令', ['label'], {}, WRITE_CMD],
    // workflow run：只许 review-pr.yml
    ['workflow run ci.yml', ['workflow', 'run', 'ci.yml', '-R', REPO], {}, WRITE_CMD],
    ['workflow run review-pr.yaml', ['workflow', 'run', 'review-pr.yaml', '-R', REPO], {}, WRITE_CMD],
    ['workflow run Review-PR.yml（大小写必须精确）', ['workflow', 'run', 'Review-PR.yml', '-R', REPO], {}, WRITE_CMD],
    ['workflow run 带路径', ['workflow', 'run', '.github/workflows/review-pr.yml', '-R', REPO], {}, WRITE_CMD],
    ['workflow run 数字 id', ['workflow', 'run', '123', '-R', REPO], {}, WRITE_CMD],
    ['workflow run 没有 workflow', ['workflow', 'run', '-R', REPO], {}, WRITE_CMD],
    ['workflow run 两个 workflow', ['workflow', 'run', 'review-pr.yml', 'ci.yml', '-R', REPO], {}, WRITE_CMD],
    ['workflow run --json', ['workflow', 'run', 'review-pr.yml', '-R', REPO, '--json'], {}, WRITE_CMD],
    ['workflow run -F 读文件', ['workflow', 'run', 'review-pr.yml', '-R', REPO, '-F', 'x=@in.json'], {}, WRITE_CMD],
    ['workflow run -f 以 @ 开头', ['workflow', 'run', 'review-pr.yml', '-R', REPO, '-f', 'x=@y'], {}, WRITE_CMD],
    ['workflow run 字段没有 =', ['workflow', 'run', 'review-pr.yml', '-R', REPO, '-f', 'x'], {}, WRITE_CMD],
    // run rerun / cancel
    ['run rerun --job', ['run', 'rerun', '5', '-R', REPO, '--job', '9'], {}, WRITE_CMD],
    ['run rerun --debug', ['run', 'rerun', '5', '-R', REPO, '--debug'], {}, WRITE_CMD],
    ['run rerun 非数字', ['run', 'rerun', 'abc', '-R', REPO], {}, WRITE_CMD],
    ['run rerun 小数', ['run', 'rerun', '1.5', '-R', REPO], {}, WRITE_CMD],
    ['run rerun 前导零', ['run', 'rerun', '05', '-R', REPO], {}, WRITE_CMD],
    ['run cancel 0', ['run', 'cancel', '0', '-R', REPO], {}, WRITE_CMD],
    ['run cancel 没号码', ['run', 'cancel', '-R', REPO], {}, WRITE_CMD],
    ['run cancel 额外选项', ['run', 'cancel', '5', '-R', REPO, '--force'], {}, WRITE_CMD],
    ['run watch 仍是流式', ['run', 'watch', '5', '-R', REPO], {}, 'user:streaming'],
    // 变量：只许三个精确变量名
    ['variable set MIVO_REVIEW_SKILL_SHA', ['variable', 'set', 'MIVO_REVIEW_SKILL_SHA', '-R', REPO, '-b', 'x'], {}, WRITE_CMD],
    ['variable set 其它 MIVO_REVIEW_*', ['variable', 'set', 'MIVO_REVIEW_RUNNER_LABEL', '-R', REPO, '-b', 'x'], {}, WRITE_CMD],
    ['variable set 白名单名字加后缀', ['variable', 'set', 'MIVO_REVIEW_KEY_STATUS_X', '-R', REPO, '-b', 'x'], {}, WRITE_CMD],
    ['variable set 白名单名字加前缀', ['variable', 'set', 'X_MIVO_REVIEW_KEY_STATUS', '-R', REPO, '-b', 'x'], {}, WRITE_CMD],
    ['variable set 小写', ['variable', 'set', 'mivo_review_key_status', '-R', REPO, '-b', 'x'], {}, WRITE_CMD],
    ['variable set 任意名字', ['variable', 'set', 'FOO', '-R', REPO, '-b', 'x'], {}, WRITE_CMD],
    ['variable set 没有名字', ['variable', 'set', '-R', REPO, '-b', 'x'], {}, WRITE_CMD],
    ['variable set 两个名字', ['variable', 'set', 'MIVO_REVIEW_KEY_STATUS', 'MIVO_PREREVIEW_HEARTBEAT', '-R', REPO, '-b', 'x'], {}, WRITE_CMD],
    ['variable set --org', ['variable', 'set', 'MIVO_REVIEW_KEY_STATUS', '--org', 'xindong', '-b', 'x'], {}, WRITE_CMD],
    ['variable set --env', ['variable', 'set', 'MIVO_REVIEW_KEY_STATUS', '-R', REPO, '--env', 'prod', '-b', 'x'], {}, WRITE_CMD],
    ['variable set --env-file', ['variable', 'set', '-R', REPO, '--env-file', '.env'], {}, WRITE_CMD],
    ['variable set --visibility', ['variable', 'set', 'MIVO_REVIEW_KEY_STATUS', '-R', REPO, '--visibility', 'all', '-b', 'x'], {}, WRITE_CMD],
    ['variable delete 其它名字', ['variable', 'delete', 'MIVO_REVIEW_SKILL_SHA', '-R', REPO], {}, WRITE_CMD],
    ['variable delete --org', ['variable', 'delete', 'MIVO_REVIEW_KEY_STATUS', '--org', 'xindong'], {}, WRITE_CMD],
    ['variable delete --env', ['variable', 'delete', 'MIVO_REVIEW_KEY_STATUS', '-R', REPO, '--env', 'prod'], {}, WRITE_CMD],
    // issue / pr 评论、issue 创建与关闭、label
    ['issue comment --edit-last', ['issue', 'comment', '5', '-R', REPO, '--edit-last', '--body', 'x'], {}, WRITE_CMD],
    ['issue comment --delete-last', ['issue', 'comment', '5', '-R', REPO, '--delete-last'], {}, WRITE_CMD],
    ['issue comment --web', ['issue', 'comment', '5', '-R', REPO, '--web'], {}, WRITE_CMD],
    ['issue comment --editor', ['issue', 'comment', '5', '-R', REPO, '--editor'], {}, WRITE_CMD],
    ['issue comment --create-if-none', ['issue', 'comment', '5', '-R', REPO, '--create-if-none', '--body', 'x'], {}, WRITE_CMD],
    ['issue comment 号码是 URL', ['issue', 'comment', `https://github.com/${REPO}/issues/5`, '--body', 'x'], { env: { GH_REPO: REPO } }, WRITE_CMD],
    ['issue comment 号码非纯数字', ['issue', 'comment', '5abc', '-R', REPO, '--body', 'x'], {}, WRITE_CMD],
    ['issue comment 号码为 0', ['issue', 'comment', '0', '-R', REPO, '--body', 'x'], {}, WRITE_CMD],
    ['issue comment 号码带 #', ['issue', 'comment', '#5', '-R', REPO, '--body', 'x'], {}, WRITE_CMD],
    ['issue comment 没有号码', ['issue', 'comment', '-R', REPO, '--body', 'x'], {}, WRITE_CMD],
    ['issue comment 两个号码', ['issue', 'comment', '5', '6', '-R', REPO, '--body', 'x'], {}, WRITE_CMD],
    ['pr comment --edit-last', ['pr', 'comment', '5', '-R', REPO, '--edit-last', '--body', 'x'], {}, WRITE_CMD],
    ['pr comment --web', ['pr', 'comment', '5', '-R', REPO, '--web'], {}, WRITE_CMD],
    ['pr comment 分支名代替号码', ['pr', 'comment', 'feature-x', '-R', REPO, '--body', 'x'], {}, WRITE_CMD],
    ['issue create --assignee', ['issue', 'create', '-R', REPO, '--title', 't', '--assignee', 'x'], {}, WRITE_CMD],
    ['issue create --milestone', ['issue', 'create', '-R', REPO, '--title', 't', '--milestone', 'x'], {}, WRITE_CMD],
    ['issue create --project', ['issue', 'create', '-R', REPO, '--title', 't', '--project', 'x'], {}, WRITE_CMD],
    ['issue create --web', ['issue', 'create', '-R', REPO, '--web'], {}, WRITE_CMD],
    ['issue create --template', ['issue', 'create', '-R', REPO, '--template', 'bug'], {}, WRITE_CMD],
    ['issue create 带位置参数', ['issue', 'create', 'extra', '-R', REPO, '--title', 't'], {}, WRITE_CMD],
    ['issue close --duplicate-of', ['issue', 'close', '5', '-R', REPO, '--duplicate-of', '3'], {}, WRITE_CMD],
    ['issue close 没有号码', ['issue', 'close', '-R', REPO], {}, WRITE_CMD],
    ['label create 非受管标签', ['label', 'create', 'bug', '-R', REPO, '--color', 'ededed'], {}, WRITE_CMD],
    ['label create --force', ['label', 'create', 'review:merge-ready', '-R', REPO, '--force'], {}, WRITE_CMD],
    ['label edit 非受管标签', ['label', 'edit', 'bug', '-R', REPO, '--color', 'ededed'], {}, WRITE_CMD],
    ['label edit 改名', ['label', 'edit', 'status:ci-running', '-R', REPO, '--name', 'other'], {}, WRITE_CMD],
    ['label edit 改名（短选项）', ['label', 'edit', 'status:ci-running', '-R', REPO, '-n', 'other'], {}, WRITE_CMD],
    ['label edit 标签名大小写不对', ['label', 'edit', 'Review:Merge-Ready', '-R', REPO, '--color', 'ededed'], {}, WRITE_CMD],
    ['label create 旧标签 review-pr（不再受管）', ['label', 'create', 'review-pr', '-R', REPO, '--color', 'ededed'], {}, WRITE_CMD],
    ['label edit 旧标签 review-pr-signoff（不再受管）', ['label', 'edit', 'review-pr-signoff', '-R', REPO, '-c', 'ededed'], {}, WRITE_CMD],
    ['label create 受管标签但非白名单仓', ['label', 'create', 'review:merge-ready', '-R', 'xindong/mivo-canvas'], {}, WRITE_CMD],
    ['label create 受管标签没写 -R', ['label', 'create', 'review:merge-ready'], {}, WRITE_CMD],
    ['label create 多个名字', ['label', 'create', 'review:merge-ready', 'awaiting-discussion', '-R', REPO], {}, WRITE_CMD],
    ['label edit 没有名字', ['label', 'edit', '-R', REPO, '--color', 'ededed'], {}, WRITE_CMD],
    // 目标仓必须显式且在白名单
    ['issue comment 没写 -R（靠 cwd 推断）', ['issue', 'comment', '5', '--body', 'x'], {}, WRITE_CMD],
    ['issue comment 非白名单仓', ['issue', 'comment', '5', '-R', 'xindong/mivo-canvas', '--body', 'x'], {}, WRITE_CMD],
    ['issue comment GH_REPO 非白名单仓', ['issue', 'comment', '5', '--body', 'x'], { env: { GH_REPO: 'xindong/mivo-canvas' } }, WRITE_CMD],
    ['issue comment -R 重复', ['issue', 'comment', '5', '-R', REPO, '-R', REPO, '--body', 'x'], {}, WRITE_CMD],
    ['issue comment -R 带 host', ['issue', 'comment', '5', '-R', `github.example.com/${REPO}`, '--body', 'x'], {}, WRITE_CMD],
    ['issue comment 看不懂的选项', ['issue', 'comment', '5', '-R', REPO, '--body', 'x', '--frobnicate'], {}, WRITE_CMD],
    // gh api：APPROVE 评审（fields 与 --input），以及 event 的各种非法写法
    ['api reviews APPROVE（-f）', api('POST', 'pulls/5/reviews', '-f', 'event=APPROVE'), {}, WRITE_API],
    ['api reviews APPROVE（-F）', api('POST', 'pulls/5/reviews', '-F', 'event=APPROVE', '-f', 'body=x'), {}, WRITE_API],
    ['api reviews APPROVE（--input -）', api('POST', 'pulls/5/reviews', ...INPUT_STDIN), withBody({ event: 'APPROVE' }), WRITE_API],
    ['api reviews approve 小写（-f）', api('POST', 'pulls/5/reviews', '-f', 'event=approve'), {}, WRITE_API],
    ['api reviews approve 小写（--input -）', api('POST', 'pulls/5/reviews', ...INPUT_STDIN), withBody({ event: 'approve' }), WRITE_API],
    ['api reviews request_changes 小写', api('POST', 'pulls/5/reviews', '-f', 'event=request_changes'), {}, WRITE_API],
    ['api reviews 缺 event（-f）', api('POST', 'pulls/5/reviews', '-f', 'body=x'), {}, WRITE_API],
    ['api reviews 缺 event（--input -）', api('POST', 'pulls/5/reviews', ...INPUT_STDIN), withBody({ body: 'x' }), WRITE_API],
    ['api reviews 没有任何 body', api('POST', 'pulls/5/reviews'), {}, WRITE_API],
    ['api reviews event 带空格', api('POST', 'pulls/5/reviews', ...INPUT_STDIN), withBody({ event: 'COMMENT ' }), WRITE_API],
    ['api reviews event 是数字', api('POST', 'pulls/5/reviews', ...INPUT_STDIN), withBody({ event: 1 }), WRITE_API],
    ['api reviews event 是数组', api('POST', 'pulls/5/reviews', ...INPUT_STDIN), withBody({ event: ['COMMENT'] }), WRITE_API],
    ['api reviews PENDING（不带 event 的草稿评审也不放）', api('POST', 'pulls/5/reviews', ...INPUT_STDIN), withBody({ event: 'PENDING' }), WRITE_API],
    ['api reviews 重复 event（-f，后者是 APPROVE）', api('POST', 'pulls/5/reviews', '-f', 'event=COMMENT', '-f', 'event=APPROVE'), {}, WRITE_API],
    ['api reviews 重复 event（-f，前者是 APPROVE）', api('POST', 'pulls/5/reviews', '-f', 'event=APPROVE', '-f', 'event=COMMENT'), {}, WRITE_API],
    ['api reviews 重复 event（JSON，后者是 COMMENT）', api('POST', 'pulls/5/reviews', ...INPUT_STDIN), { stdinText: '{"event":"APPROVE","event":"COMMENT"}' }, WRITE_API],
    ['api reviews 重复 event（JSON，后者是 APPROVE）', api('POST', 'pulls/5/reviews', ...INPUT_STDIN), { stdinText: '{"event":"COMMENT","event":"APPROVE"}' }, WRITE_API],
    ['api reviews 重复 event（JSON，转义写法）', api('POST', 'pulls/5/reviews', ...INPUT_STDIN), { stdinText: '{"event":"APPROVE","\\u0065vent":"COMMENT"}' }, WRITE_API],
    ['api reviews 多余键', api('POST', 'pulls/5/reviews', ...INPUT_STDIN), withBody({ event: 'COMMENT', dismissal_message: 'x' }), WRITE_API],
    ['api reviews body 不是字符串', api('POST', 'pulls/5/reviews', ...INPUT_STDIN), withBody({ event: 'COMMENT', body: 1 }), WRITE_API],
    ['api reviews commit_id 不是字符串', api('POST', 'pulls/5/reviews', ...INPUT_STDIN), withBody({ event: 'COMMENT', commit_id: 1 }), WRITE_API],
    ['api reviews comments 不是数组', api('POST', 'pulls/5/reviews', ...INPUT_STDIN), withBody({ event: 'COMMENT', comments: 'x' }), WRITE_API],
    ['api reviews comments 在 -f 形式里', api('POST', 'pulls/5/reviews', '-f', 'event=COMMENT', '-f', 'comments[][path]=a'), {}, WRITE_API],
    ['api reviews -F 读文件', api('POST', 'pulls/5/reviews', '-f', 'event=COMMENT', '-F', 'body=@in.txt'), {}, WRITE_API],
    ['api reviews event 读文件', api('POST', 'pulls/5/reviews', '-F', 'event=@in.txt'), {}, WRITE_API],
    ['api reviews 字段没有 =', api('POST', 'pulls/5/reviews', '-f', 'event'), {}, WRITE_API],
    ['api reviews --input - 与 -f 混用', api('POST', 'pulls/5/reviews', ...INPUT_STDIN, '-f', 'event=COMMENT'), withBody({ event: 'COMMENT' }), WRITE_API],
    ['api reviews 两个 --input', api('POST', 'pulls/5/reviews', '--input', '-', '--input', '-'), withBody({ event: 'COMMENT' }), WRITE_API],
    ['api reviews --input - 但 stdin 没读到', api('POST', 'pulls/5/reviews', ...INPUT_STDIN), {}, WRITE_API],
    ['api reviews --input - 内容为空', api('POST', 'pulls/5/reviews', ...INPUT_STDIN), { stdinText: '' }, WRITE_API],
    ['api reviews --input - 不是 JSON', api('POST', 'pulls/5/reviews', ...INPUT_STDIN), { stdinText: 'event=COMMENT' }, WRITE_API],
    ['api reviews --input - JSON 数组', api('POST', 'pulls/5/reviews', ...INPUT_STDIN), { stdinText: '[{"event":"COMMENT"}]' }, WRITE_API],
    ['api reviews --input - JSON null', api('POST', 'pulls/5/reviews', ...INPUT_STDIN), { stdinText: 'null' }, WRITE_API],
    ['api reviews --input - 开头带 BOM', api('POST', 'pulls/5/reviews', ...INPUT_STDIN), { stdinText: '﻿{"event":"COMMENT"}' }, WRITE_API],
    ['api reviews --input 文件读不到', api('POST', 'pulls/5/reviews', '--input', 'gone.json'), { readFile: () => { throw new Error('ENOENT') } }, WRITE_API],
    ['api reviews --input 文件不是字符串', api('POST', 'pulls/5/reviews', '--input', 'x.json'), { readFile: () => 42 }, WRITE_API],
    // dismissals / labels / comments 的 body 形状
    ['api dismissals 缺 message（--input -）', api('PUT', 'pulls/5/reviews/9/dismissals', ...INPUT_STDIN), withBody({ event: 'DISMISS' }), WRITE_API],
    ['api dismissals message 不是字符串', api('PUT', 'pulls/5/reviews/9/dismissals', ...INPUT_STDIN), withBody({ message: 1 }), WRITE_API],
    ['api dismissals event 不是 DISMISS', api('PUT', 'pulls/5/reviews/9/dismissals', ...INPUT_STDIN), withBody({ message: 'm', event: 'APPROVE' }), WRITE_API],
    ['api dismissals 多余键', api('PUT', 'pulls/5/reviews/9/dismissals', ...INPUT_STDIN), withBody({ message: 'm', x: 1 }), WRITE_API],
    ['api dismissals 缺 message（-f）', api('PUT', 'pulls/5/reviews/9/dismissals', '-f', 'event=DISMISS'), {}, WRITE_API],
    ['api dismissals event 不是 DISMISS（-f）', api('PUT', 'pulls/5/reviews/9/dismissals', '-f', 'message=m', '-f', 'event=COMMENT'), {}, WRITE_API],
    ['api dismissals 重复 message', api('PUT', 'pulls/5/reviews/9/dismissals', '-f', 'message=a', '-f', 'message=b'), {}, WRITE_API],
    ['api dismissals 方法是 POST', api('POST', 'pulls/5/reviews/9/dismissals', '-f', 'message=m'), {}, WRITE_API],
    ['api dismissals 没有 body', api('PUT', 'pulls/5/reviews/9/dismissals'), {}, WRITE_API],
    ['api labels 空数组', api('POST', 'issues/5/labels', ...INPUT_STDIN), withBody([]), WRITE_API],
    ['api labels 含非字符串', api('POST', 'issues/5/labels', ...INPUT_STDIN), withBody(['a', 1]), WRITE_API],
    ['api labels 含空字符串', api('POST', 'issues/5/labels', ...INPUT_STDIN), withBody(['']), WRITE_API],
    ['api labels 对象多余键', api('POST', 'issues/5/labels', ...INPUT_STDIN), withBody({ labels: ['a'], x: 1 }), WRITE_API],
    ['api labels 对象里 labels 不是数组', api('POST', 'issues/5/labels', ...INPUT_STDIN), withBody({ labels: 'a' }), WRITE_API],
    ['api labels 对象里 labels 为空', api('POST', 'issues/5/labels', ...INPUT_STDIN), withBody({ labels: [] }), WRITE_API],
    ['api labels 错键（-f）', api('POST', 'issues/5/labels', '-f', 'labels=a'), {}, WRITE_API],
    ['api labels 空值（-f）', api('POST', 'issues/5/labels', '-f', 'labels[]='), {}, WRITE_API],
    ['api labels 没有 body', api('POST', 'issues/5/labels'), {}, WRITE_API],
    ['api labels 多余字段', api('POST', 'issues/5/labels', '-f', 'labels[]=a', '-f', 'x=y'), {}, WRITE_API],
    ['api DELETE label 带 --input', api('DELETE', 'issues/5/labels/review:merge-ready', ...INPUT_STDIN), withBody([]), WRITE_API],
    ['api DELETE label 带字段', api('DELETE', 'issues/5/labels/review:merge-ready', '-f', 'x=y'), {}, WRITE_API],
    ['api DELETE issues/<N>/labels（清空全部标签，不在白名单）', api('DELETE', 'issues/5/labels'), {}, WRITE_API],
    ['api DELETE issues/<N>/labels/<非受管标签>', api('DELETE', 'issues/5/labels/bug'), {}, WRITE_API],
    ['api DELETE issues/<N>/labels/<受管标签>/<多余段>', api('DELETE', 'issues/5/labels/review:merge-ready/x'), {}, WRITE_API],
    ['api DELETE 旧标签 review-pr（不再受管）', api('DELETE', 'issues/5/labels/review-pr'), {}, WRITE_API],
    ['api DELETE 旧标签 review-pr-signoff（不再受管）', api('DELETE', 'issues/5/labels/review-pr-signoff'), {}, WRITE_API],
    ['api DELETE 受管标签但非白名单仓', ['api', '--method', 'DELETE', 'repos/xindong/mivo-canvas/issues/5/labels/review:merge-ready'], {}, WRITE_API],
    ['api PUT issues/<N>/labels（整体替换，不在白名单）', api('PUT', 'issues/5/labels', '-f', 'labels[]=a'), {}, WRITE_API],
    ['api comments --input（不许）', api('POST', 'issues/5/comments', ...INPUT_STDIN), withBody({ body: 'x' }), WRITE_API],
    ['api comments 读文件', api('POST', 'issues/5/comments', '-F', 'body=@in.txt'), {}, WRITE_API],
    ['api comments 以 @ 开头', api('POST', 'issues/5/comments', '-f', 'body=@x'), {}, WRITE_API],
    ['api comments 多余字段', api('POST', 'issues/5/comments', '-f', 'body=x', '-f', 'extra=y'), {}, WRITE_API],
    ['api comments 重复 body', api('POST', 'issues/5/comments', '-f', 'body=a', '-f', 'body=b'), {}, WRITE_API],
    ['api comments 不是 body 键', api('POST', 'issues/5/comments', '-f', 'text=a'), {}, WRITE_API],
    ['api comments 没有字段', api('POST', 'issues/5/comments'), {}, WRITE_API],
    ['api run approve 带字段', api('POST', 'actions/runs/5/approve', '-f', 'x=y'), {}, WRITE_API],
    ['api run rerun 带 --input', api('POST', 'actions/runs/5/rerun', '--input', 'x.json'), {}, WRITE_API],
    // gh api：端点不在白名单
    ['api POST pulls/<N>/comments（行内评审评论）', api('POST', 'pulls/5/comments', '-f', 'body=x', '-f', 'path=a', '-f', 'commit_id=c'), {}, WRITE_API],
    ['api POST pulls/<N>/reviews/<id>/events', api('POST', 'pulls/5/reviews/9/events', '-f', 'event=APPROVE'), {}, WRITE_API],
    ['api POST pulls/<N>/reviews/<id>/comments', api('POST', 'pulls/5/reviews/9/comments', '-f', 'body=x'), {}, WRITE_API],
    ['api PUT pulls/<N>/merge', api('PUT', 'pulls/5/merge', '-f', 'merge_method=squash'), {}, WRITE_API],
    ['api PUT pulls/<N>/reviews/<id>', api('PUT', 'pulls/5/reviews/9', '-f', 'body=x'), {}, WRITE_API],
    ['api DELETE pulls/<N>/reviews/<id>', api('DELETE', 'pulls/5/reviews/9'), {}, WRITE_API],
    ['api POST actions/runs/<id>/cancel（API 形式不在白名单）', api('POST', 'actions/runs/5/cancel'), {}, WRITE_API],
    ['api POST actions/runs/<id>/rerun-failed-jobs', api('POST', 'actions/runs/5/rerun-failed-jobs'), {}, WRITE_API],
    ['api DELETE actions/runs/<id>', api('DELETE', 'actions/runs/5'), {}, WRITE_API],
    ['api POST actions/workflows/<id>/dispatches', api('POST', 'actions/workflows/review-pr.yml/dispatches', '-f', 'ref=main'), {}, WRITE_API],
    ['api POST actions/workflows/<id>/disable', api('PUT', 'actions/workflows/review-pr.yml/disable'), {}, WRITE_API],
    ['api POST actions/variables', api('POST', 'actions/variables', '-f', 'name=MIVO_REVIEW_KEY_STATUS', '-f', 'value=x'), {}, WRITE_API],
    ['api PATCH actions/variables/<name>', api('PATCH', 'actions/variables/MIVO_REVIEW_KEY_STATUS', '-f', 'value=x'), {}, WRITE_API],
    ['api PUT actions/secrets/<name>', api('PUT', 'actions/secrets/X', '-f', 'encrypted_value=x'), {}, WRITE_API],
    ['api POST issues（创建）', api('POST', 'issues', '-f', 'title=x'), {}, WRITE_API],
    ['api PATCH issues/<N>', api('PATCH', 'issues/5', '-f', 'state=closed'), {}, WRITE_API],
    ['api POST labels（仓库标签）', api('POST', 'labels', '-f', 'name=x'), {}, WRITE_API],
    ['api POST releases', api('POST', 'releases', '-f', 'tag_name=v1'), {}, WRITE_API],
    ['api POST git/refs', api('POST', 'git/refs', '-f', 'ref=refs/heads/x', '-f', 'sha=abc'), {}, WRITE_API],
    ['api DELETE 仓库本身', ['api', '--method', 'DELETE', `repos/${REPO}`], {}, WRITE_API],
    ['api PUT collaborators', api('PUT', 'collaborators/x', '-f', 'permission=admin'), {}, WRITE_API],
    // 号码与路径形状
    ['api 号码是小数', api('POST', 'pulls/1.5/reviews', '-f', 'event=COMMENT'), {}, WRITE_API],
    ['api 号码带前导零', api('POST', 'pulls/05/reviews', '-f', 'event=COMMENT'), {}, WRITE_API],
    ['api 号码为 0', api('POST', 'pulls/0/reviews', '-f', 'event=COMMENT'), {}, WRITE_API],
    ['api 号码是负数', api('POST', 'pulls/-1/reviews', '-f', 'event=COMMENT'), {}, WRITE_API],
    ['api 号码是字母', api('POST', 'issues/abc/comments', '-f', 'body=x'), {}, WRITE_API],
    ['api review id 不是数字', api('PUT', 'pulls/5/reviews/x/dismissals', '-f', 'message=m'), {}, WRITE_API],
    ['api 多一段', api('POST', 'issues/5/comments/extra', '-f', 'body=x'), {}, WRITE_API],
    ['api 路径带查询串', api('POST', 'issues/5/comments?x=1', '-f', 'body=x'), {}, WRITE_API],
    ['api 路径带 %2F', ['api', '--method', 'POST', `repos/${REPO}/issues%2F5/comments`, '-f', 'body=x'], {}, WRITE_API],
    ['api 路径带占位符', ['api', '--method', 'POST', 'repos/{owner}/{repo}/issues/5/comments', '-f', 'body=x'], {}, WRITE_API],
    ['api 路径带 ..', ['api', '--method', 'POST', `repos/${REPO}/issues/../issues/5/comments`, '-f', 'body=x'], {}, WRITE_API],
    ['api 路径带片段', ['api', '--method', 'POST', `repos/${REPO}/issues/5/comments#x`, '-f', 'body=x'], {}, 'user:unsafe_path'],
    ['api 非白名单仓', ['api', '--method', 'POST', 'repos/xindong/mivo-canvas/issues/5/comments', '-f', 'body=x'], {}, WRITE_API],
    ['api 用户端点', ['api', '--method', 'POST', 'user/repos', '-f', 'name=x'], {}, WRITE_API],
    ['api 组织端点', ['api', '--method', 'POST', 'orgs/xindong/repos', '-f', 'name=x'], {}, WRITE_API],
    ['api 没有显式方法（-f 隐含 POST）', ['api', `repos/${REPO}/issues/5/comments`, '-f', 'body=x'], {}, 'user:fields_without_get'],
    ['api 没有显式方法（--input 隐含 POST）', ['api', `repos/${REPO}/pulls/5/reviews`, ...INPUT_STDIN], withBody({ event: 'COMMENT' }), 'user:fields_without_get'],
    // gh api 的选项
    ['api --paginate', api('POST', 'issues/5/comments', '-f', 'body=x', '--paginate'), {}, WRITE_API],
    ['api --slurp', api('POST', 'issues/5/comments', '-f', 'body=x', '--slurp'), {}, WRITE_API],
    ['api --cache', api('POST', 'issues/5/comments', '-f', 'body=x', '--cache', '1h'), {}, WRITE_API],
    ['api --preview', api('POST', 'issues/5/comments', '-f', 'body=x', '--preview', 'x'), {}, WRITE_API],
    ['api 自定义头（方法覆盖）', api('POST', 'issues/5/comments', '-f', 'body=x', '-H', 'X-HTTP-Method-Override: DELETE'), {}, 'user:custom_header'],
    ['api 其它主机', api('POST', 'issues/5/comments', '-f', 'body=x', '--hostname', 'github.example.com'), {}, 'user:not_github_host'],
    ['api --verbose', api('POST', 'issues/5/comments', '-f', 'body=x', '--verbose'), {}, 'user:debug_output'],
    ['api 看不懂的选项', api('POST', 'issues/5/comments', '-f', 'body=x', '--frobnicate'), {}, 'user:unsupported_flag'],
    ['api 评论正文含 @me', api('POST', 'issues/5/comments', '-f', 'body=ping @me'), {}, 'user:at_me'],
    // GraphQL：任何 mutation 都不放，含 resolveReviewThread 和 GraphQL 形式的评审
    ['graphql resolveReviewThread', gqlFields('mutation{resolveReviewThread(input:{threadId:"x"}){thread{id}}}'), {}, 'user:graphql_mutation'],
    ['graphql addPullRequestReview APPROVE', gqlFields('mutation{addPullRequestReview(input:{pullRequestId:"x",event:APPROVE}){pullRequestReview{id}}}'), {}, 'user:graphql_mutation'],
    ['graphql addPullRequestReview COMMENT', gqlFields('mutation{addPullRequestReview(input:{pullRequestId:"x",event:COMMENT}){pullRequestReview{id}}}'), {}, 'user:graphql_mutation'],
    ['graphql submitPullRequestReview', gqlFields('mutation{submitPullRequestReview(input:{pullRequestReviewId:"x",event:APPROVE}){pullRequestReview{id}}}'), {}, 'user:graphql_mutation'],
    ['graphql addComment', gqlFields('mutation{addComment(input:{subjectId:"x",body:"y"}){clientMutationId}}'), {}, 'user:graphql_mutation'],
    ['graphql mutation 经 --input -', ['api', 'graphql', ...INPUT_STDIN], withBody({ query: 'mutation{resolveReviewThread(input:{threadId:"x"}){thread{id}}}' }), 'user:graphql_mutation'],
    // 环境
    ['GH_HOST 不是 github.com', ['issue', 'comment', '5', '-R', REPO, '--body', 'x'], { env: { GH_HOST: 'github.example.com' } }, 'user:not_github_host'],
    ['GH_DEBUG', ['issue', 'comment', '5', '-R', REPO, '--body', 'x'], { env: { GH_DEBUG: 'api' } }, 'user:debug_output'],
    ['终端里直接敲', ['issue', 'comment', '5', '-R', REPO, '--body', 'x'], { stdoutIsTTY: true }, 'user:interactive'],
    ['评论正文含 @me', ['issue', 'comment', '5', '-R', REPO, '--body', 'ping @me'], {}, 'user:at_me'],
    ['--help', ['issue', 'comment', '--help'], {}, 'user:help'],
  ]

  test.each(NEVER)('%s', (_title, argv, extra, expected) => {
    expect(runW(argv, extra)).toBe(expected)
  })

  test('没有一条会被判成 app 或 app-write', () => {
    for (const [title, argv, extra] of NEVER) {
      expect([title, decideW(argv, extra).route]).toEqual([title, 'user'])
    }
  })
})

// 前置审查真实会写的标签，逐个写死在这里，不从 classify.mjs 反射：实现错了，测试不能跟着一起错。
// 来源：Review-PR 提交 12f726fbd（PraiseZhu/Review-PR，文件:行均指该提交）。
//   review:merge-ready  mivo/prereview/round.mjs:31 MERGE_READY_LABEL；删除调用 round.mjs:531、:1303
//   awaiting-discussion review-pr/scripts/lib.mjs:2046 SIGNOFF_LABEL_DEFAULT；review-pr/config/pr-rules.json:103 同名
//   status:*（9 个）    mivo/lib/gates.mjs:472-473 STATUS_LABELS；展示名 review-pr/scripts/lib.mjs:2983 DISPLAY_LABELS 的 :2988-2996
//   touches:*（10 个）  review-pr/scripts/lib.mjs:2983 DISPLAY_LABELS 的 :3000-3009
//   写入方式            review-pr/scripts/lib.mjs:2904、:3245 label create；:3254 label edit；:2871 ghIssueLabel 的 DELETE issues/<N>/labels/<名>
const PRE_REVIEW_MANAGED_LABELS = [
  'review:merge-ready', 'awaiting-discussion',
  'status:awaiting-author', 'status:conflict', 'status:ci-failed',
  'status:threads-open', 'status:blocked-by-pr', 'status:needs-human',
  'status:auto-fixing', 'status:awaiting-bot-review', 'status:ci-running',
  'touches:security', 'touches:plugin-base', 'touches:cold-update',
  'touches:redline', 'touches:core', 'touches:product-ui',
  'touches:rules', 'touches:new-dependency', 'touches:docs-only',
  'touches:large-diff',
]
// 旧门禁标签（Review-PR 迁移时还在清理）：review-pr/scripts/lib.mjs:2048 LEGACY_MAINTAINER_DISCUSSION_LABEL、:2050 LEGACY_MAINTAINER_APPROVAL_LABEL、
// :2052 LEGACY_SIGNOFF_LABEL（'need-whitelist'）、:2852-2857 LEGACY_GATE_LABELS（need-whitelist: 后接 6 个）；清除入口 :2931 removeLegacyGateLabels → :2871 ghIssueLabel。
// 只许删：建、改、加都判 user。
const LEGACY_GATE_LABELS = [
  'awaiting-maintainer-discussion', 'needs-maintainer-approval', 'need-whitelist',
  'need-whitelist:product', 'need-whitelist:arch', 'need-whitelist:security',
  'need-whitelist:cold', 'need-whitelist:coldupdate', 'need-whitelist:rules',
]
const APP_WRITE_ISSUES = { route: 'app-write', category: 'issues' }
const pick = ({ route, category }) => ({ route, category })
const deleteLabel = (name) => api('DELETE', `issues/5/labels/${name}`)
const createLabel = (name) => ['label', 'create', name, '-R', REPO]
const editLabel = (name) => ['label', 'edit', name, '-R', REPO]

describe('routes.writes：受管标签名单（前置审查真实写到的标签）', () => {
  test('名单本身的数量没丢（2 个精确名 + 9 个 status + 10 个 touches；旧门禁 9 个）', () => {
    expect(PRE_REVIEW_MANAGED_LABELS).toHaveLength(2 + 9 + 10)
    expect(new Set(PRE_REVIEW_MANAGED_LABELS).size).toBe(PRE_REVIEW_MANAGED_LABELS.length)
    expect(LEGACY_GATE_LABELS).toHaveLength(9)
  })

  describe.each(PRE_REVIEW_MANAGED_LABELS)('%s', (name) => {
    test('label create → app-write issues', () => {
      expect(pick(decideW(createLabel(name)))).toEqual(APP_WRITE_ISSUES)
      expect(decideW(createLabel(name)).reason).toBe('label_create')
    })
    test('label edit → app-write issues', () => {
      expect(pick(decideW(editLabel(name)))).toEqual(APP_WRITE_ISSUES)
      expect(decideW(editLabel(name)).reason).toBe('label_edit')
    })
    test('DELETE issues/<N>/labels/<名> → app-write issues（原样冒号与 %3A、%3a 编码都认）', () => {
      for (const path of [name, encodeURIComponent(name), encodeURIComponent(name).replaceAll('%3A', '%3a')]) {
        expect([path, pick(decideW(deleteLabel(path)))]).toEqual([path, APP_WRITE_ISSUES])
        expect(decideW(deleteLabel(path)).reason).toBe('issue_label_remove')
      }
    })
    test('POST 加标签（-f / --input 数组 / --input {labels}）→ app-write issues：与 #1752 一致', () => {
      expect(pick(decideW(api('POST', 'issues/5/labels', '-f', `labels[]=${name}`)))).toEqual(APP_WRITE_ISSUES)
      expect(pick(decideW(api('POST', 'issues/5/labels', ...INPUT_STDIN), withBody([name])))).toEqual(APP_WRITE_ISSUES)
      expect(pick(decideW(api('POST', 'issues/5/labels', ...INPUT_STDIN), withBody({ labels: [name] })))).toEqual(APP_WRITE_ISSUES)
    })
    test('routes.writes 关着 / 不是布尔 true → user（创建改用 write_command，删除用 write_method）', () => {
      for (const routes of [undefined, {}, { writes: false }, { writes: 'true' }, { writes: 1 }]) {
        expect([routes, run(createLabel(name), { routes })]).toEqual([routes, 'user:write_command'])
        expect([routes, run(editLabel(name), { routes })]).toEqual([routes, 'user:write_command'])
        expect([routes, run(deleteLabel(name), { routes })]).toEqual([routes, 'user:write_method'])
      }
    })
    test('非白名单仓 → user', () => {
      expect(run(['label', 'create', name, '-R', 'xindong/mivo-canvas'], WRITES)).toBe('user:write_command')
      expect(run(['label', 'edit', name, '-R', 'xindong/mivo-canvas'], WRITES)).toBe('user:write_command')
      expect(run(['api', '--method', 'DELETE', `repos/xindong/mivo-canvas/issues/5/labels/${name}`], WRITES)).toBe('user:write_method')
    })
  })

  describe.each(LEGACY_GATE_LABELS)('旧门禁标签 %s：只许删', (name) => {
    test('DELETE → app-write issues（原样与 %3A 编码）', () => {
      for (const path of [name, encodeURIComponent(name)]) {
        expect([path, pick(decideW(deleteLabel(path)))]).toEqual([path, APP_WRITE_ISSUES])
        expect(decideW(deleteLabel(path)).reason).toBe('issue_label_remove')
      }
    })
    test('label create / label edit → user', () => {
      expect(runW(createLabel(name))).toBe('user:write_command')
      expect(runW(editLabel(name))).toBe('user:write_command')
    })
    test('POST 加标签（-f / --input 数组 / --input {labels} / 混着普通标签）→ user', () => {
      expect(runW(api('POST', 'issues/5/labels', '-f', `labels[]=${name}`))).toBe('user:write_method')
      expect(runW(api('POST', 'issues/5/labels', '-f', 'labels[]=bug', '-f', `labels[]=${name}`))).toBe('user:write_method')
      expect(runW(api('POST', 'issues/5/labels', ...INPUT_STDIN), withBody([name]))).toBe('user:write_method')
      expect(runW(api('POST', 'issues/5/labels', ...INPUT_STDIN), withBody({ labels: [name] }))).toBe('user:write_method')
      expect(runW(api('POST', 'issues/5/labels', ...INPUT_STDIN), withBody(['bug', name]))).toBe('user:write_method')
      expect(runW(api('POST', 'issues/5/labels', ...INPUT_STDIN), withBody({ labels: [name, 'status:ci-running'] }))).toBe('user:write_method')
    })
    test('routes.writes 关着 → DELETE 也是 user', () => {
      for (const routes of [undefined, {}, { writes: false }, { writes: 'true' }]) {
        expect([routes, run(deleteLabel(name), { routes })]).toEqual([routes, 'user:write_method'])
      }
    })
    test('非白名单仓的 DELETE → user', () => {
      expect(run(['api', '--method', 'DELETE', `repos/xindong/mivo-canvas/issues/5/labels/${name}`], WRITES)).toBe('user:write_method')
    })
  })

  test('旧门禁标签的黑名单不分大小写、不看空白：Need-Whitelist、带空格的写法也挡（GitHub 按不区分大小写的名字找标签）', () => {
    for (const name of ['Need-Whitelist', 'NEED-WHITELIST', 'Need-Whitelist:Product', 'need-whitelist:', 'need-whitelist:a_b', ' need-whitelist', 'Awaiting-Maintainer-Discussion', 'NEEDS-MAINTAINER-APPROVAL']) {
      expect([name, runW(api('POST', 'issues/5/labels', '-f', `labels[]=${name}`))]).toEqual([name, 'user:write_method'])
      expect([name, runW(api('POST', 'issues/5/labels', ...INPUT_STDIN), withBody([name]))]).toEqual([name, 'user:write_method'])
    }
  })

  test('POST 加标签对非旧门禁标签保持 #1752 的放行范围：受管、旧的 review-pr、人工标签、前缀相近的名字', () => {
    for (const name of ['review:merge-ready', 'status:ci-running', 'review-pr', 'review-pr-signoff', 'bug', 'automerge:circuit-open', 'need-whitelist-x', 'needs-whitelist', 'awaiting-maintainer-discussion-x']) {
      expect([name, runW(api('POST', 'issues/5/labels', '-f', `labels[]=${name}`))]).toEqual([name, 'app-write:issue_labels_add'])
      expect([name, runW(api('POST', 'issues/5/labels', ...INPUT_STDIN), withBody([name]))]).toEqual([name, 'app-write:issue_labels_add'])
    }
  })

  // 标签名形状不对：create / edit / DELETE 一律 user。DELETE 同时测原样路径和 encodeURIComponent 后的路径。
  const BAD_LABEL_NAMES = [
    // 清空 / 缺名 / 只有前缀
    ['空名', ''],
    ['只有 status:', 'status:'], ['只有 touches:', 'touches:'], ['只有前缀 need-whitelist:', 'need-whitelist:'],
    ['没有冒号 status', 'status'], ['没有冒号 touches', 'touches'],
    // 前缀后字符集：大写、下划线、点、空格、通配、百分号、斜杠、非 ASCII、再来一个冒号
    ['后缀含大写', 'status:CI'], ['后缀含下划线', 'status:ci_running'], ['后缀含点', 'touches:a.b'], ['后缀含空格', 'status:a b'],
    ['后缀是 *', 'status:*'], ['后缀含 *', 'touches:core*'], ['后缀含 %', 'status:a%b'], ['后缀含斜杠', 'status:a/b'],
    ['后缀是 ..', 'status:..'], ['后缀是 .', 'touches:.'], ['后缀非 ASCII', 'status:中文'], ['后缀再含冒号', 'status:a:b'], ['双冒号', 'status::x'],
    ['后缀以换行结尾', 'status:ci\n'], ['后缀含 ?', 'status:a?b'], ['后缀含 #', 'status:a#b'],
    ['旧门禁后缀含大写', 'need-whitelist:Product'], ['旧门禁后缀含下划线', 'need-whitelist:a_b'], ['旧门禁后缀通配', 'need-whitelist:*'],
    // 大小写
    ['前缀首字母大写 Status:', 'Status:x'], ['前缀全大写 STATUS:', 'STATUS:x'], ['前缀混写 TouchEs:', 'TouchEs:x'],
    ['精确名大写 Review:Merge-Ready', 'Review:Merge-Ready'], ['精确名大写 Awaiting-Discussion', 'Awaiting-Discussion'],
    ['旧门禁大写 Need-Whitelist', 'Need-Whitelist'], ['旧门禁大写 Awaiting-Maintainer-Discussion', 'Awaiting-Maintainer-Discussion'],
    // 前后空白、多余字符、前缀相近
    ['前导空格', ' awaiting-discussion'], ['尾随空格', 'awaiting-discussion '], ['精确名后多一截', 'awaiting-discussion-x'],
    ['精确名前多一截', 'x-awaiting-discussion'], ['精确名后多一截 review:merge-ready-x', 'review:merge-ready-x'],
    ['前缀前多一截', 'xstatus:x'], ['review: 前缀不是受管前缀', 'review:x'], ['automerge: 前缀', 'automerge:circuit-open'],
    ['needs-whitelist（多一个 s）', 'needs-whitelist'], ['need-whitelist-x（连字符不是冒号）', 'need-whitelist-x'],
    ['旧门禁精确名后多一截', 'needs-maintainer-approval-x'],
    // 其它标签
    ['旧标签 review-pr', 'review-pr'], ['旧标签 review-pr-signoff', 'review-pr-signoff'], ['人工标签 bug', 'bug'],
  ]

  describe.each(BAD_LABEL_NAMES)('形状不对：%s', (_title, name) => {
    test('label create / label edit → user', () => {
      expect(runW(createLabel(name))).toBe('user:write_command')
      expect(runW(editLabel(name))).toBe('user:write_command')
    })
    test('DELETE（原样路径、encodeURIComponent 后的路径）→ user', () => {
      // 含 `#` 的原样路径在更早处被判成 unsafe_path，原因不同但同样是 user，所以这里只比路由。
      expect(decideW(deleteLabel(name)).route).toBe('user')
      expect(runW(deleteLabel(encodeURIComponent(name)))).toBe('user:write_method')
    })
  })

  test('DELETE 路径形状：清空全部标签、缺名、多余段、带 body / 字段 → user；%2F 仍是 unsafe/user', () => {
    expect(runW(api('DELETE', 'issues/5/labels'))).toBe('user:write_method')
    expect(runW(api('DELETE', 'issues/5/labels/'))).toBe('user:write_method')
    expect(runW(api('DELETE', 'issues/5/labels/status:ci-running/x'))).toBe('user:write_method')
    expect(runW(api('DELETE', 'issues/5/labels/status:ci-running/'))).toBe('user:write_method')
    expect(runW(api('DELETE', 'issues/5/labels/status%3Aci-running%2Fx'))).toBe('user:write_method')
    expect(runW(api('DELETE', 'issues/5/labels/status%2Fci-running'))).toBe('user:write_method')
    expect(runW(api('DELETE', 'issues/5/labels/%2E%2E'))).toBe('user:write_method')
    expect(runW(api('DELETE', 'issues/5/labels/status:ci-running?x=1'))).toBe('user:write_method')
    expect(runW(api('DELETE', 'issues/5/labels/status:ci-running#x'))).toBe('user:unsafe_path')
    expect(runW(api('DELETE', 'issues/5/labels/status:ci-running', '-f', 'x=y'))).toBe('user:write_method')
    expect(runW(api('DELETE', 'issues/5/labels/status:ci-running', ...INPUT_STDIN), withBody([]))).toBe('user:write_method')
    expect(runW(api('DELETE', 'issues/abc/labels/status:ci-running'))).toBe('user:write_method')
    expect(runW(api('DELETE', 'issues/5.5/labels/status:ci-running'))).toBe('user:write_method')
    // 对照：同样的形状、受管标签、纯数字号码，放行
    expect(runW(api('DELETE', 'issues/5/labels/status:ci-running'))).toBe('app-write:issue_label_remove')
  })

  test('仓库名与端点仍不分大小写；只有标签名区分大小写', () => {
    expect(run(['api', '--method', 'DELETE', 'repos/XINDONG/Mivo-Canvas-Plugin/Issues/5/Labels/status:ci-running'], WRITES)).toBe('app-write:issue_label_remove')
    expect(run(['api', '--method', 'DELETE', 'repos/XINDONG/Mivo-Canvas-Plugin/issues/5/labels/Status:ci-running'], WRITES)).toBe('user:write_method')
  })

  test('label create / edit 的选项约束对新名字照旧：--force、改名、位置参数数量', () => {
    for (const name of ['review:merge-ready', 'touches:docs-only']) {
      expect(runW(['label', 'create', name, '-R', REPO, '--force'])).toBe('user:write_command')
      expect(runW(['label', 'edit', name, '-R', REPO, '--name', 'other'])).toBe('user:write_command')
      expect(runW(['label', 'edit', name, '-R', REPO, '-n', 'other'])).toBe('user:write_command')
      expect(runW(['label', 'edit', '-R', REPO, '--color', 'ededed'])).toBe('user:write_command')
      expect(runW(['label', 'create', name, 'bug', '-R', REPO])).toBe('user:write_command')
      expect(runW(['label', 'create', name, '-R', REPO, '--color', 'ededed', '--description', 'x'])).toBe('app-write:label_create')
      expect(runW(['label', 'edit', name, '-R', REPO, '-c', 'ededed', '-d', 'x'])).toBe('app-write:label_edit')
    }
  })

  test('needsStdin：DELETE 标签没有 body，不读 stdin；POST 加标签（含旧门禁名）仍要先读 stdin 才能分类', () => {
    expect(needsStdin(api('DELETE', 'issues/5/labels/status%3Aci-running', ...INPUT_STDIN), { writes: true })).toBe(false)
    expect(needsStdin(api('DELETE', 'issues/5/labels/need-whitelist:product', ...INPUT_STDIN), { writes: true })).toBe(false)
    expect(needsStdin(api('POST', 'issues/5/labels', ...INPUT_STDIN), { writes: true })).toBe(true)
  })
})

describe('routes.writes：--input 的 JSON 重复键检查', () => {
  const reviewsFrom = (text) => runW(api('POST', 'pulls/5/reviews', ...INPUT_STDIN), { stdinText: text })
  test('同一个对象里重复键 → user；不同对象里同名键不算重复', () => {
    expect(reviewsFrom('{"event":"COMMENT","body":"a"}')).toBe('app-write:pr_review_api')
    expect(reviewsFrom('{"event":"COMMENT","comments":[{"path":"a","body":"x"},{"path":"b","body":"y"}]}')).toBe('app-write:pr_review_api')
    expect(reviewsFrom('{"event":"COMMENT","comments":[{"path":"a","path":"b"}]}')).toBe('user:write_method')
    expect(reviewsFrom('{"event":"COMMENT","body":"a","body":"b"}')).toBe('user:write_method')
    expect(reviewsFrom('{"event":"COMMENT","body":"event\\"event","commit_id":"{\\"x\\":1}"}')).toBe('app-write:pr_review_api')
  })
})

describe('needsStdin：写开关开着时，白名单里 --input - 带 JSON 的写端点也要先读 stdin', () => {
  test.each([
    ['POST pulls/<N>/reviews', api('POST', 'pulls/5/reviews', ...INPUT_STDIN), true],
    ['PUT dismissals', api('PUT', 'pulls/5/reviews/9/dismissals', ...INPUT_STDIN), true],
    ['POST issues/<N>/labels', api('POST', 'issues/5/labels', ...INPUT_STDIN), true],
    ['-X 与大小写不敏感的方法', ['api', '-X', 'post', `repos/${REPO}/pulls/5/reviews`, '--input', '-'], true],
    ['issues/<N>/comments 不接受 --input', api('POST', 'issues/5/comments', ...INPUT_STDIN), false],
    ['DELETE label 没有 body', api('DELETE', 'issues/5/labels/review:merge-ready', ...INPUT_STDIN), false],
    ['--input 读文件', api('POST', 'pulls/5/reviews', '--input', 'body.json'), false],
    ['没有显式方法', ['api', `repos/${REPO}/pulls/5/reviews`, ...INPUT_STDIN], false],
    ['不在白名单的端点', api('PUT', 'pulls/5/merge', ...INPUT_STDIN), false],
    ['带查询串', api('POST', 'pulls/5/reviews?x=1', ...INPUT_STDIN), false],
    ['号码不是纯数字', api('POST', 'pulls/5.5/reviews', ...INPUT_STDIN), false],
    ['help 不读 stdin', api('POST', 'pulls/5/reviews', ...INPUT_STDIN, '--help'), false],
    ['不是 api', ['pr', 'comment', '5', '-R', REPO, '--body-file', '-'], false],
  ])('%s → writes 开时 %s', (_title, argv, expected) => {
    expect(needsStdin(argv, { writes: true })).toBe(expected)
  })

  test('writes 关着（省略或 false）时，所有写端点都不读 stdin：与原来一致', () => {
    for (const argv of [
      api('POST', 'pulls/5/reviews', ...INPUT_STDIN),
      api('PUT', 'pulls/5/reviews/9/dismissals', ...INPUT_STDIN),
      api('POST', 'issues/5/labels', ...INPUT_STDIN),
    ]) {
      expect(needsStdin(argv)).toBe(false)
      expect(needsStdin(argv, {})).toBe(false)
      expect(needsStdin(argv, { writes: false })).toBe(false)
    }
  })

  test('GraphQL 读 stdin 的判断不受 writes 影响', () => {
    expect(needsStdin(['api', 'graphql', ...INPUT_STDIN])).toBe(true)
    expect(needsStdin(['api', 'graphql', ...INPUT_STDIN], { writes: true })).toBe(true)
    expect(needsStdin(['api', 'graphql', '-f', 'query={x}'], { writes: true })).toBe(false)
  })
})
