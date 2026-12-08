<!-- Source: xindong/mivo-canvas-plugin@9cd49f5ad746753c1bcbd97562ce3c749cdd7ed5:scripts/ops/gh-app-router/README.md -->
# gh-app-router：gh 读请求分流包装器

放在 Mini 上，用来替换 `gh`。把「纯读、不依赖身份、目标仓在白名单」的请求改用 GitHub App 安装令牌，其余一律用 PraiseZhu 本机 `gh` 登录。

**为什么做**：PraiseZhu 每小时的 GitHub 额度（尤其是 GraphQL）会被前置审查、巡检、issue 评估的读请求打空。GitHub App 安装令牌有独立额度，读请求挪过去就不再消耗 PraiseZhu 的额度。

**写请求**：默认也全走 PraiseZhu。`config.json` 的 `routes.writes` 打开后，白名单内的少数写（触发 `review-pr.yml`、改心跳变量、发评论 / 标签等）改用 App 写令牌，见「routes.writes：App 写」。

**范围**：只交付本目录。不改 Review-PR、`~/mivo-prereview`、巡检、issue-agent 的代码或 `runtime.json`，不改 plist，不部署（部署与接入步骤见下，由维护者在 Mini 上执行）。

## 怎么分流

默认走 PraiseZhu。只有下面三条同时成立才走 App：

1. 请求是只读的；
2. 请求的结果不随调用者身份变化；
3. 目标仓在本 App 的 `repos` 白名单里。

读令牌只按只读权限申请（`tokenPermissions` 里写 `write` 会被拒绝），所以万一分类出错，读路径的 App 也写不进去。写令牌是另一张、另一套缓存，只在 `routes.writes` 打开后才会申请，且只含对应类别要的 `write`（`issues` 类是 `issues` + `pull_requests` 两项，其它类别各一项），见「routes.writes：App 写」。调用方带进来的 `GH_TOKEN` / `GITHUB_TOKEN` 一律被忽略。

| 请求 | 走哪边 |
|---|---|
| `gh api` GET（含 `--include`、`--paginate`、`--slurp`、`-q`），路径是白名单仓下的 `pulls`、`issues`、`actions/runs|jobs|artifacts|variables|workflows`、`contents`、`commits`、`check-runs`、`statuses` 等 | App |
| `gh api graphql`：顶层只查白名单 `repository(owner:…, name:…)`，且不含跨仓选择字段（可带别名、片段） | App |
| `gh api graphql`：根字段只有 `node(id:…)` / `nodes(ids:…)`（可与白名单仓的 `repository`、`__typename` 混用），且不含跨仓选择字段 | App |
| `gh pr view|list|diff|checks`、`gh issue view|list`、`gh run view|list|download`、`gh variable get|list`、`gh label list`，带 `-R` 指向白名单仓（`pr/issue view|list`、`label list` 还必须带 `--json`；`--json` 可重复，任一值含 `reviewRequests`、`projectCards`、`projectItems`、`headRepository`、`headRepositoryOwner`、`mergeStateStatus` 的走 PraiseZhu，没有开关能改这一点；`label list` 的 `--json` 字段只能是 `name`、`color`、`description`、`id`，别的字段走 PraiseZhu）。`pr/issue/run/variable` 的 `ls` 是 `list` 的短别名，按 `list` 同判（分流、只读资格都一样）；`label ls` 不在放行范围 | App |
| `gh api` GET `repos/<o>/<r>/collaborators/<login>/permission`（`<login>` 须是合法 GitHub 用户名）、`repos/<o>/<r>/rules/branches/<ref>`：只要 Metadata 读，结果与调用者身份无关，段数必须恰好（`collaborators` 列表、`permission` 之后再有子路径都不算），不需要开关 | App |
| `gh api` GET，分支名里的 `/` 写成 `%2F`：只在 `commits/<ref>`、`rules/branches/<ref>`、`branches/<ref>` 的**最后一段**认，且 `%2F` 分开的每一段都不能为空、不能是 `.` / `..`（`branches/<ref>` 本身仍不放行，见下） | 按所在端点判（`commits/<ref>`、`rules/branches/<ref>` 走 App） |
| 开关打开才放行（见下面「routes 开关」）：`routes.adminRead`、`routes.secretsRead` 各管一组端点（`rulesets/<id>` 单个规则集不在其中，始终走 PraiseZhu） | 开关关着 PraiseZhu，打开 App |
| `-f/-F/--input` 且没显式写 `GET`；`--method POST|PATCH|PUT|DELETE` | PraiseZhu（`routes.writes` 打开后，白名单内显式写了方法的写除外，见「routes.writes：App 写」） |
| GraphQL 含 `mutation`、`subscription`、`viewer*`、`mergeStateStatus`（按调用者算，任何开关都不放行）、`@me`、敏感词，根字段不在 `repository` / `node` / `nodes` / `__typename` 之内，或嵌套含 `repositories`、`forks`、`parent`、`templateRepository`、`headRepository`、`baseRepository`、嵌套 `repository` | PraiseZhu |
| `node` / `nodes` 查询里出现仓库对象以外的类型条件（`on Organization` / `User` / `RepositoryOwner` 等）或按可见性变化的连接（`organizations`、`starredRepositories`、`contributionsCollection` 等） | PraiseZhu（`graphql_node_identity`） |
| `gh api user`、裸 `repos/<o>/<r>`（返回里有随调用者变化的 `permissions`）、单个 PR 对象 `repos/<o>/<r>/pulls/<号>`（返回里的 `mergeable_state` 按调用者算，只读 App 看到的会是 `blocked` 而 GitHub 照样返回 200、不触发回落；列表和 `files` / `commits` / `reviews` 等子资源仍走 App；任何开关都不改变这一条）、`rate_limit`、`search`、`notifications`、`orgs/*` | PraiseZhu |
| 路径含 `protection`、`rulesets`、`rule-suites`、`rules`、`teams`、`collaborators`、`permission`、`requested_reviewers`、`secrets` 等；`branches`（暂不放行）。上面两条 Metadata 读和 `routes.adminRead` / `routes.secretsRead` 打开后的精确端点除外（`rulesets/<id>` 单个规则集始终走 PraiseZhu） | PraiseZhu |
| 非白名单仓；`-R` 与 URL 指向不同仓；没写 `-R`（靠 cwd 推断）；路径里有 `..`、`%2e`、`#` 片段、`{owner}` 占位符，或不在上面三个位置的 `%2F`（含 `%2F` 之后还有子路径，如 `branches/<含 / 的分支>/protection`） | PraiseZhu（`unsafe_path`） |
| `pr/issue/run` 的写子命令、`auth`、`workflow`、`release`、`repo`、`label`（只有 `label list` 例外；`label create|edit|delete|clone` 都是写）、任何没见过的子命令或参数 | PraiseZhu（`routes.writes` 打开后，白名单内的写命令除外，见「routes.writes：App 写」） |
| 在终端里直接敲的命令（stdout 是 TTY）、`--verbose`、`GH_DEBUG`、`GH_HOST` 不是 github.com | PraiseZhu |

分类规则的唯一来源是 `classify.mjs` 和它的测试；上表只是摘要。

### routes 开关

`config.json` 里可选的 `routes` 对象，三个布尔值（`adminRead`、`secretsRead` 管读；`writes` 管写，见下一节），省略或 `false` 就是关。关着时分类结果与没有这些开关时逐条一致。**按目录配置**：只在需要的 App 目录里打开（目前只有 praisebuild），praisetriage、praisewatch 的 `config.json` 不动。

**「结果随调用者身份变化」的读不设开关，永远走 PraiseZhu**：`mergeStateStatus` / `mergeable_state`（合并状态按调用者算：App 的只读身份不参与 can-merge，`#1714` 现网同一 PR App 读 `blocked`、PraiseZhu 读 `clean`，GitHub 返回 200、不回落）、`rulesets/<id>` 的 `current_user_can_bypass`、裸仓对象的 `permissions`、GraphQL 的 `viewer*`、`@me`、`reviewRequests` 等字段。这些一旦放给 App，调用方会把可合并的 PR 当成卡住，而回落接不住；开关只留给「要额外权限、但不含按调用者算的字段」的读。

```json
"routes": { "adminRead": false, "secretsRead": false, "writes": false }
```

| 开关 | 打开后改走 App 的请求（都只限 GET） | 为什么默认关 | App 需要的权限 |
|---|---|---|---|
| `adminRead` | `branches/<ref>/protection`、`branches/<ref>/protection/required_signatures`、`rulesets/rule-suites`、`actions/runners`（列表） | 需要 Administration 读，默认令牌没有 | `administration: read` |
| `secretsRead` | `actions/secrets/<name>`（单项，只返回名字和时间） | 需要 Secrets 读，默认令牌没有 | `secrets: read` |
| `writes` | 白名单内的写（不是 GET，见下一节） | 要额外的写权限，且写失败不回落 | 对应类别的 `write` |

- 开关只让上面这几条不再被判给 PraiseZhu，其它判断照旧：`mergeStateStatus` / `mergeable_state`、`viewer`、`reviewRequests`、跨仓字段、写方法、非白名单仓、`%2F` 位置、片段、`issue` / `run` / `pr checks` 的 `--json mergeStateStatus` 等。
- 形状必须恰好：`rulesets` 列表、`rulesets/<id>`（数字）、`rulesets/<id>/history`、`rulesets/rule-suites/<id>`、`actions/runners/<id>`、`actions/secrets` 列表、`branches/<ref>/protection` 的其它子资源仍走 PraiseZhu。
- `rulesets/<id>` 单个规则集始终走 PraiseZhu，任何开关都不放行：它的响应里带 `current_user_can_bypass`，按调用者算（App 没有 bypass 能力），放行后「当前账号能不能 admin bypass」会变成错的，前置审查的 `probeBranchProtection` 正是用它决定 admin-bypass 分流。同一口径见「部署」里的 `branches` protection 摘要。
- 开关只影响分类，**不改令牌权限**；`tokenPermissions` 仍只许 `read`（写 `write` 整份配置无效）。
- `routes` 里出现未知键（包括拼错的大小写、已移除的 `mergeState`）、非布尔值、或 `routes` 不是对象，整份配置无效（`config_invalid`），这个目录直通 PraiseZhu。旧配置里写了 `mergeState: true` 的，升级前先删掉这个键；不删也不会让合并状态走 App，只是整个目录退回 PraiseZhu。
- 开关打开、但 App 的权限没授到时，这些端点会返回 403，走下面的自动回落：用 PraiseZhu 重试一次，调用方只看到 PraiseZhu 的输出。代价是每次多一次失败的 App 请求，所以权限没授到不要打开。授权步骤见「部署」。

### routes.writes：App 写

`routes.writes` 把**白名单内**的写改用 App 的写令牌：署名是 App 而不是 PraiseZhu，也不再占用 PraiseZhu 的额度和并发槽位（写请求在 PraiseZhu 出口同样占槽）。**默认关**，关着时所有写命令的分类与没有这个开关时逐条一致（`write_command` / `write_method` / `fields_without_get`）。

设计取舍：

- **宁严勿松**：写没有「失败就回落」这个兜底（见下），所以白名单只收明确列出的命令 / 端点，且参数形状必须恰好吻合；任何一处看不清都按原来的原因判给 PraiseZhu。
- **按类别申请权限**：每个写请求属于一个类别，写令牌只申请这一类要的 `write`（`issues` 类是 `issues` + `pull_requests` 两项，其它类别各一项；读令牌仍只读、`tokenPermissions` 仍只许 `read`），所以万一分类出错，爆炸半径也只有这一类的权限。
- **写失败不回落**：写请求可能已经在 GitHub 生效，换身份重放会重复评论、重复触发 workflow，或把署名悄悄换成 PraiseZhu。失败原样交给调用方，由调用方决定要不要重试。

白名单（目标仓都必须在 `repos` 里；类别决定令牌权限）：

| 类别 | App 需要的权限 | 命令 / 端点 |
|---|---|---|
| `actions` | `actions: write` | `workflow run review-pr.yml`（只许 `-R`、`--ref/-r`、`-f/--raw-field`、`-F/--field`，字段值不能以 `@` 开头，不许 `--json`）；`run cancel <id>`（只许 `-R`）；`run rerun <id>`（只许 `-R`、`--failed`）；`api -X POST repos/<o>/<r>/actions/runs/<id>/approve`、`…/rerun` |
| `actions_variables` | `actions_variables: write` | `variable set|delete`，变量名精确（区分大小写）只许 `MIVO_PREREVIEW_HEARTBEAT`、`MIVO_REVIEW_KEY_PREFER_BACKUP_UNTIL`、`MIVO_REVIEW_KEY_STATUS`；只许 `-R`（`set` 另许 `--body/-b`），不许 `--org`、`--env`、`--env-file`、`--visibility`、`--repos` |
| `issues` | `issues: write` + `pull_requests: write` | `issue create`（只许 `--title/-t`、`--body/-b`、`--body-file/-F`、`--label/-l`、`-R`）；`issue comment <N>`（只许 `--body/-b`、`--body-file/-F`、`-R`）；`issue close <N>`（只许 `--comment/-c`、`--reason/-r`、`-R`）；`label create|edit <受管标签>`（受管标签见下面「受管标签」一节；只许 `--color/-c`、`--description/-d`、`-R`，`edit` 不许改名，`create` 不许 `--force`）；`api -X POST repos/<o>/<r>/issues/<N>/labels`（body 里不能带旧门禁标签）；`api -X DELETE repos/<o>/<r>/issues/<N>/labels/<可删标签>`（只去掉一个标签：受管标签或旧门禁标签）；`api -X POST repos/<o>/<r>/issues/<N>/comments`（只许 `-f/-F body=…`） |
| `pull_requests` | `pull_requests: write` | `pr comment <N>`（选项同 `issue comment`）；`api -X PUT repos/<o>/<r>/pulls/<N>/reviews/<id>/dismissals`；`api -X POST repos/<o>/<r>/pulls/<N>/reviews`，`event` 只许 `REQUEST_CHANGES` / `COMMENT` |

**永远不走 App**（没有开关能改，永远 PraiseZhu）：`pr merge`、`APPROVE` 评审（`gh api` 和 GraphQL 都是；`event` 大小写不对、缺失、重复的也不放）、`repo *`、`release *`、`secret *`、`workflow enable|disable`、白名单外的变量名（包括 `MIVO_REVIEW_SKILL_SHA` 和所有其它 `MIVO_REVIEW_*`）、`review-pr.yml` 以外的 workflow、所有 GraphQL mutation（含 `resolveReviewThread`、`addPullRequestReview`、`submitPullRequestReview`）、`pr review`、行内评审评论（`api POST pulls/<N>/comments`）、非白名单仓、`--input` 带任意 body 的写。

**受管标签**（`issues` 类别里 `label create|edit`、`DELETE issues/<N>/labels/<名>` 认的标签名，照前置审查真实写到的标签放行，来源 Review-PR 提交 `12f726fbd`，逐个写死在 `classify.test.mjs` 里）。`label create|edit` 与 `DELETE` 对标签名**精确匹配、区分大小写**（前缀和精确名都是），不 trim、不转小写；有两张名单，不是同一张：

| 名单 | 内容 | `label create\|edit` | `DELETE issues/<N>/labels/<名>` | `POST issues/<N>/labels` 加标签 |
|---|---|---|---|---|
| 受管标签（可建改，也可删） | 精确名 `review:merge-ready`、`awaiting-discussion`；前缀 `status:<x>`、`touches:<x>` | App 写 | App 写 | 与原来一致（见下，不另加限制） |
| 旧门禁标签（只许删） | 精确名 `awaiting-maintainer-discussion`、`needs-maintainer-approval`、`need-whitelist`；前缀 `need-whitelist:<x>` | **user** | App 写 | body 里出现任一个就**整条请求判 user** |

- `<x>` 必须非空，且只含小写字母、数字、连字符（`[a-z0-9-]+`）。空后缀、只有前缀（`status:`）、大写、下划线、点、空格、`*`、`%`、`/`、`..`、非 ASCII 一律判 user。
- 前缀大小写不对（`Status:x`、`TOUCHES:x`、`Review:merge-ready`）判 user。REST 路径先按 URL 解码再校验标签名：`status%3Aci-running`（`%3A` 或 `%3a`）等同 `status:ci-running`；解码出 `/` 的 `%2F` 仍按「路径带 `%2F`」判 user。仓库名和端点名仍不分大小写，只有标签名区分。
- 旧门禁标签指 Review-PR 迁移时还在清理的历史标签（`removeLegacyGateLabels`），App 只许它们被删掉，不许新建、改色或加到 issue 上。`POST issues/<N>/labels` 的黑名单比删除的白名单宽：GitHub 按不区分大小写的名字找标签，所以 `Need-Whitelist` 这类大小写变体、`need-whitelist:` 后面任意后缀都按旧门禁处理。其它标签（含 `review:merge-ready`、`status:*`、人工标签、`review-pr`）的加标签行为不变。
- `review-pr`、`review-pr-signoff` 是旧的受管标签，已不在任何名单里；它们和 `bug`、`automerge:*` 等其它标签一样，`label create|edit` 与 `DELETE` 都走 PraiseZhu（只有 `POST issues/<N>/labels` 加标签仍照原来放行）。不带名字的 `DELETE issues/<N>/labels` 会清空全部标签，同样走 PraiseZhu。
- 同步规则：前置审查增删标签时，先在 `classify.test.mjs` 的 `PRE_REVIEW_MANAGED_LABELS` / `LEGACY_GATE_LABELS` 补来源和名字，再改 `classify.mjs`；名单外的标签仍走 PraiseZhu，没有同步前不会被 App 写。

形状规则（对不上一律回到原来的 user 原因）：

- 非 `api` 写命令必须显式给出目标仓（`-R/--repo` 或 `GH_REPO`）且在白名单；`-R` 重复出现不放；号码只认纯数字（`^[1-9]\d*$`，不接受 URL、分支名、`1.5`、前导零）；选项只许上表列的，未知选项（含 `--edit-last`、`--delete-last`、`--web`、`--editor`）判 user。
- `gh api` 写必须显式写 `--method/-X`（`-f` 隐含的 POST 不放）；路径不能带查询串、`%2F`、占位符、`..`、片段；号码纯数字；`--paginate`、`--slurp`、`--cache`、`--preview` 和自定义请求头（只认 `Accept`、`X-GitHub-Api-Version`）判 user。
- body 只认下面几种形状，**两种来源不能混用**（`--input` 与 `-f/-F` 同时出现判 user）：
  - `dismissals`：对象，键 ⊆ `{message, event}`，`message` 必有且是字符串，`event` 若有必须是 `DISMISS`；`-f/-F` 写法同理。
  - `issues/<N>/labels` POST：非空字符串数组，或 `{labels: 非空字符串数组}`；`-f` 写法是重复的 `labels[]=…`。`DELETE issues/<N>/labels/<可删标签>` 不许带 body。
  - `pulls/<N>/reviews` POST：对象，键 ⊆ `{event, body, commit_id, comments}`，`event` 必有且 ∈ `{REQUEST_CHANGES, COMMENT}`，`body`、`commit_id` 若有是字符串，`comments` 若有是数组；`-f/-F` 写法只认 `event`、`body`、`commit_id`。
  - `issues/<N>/comments` POST：只认 `-f/-F body=…`，不许 `--input`。
  - `run approve/rerun`：不许带任何 body。
  - 读不到、不是 JSON、有**重复键**（不同解析器取第一个还是最后一个不统一，校验看到的 `event` 未必是 GitHub 看到的）、多余键、值类型不对，以及 `-f/-F` 的值以 `@` 开头或同一个键重复（`labels[]` 除外），都判 user。
- `--input -`：写开关开着时，白名单里这三个端点（`dismissals`、`labels`、`reviews`）的 `--input -` 由包装器先读完 stdin 再分类，之后**原字节**转发给 `gh`（App 和 PraiseZhu 都一样）。写开关关着或 `WRITES_DISABLED` 存在时不读 stdin，行为与没有这个功能时完全一致。`--input <文件>` 由包装器读一次用来分类，`gh` 之后再读一次，见「已知限制」。

#### 令牌与配置

```json
"routes": { "writes": true },
"tokenPermissions": { "actions": "read", "actions_variables": "read", "checks": "read", "contents": "read", "issues": "read", "metadata": "read", "pull_requests": "read", "statuses": "read" },
"writePermissions": { "actions": "write", "actions_variables": "write", "issues": "write", "pull_requests": "write" }
```

- `tokenPermissions` 仍只许 `read`（读令牌用，省略就是默认只读集）；`write` **只能**出现在 `writePermissions`，值只能是 `"write"`，键只许 `actions`、`actions_variables`、`issues`、`pull_requests`。出现别的键、别的值、空对象、非对象，整份配置无效（`config_invalid`），这个目录直通 PraiseZhu。
- `writePermissions` 省略 = 四类全开；总开关仍是 `routes.writes`（`false` 时 `writePermissions` 不起作用）。只授权了其中几类时，把 `writePermissions` 写成只含那几类：没列出的类别，白名单命中也判 PraiseZhu（`write_category_disabled`）。
- **类别 ↔ 令牌权限**：每类写令牌申请的权限写死在 `app-token.mjs` 的 `WRITE_CATEGORY_PERMISSIONS`。`actions`、`actions_variables`、`pull_requests` 各只申请自己那一项，请求体是 `{"<类别>": "write"}`；`issues` 类请求体是 `{"issues": "write", "pull_requests": "write"}`，因为对 PR 编号调 issues 端点（加 / 删标签、发评论）时，只有 `issues: write` 的令牌会被 GitHub 拒（403 Resource not accessible by integration，2026-11-06 对 PR #1828 实测），而分流器分不出编号是 issue 还是 PR。GitHub 会自动附带 `metadata: read`；响应里出现请求之外的 `write`（包括 `metadata`）都拒用（`mint_write_scope`）。上一版只含 `issues: write` 的缓存权限集对不上，部署后会自动重新换令牌。
- 缓存：读令牌是 `state/token.json`（锁 `token.lock`），写令牌每个类别一份 `state/token-write-<类别>.json`（锁 `token-write-<类别>.lock`），权限都是 600。读写、各类别的缓存与锁互不相干，互不覆盖；某一类写令牌遇到 401 只删它自己的缓存。
- 授权顺序（和 `adminRead` 一样，**先授权后打开**）：1) 用户在 GitHub 上给 PraiseBuild 加对应的 Read and write 权限（Actions、Variables、Issues、Pull requests），组织 owner 在安装页批准；2) `config.json` 写 `routes.writes: true`（只授了部分类别就同时写 `writePermissions`）；3) 用 `GH_APP_ROUTER_EXPLAIN=1 … bin/gh issue comment 1 -R xindong/mivo-canvas-plugin --body x` 自检，应是 `route: app-write`、带 `category: issues`；4) 真发一条低风险写（例如 `variable set MIVO_PREREVIEW_HEARTBEAT`），看当天日志最后一行 `route` 是 `app-write`、`exit` 是 0。权限没授到就打开的话，对应类别的每次写都会 403，而且**不会回落**。
- 只有 praisebuild 目录打开；praisetriage、praisewatch 的 `config.json` 不动。

#### 失败怎么处理（不回落）

- App 写返回 5xx、超时、404、422、401、403、限流：**原样返回 App 那次的 stdout / stderr 和退出码**，不调用 PraiseZhu，不重试。
- 401（`Bad credentials`、gh 退出码 4）：只删对应类别的写令牌缓存，下次调用重新换；日志 reason `app_write_unauthorized:<类别>`。403 权限不足：`app_write_denied:<类别>`；403 限流：`app_write_rate_limited:<类别>`。其它失败 reason 仍是分类原因，日志里的 `category` 字段说明是哪一类。
- 拿不到写令牌（私钥权限不对、换令牌失败、锁超时）同样不回落：stderr 一行不含令牌和请求内容的中文错误，退出码 1，日志 reason = `app_write_token_unavailable:<类别>:<原因>`（例如 `…:issues:key_permissions`、`…:actions:mint_failed:mint_http_422`）。
- 调用方取消（`SIGTERM` / `SIGINT` / `SIGHUP`）：App 写那次的结果原样返回，退出码按信号算，不再多发。

#### 一键回滚：WRITES_DISABLED

`touch ~/mivo-gh-router/<app>/WRITES_DISABLED`（只停这个 App）或 `touch ~/mivo-gh-router/WRITES_DISABLED`（停全部）。下一次 `gh` 调用起，白名单内的写也走 PraiseZhu，**不读私钥换写令牌、不读 stdin**，读请求不受影响，不用改 `config.json`，不用重载任何东西。删掉文件即恢复。日志里这些写显示为 `route: user`、`reason: write_command`（与 `routes.writes` 关着时一样）；确认开关状态用 `GH_APP_ROUTER_EXPLAIN=1`。整个 App 都要停时用 `DISABLED`（它优先于 `WRITES_DISABLED`）。

### 自动回落

新仓 `xindong/cindy-mivo-plugin` 的三条命令例外：分页列 admin、给 PR 加与撤 `mivo-review:merge-ready`。在 PraiseBuild 目录，读用已有的 `adminRead`，写用 `writes` 和 `issues` 类令牌。拿不到令牌或 App 拒绝时直接报错，不换成 PraiseZhu。仓级建标仍由服务器用自己的 PraiseBuild 发布凭据执行，本包装器没有新增该写路由。

App 那次失败，且 stderr（`gh api` 还看 stdout）里是下面这些，就用 PraiseZhu **重试一次**，调用方只看到 PraiseZhu 的输出：

- `Resource not accessible by integration`、`(HTTP 403)`、状态行 403（含 `routes` 开关打开但权限还没授到的端点）；
- `(HTTP 404)`、状态行 404、`Could not resolve to a Repository` / `node`；
- `node` / `nodes` 查询：响应体 `errors` 的 `type` 是 `NOT_FOUND` / `FORBIDDEN`，或根字段为 null（`nodes` 列表含 null）且带 `errors`（日志原因 `fallback:app_node_null`）；
- `(HTTP 401)`、`Bad credentials`、退出码 4（同时删掉缓存令牌）；
- 拿不到令牌（私钥权限宽于 600、私钥缺失、换令牌失败、锁超时）。

**这一节只管读。**写请求的 App 失败从不回落，见「routes.writes：App 写」。

5xx、422、超时等其它失败**不回落**，原样返回 App 的结果（调用方自己有瞬时错重试，回落只会让 PraiseZhu 多扛一份）。调用方已取消（运行期间收到 `SIGTERM` / `SIGINT` / `SIGHUP`）时同样不回落：App 那次的结果原样返回，退出码按信号算（`SIGTERM` 是 143），不再多发一次请求。

### PraiseZhu 出口：并发上限与限流重试

PraiseZhu 是同一个账号，三个 App 目录的 `gh` 共用它的突发并发额度（GitHub 的 secondary rate limit 按账号算，不分 GraphQL / REST）。盯梢每几分钟在同一秒发出十几条 `mergeStateStatus` 查询，整批撞上限制。所以所有走 PraiseZhu 的出口（直接判给 PraiseZhu 的、以及 App 失败回落的）都过下面两道保护：

1. **并发上限**：同一时刻最多 `userGate.maxConcurrent`（默认 4）个 PraiseZhu `gh` 子进程。槽位是 `~/mivo-gh-router/pz-slots/` 下的文件（`slot-0` …），三个 App 目录的父目录相同，所以共用同一组。读、写请求都占槽；等槽时不占 CPU，轮询间隔 50–150 毫秒。
2. **限流退避重试**（只对确定只读的请求）：退出码非 0 且输出里有 `rate limit` / `RATE_LIMITED` 时，释放槽位、退避、重新占槽后重试**一次**。退避时间：`gh api` 的 argv **显式带 `--include` / `-i`** 时，只从 stdout 起始的**第一个响应头块**（stdout 起始状态行到其后首个空行之间）里取 `Retry-After`（秒）就按它，额度耗尽时按 `x-ratelimit-reset`；否则就 `retryBaseMs + 0~retryJitterMs`（默认 3–5 秒）。只认第一个头块：`--paginate` 会按页输出多段头块，但正文内容不可枚举（PR 正文、CI 日志、`--jq` / `--template` 输出都可能出现行首 `HTTP/...` + `Retry-After:`），页边界又无法从文本可靠证明（GitHub 的 HTTP/2 响应不保证 `Content-Length`），所以后续状态行一律当正文，分页限流按基础退避重试一次。没带 `--include` 时 stdout 全是正文（`--jq` / `--template` 的产物也是），一律按基础退避；`--include=false` / `-i=false`、`--` 之后的 `-i`、以及作为别的选项值出现的 `-i` 都不算 include。头块之后的正文不参与解析：拿正文当响应头会算出超长等待甚至不重试。需要等待超过 `retryMaxWaitMs`（默认 15 秒）就不等，原样返回第一次的输出和退出码。重试时 stdin 逐字节重放；第一次的输出不会泄漏给调用方，调用方只看到最后一次尝试的结果。

只读的判断（`classify.mjs` 的 `isReadOnly`）独立于分流，宁可判成写：`api` 且有效方法是 GET（含 `-f` 配 `--method GET`）；`api graphql` 且取得到查询文本、文本里没有 `mutation` / `subscription`；`pr|issue|run|variable` 的读命令（不带 `--web` / `--watch`；`ls` 是 `list` 的短别名，按同一张表判，不因写法丢重试资格）。布尔选项的 pflag 等号写法按同一张表判：`--include=true` / `-i=false` / `--paginate=true` 里的 `=true/1/t` 算设置，`=false/0/f` 等于没写，拼错的值（例如 `=yes`）、合并短参数 `-iH` 算看不懂的参数。同一个布尔选项重复出现时按 pflag 的「最后一次赋值生效」：`--watch --watch=false` / `--web --web=false` / `--help --help=false` 都等同于没写那些开关（照常占槽、`--web=false` 的只读请求照常重试），先关后开则照开算。全局 `--help` 也走同一套：`gh api user --help=false`、`gh pr view 1 --help --help=false` 都会真的发请求，照常算只读并占槽；只有 `--help` / `--help=true` / `-h…` 才是 help（gh 没给子命令注册 `-h` 简写，pflag 对未注册的 `-h…` 直接按 help 处理，`-h=false` 也打 help）。`--help` 是 root persistent flag，可以写在命令前面（`gh --help=false api user`）、命令与子命令之间（`gh pr --help=false view 1`），也可以和子命令后的写法混用，始终按最后一次赋值生效：`classify.mjs#normalizeRootFlags` 先把命令位置之前的写法剥掉、把最终值以 canonical 形式放回命令之后，四个入口（分流、只读资格、豁免、`needsStdin`）共用结果，所以位置不影响结论。带 `--input`、`-F x=@…`、自定义头（如方法覆盖）、看不懂的参数、所有写子命令，一律当写请求：只占槽，**绝不重试**，输出继续直接接到调用方的终端，包装器看不到内容，所以日志里没有 `rateLimited` 字段。

**不占槽**（直通）：`DISABLED` 开关、配置不可用、help、终端里直接敲的、`GH_DEBUG`、`--verbose`、`auth`、`run watch`、`--watch`。这些不发 API 请求，或会长时间占着连接。help 认全局 `--help`（`=true` 算，`=false` 等于没写，写在命令前或命令与子命令之间也一样）和命令级 `-h…`（`-h=false` 也是 help）；`-h` 是值选项的命令不算 help（`repo create|edit -h <homepage>`、`config get|list|set -h <host>`），它们照常占槽。全局选项与 `-h` 的归属只在 `classify.mjs#commandFlags` 定义一份，分流、只读资格、豁免三处都从那里取 spec；命令位置之前的 root `--help` 写法由 `classify.mjs#normalizeRootFlags` 统一规范化。

**不会卡死调用方**：

- 等槽超过 `slotWaitMs`（默认 30 秒）照常执行，日志 `gate:"timeout"`；槽位目录建不出来或读写出错，照常执行，日志 `gate:"error"`。保护失效比请求卡死更可接受，所以此时上限不保证。
- 槽位文件里记着持有者的 pid：持有者进程已不存在，或槽位超过 10 分钟，下一个获取者自动回收，不需要人工清理。内容残缺的槽位文件超过 2 秒也回收。
- 读槽位、回收、占槽、释放都在一个毫秒级的互斥文件（`pz-slots/mutex`）里做，所以「判断陈旧」和「删除」之间没有别的进程能插进来，不会误删刚占槽的新持有者。互斥只在它的持有者崩溃或卡住超过 5 秒时才被回收，这一步有极小的检查后删除窗口，后果是那一瞬间可能多放过一条请求。
- 包装器被 `SIGKILL` 时它的 `gh` 子进程可能还在跑，而槽位按包装器的 pid 回收，所以这种情况下上限会短暂超出。
- 退避等待时不占槽、也不拦截信号：此时收到 SIGTERM / SIGINT 直接退出，不会再发第二次请求。

**部署前提**：三个 App 目录要部署同一版本，`userGate.maxConcurrent` 写成同一个值。各目录 N 不同时，槽位按文件名（`slot-0` …）共用，整体并发取其中最大的 N，较小的 N 不起作用；新旧版本混跑时，旧版本不占槽，整体并发是旧版本自己的并发加上新版本的 N。绕过包装器直接调 `gh` 的进程（见「接入」里「不经过包装器」）也不受限。运行中不要删除 `pz-slots/`。

可选配置 `userGate`（整个对象和每项都可省略，省略用默认值；超出范围的值让整份配置无效并直通）：

| 项 | 默认 | 范围 | 含义 |
|---|---|---|---|
| `maxConcurrent` | 4 | 1–32 | 同时进行的 PraiseZhu 请求数 |
| `slotWaitMs` | 30000 | 0–600000 | 等槽最长时间，超时照常执行 |
| `retryBaseMs` | 3000 | 0–60000 | 没有 `Retry-After` 时的基础退避 |
| `retryJitterMs` | 2000 | 0–60000 | 退避的随机抖动上限 |
| `retryMaxWaitMs` | 15000 | 0–60000 | 退避超过这个值就不重试 |

## 令牌

按私钥签 JWT（RS256，`iss`=App ID），用 `/usr/bin/curl` 换安装令牌（Cindy 脚本运行器下 node fetch 访问外网会超时；JWT 经 stdin 传给 curl，不进 argv）。

- 缓存在 `state/token.json`，权限 600；剩余不足 10 分钟就刷新。写令牌每个类别一份 `state/token-write-<类别>.json`（锁 `token-write-<类别>.lock`），规则相同，与读令牌、其它类别互不覆盖。
- 多个进程同时过期时，用 `state/token.lock` 保证只刷新一次；锁属于已退出的进程或超过 60 秒视为过期。
- 私钥每次调用都检查：必须是普通文件（不接受软链）、属主是当前用户、权限不宽于 600。不满足就拒用并回落 PraiseZhu。
- 锁创建、写入或关闭失败会返回 `lock_failed:<code>`，由包装器回落 PraiseZhu；不输出底层错误正文。
- 日志、错误信息里没有令牌、JWT、curl 配置或响应正文。

## 部署（Mini）

换仓时由 #265 在用户批准的迁移窗口安装。先暂停使用这些包装器的任务，再把三个 App 更新到同一个 Review-PR 提交；安装本身不改配置、不动私钥、不重启服务。

每个 App 一个目录，各带一份代码副本：

```
~/mivo-gh-router/
  DISABLED                 ← 可选，存在即所有 App 直通 PraiseZhu
  WRITES_DISABLED          ← 可选，存在即所有 App 的白名单写也走 PraiseZhu（读不受影响）
  pz-slots/                ← PraiseZhu 并发槽位（自动创建，700）：slot-0…、mutex；三个 App 共用，运行中不要删
  praisebuild/             ← 前置审查 + 巡检
    bin/gh  gh-app-router.mjs  classify.mjs  app-token.mjs  user-gate.mjs  README.md  VERSION
    config.json            ← 600
    DISABLED               ← 可选，只停这个 App
    WRITES_DISABLED        ← 可选，只停这个 App 的写
    state/                 ← 700：token.json、token.lock、token-write-<类别>.json / .lock、logs/route-YYYY-MM-DD.jsonl
    _bak-*/                ← 可选，部署前留的备份；rsync 必须排除（见下）
  praisetriage/            ← issue 评估，同上
  praisewatch/             ← 以后发现器用，同上
```

1. 在 Review-PR 仓库根目录用 POSIX shell 执行。把 `<批准的提交>` 和 `<迁移编号>` 换成实际值。先备份三个 App 的代码和 `VERSION`，再安装；只接触列出的文件，不用 `rsync --delete`：

   ```sh
   set -eu
   release=$(git rev-parse --verify '<批准的提交>^{commit}')
   rollout='<迁移编号>'
   case "$rollout" in ''|*[!a-zA-Z0-9_-]*) exit 1;; esac
   root="$HOME/mivo-gh-router"
   apps='praisebuild praisewatch praisetriage'
   files='gh-app-router.mjs classify.mjs app-token.mjs user-gate.mjs README.md bin/gh'
   stage=$(mktemp -d "$root/.stage-router.XXXXXXXX")
   for file in $files; do
     mkdir -p "$stage/$(dirname "$file")"
     git show "$release:mivo/gh-app-router/$file" > "$stage/$file"
   done
   for app in $apps; do
     dest="$root/$app"
     test -x "$dest/bin/gh"
     test -f "$dest/VERSION"
     mkdir "$dest/_bak-$rollout"
     for file in $files VERSION; do
       mkdir -p "$dest/_bak-$rollout/$(dirname "$file")"
       cp -p "$dest/$file" "$dest/_bak-$rollout/$file"
     done
   done
   for app in $apps; do
     dest="$root/$app"
     for file in $files; do
       mode=644; [ "$file" != bin/gh ] || mode=755
       install -m "$mode" "$stage/$file" "$dest/$file.next"
       mv "$dest/$file.next" "$dest/$file"
     done
   done
   for app in $apps; do
     dest="$root/$app"
     for file in $files; do cmp "$stage/$file" "$dest/$file"; done
     test -x "$dest/bin/gh"
   done
   for app in $apps; do
     printf '%s\n' "$release" > "$root/$app/VERSION.next"
     mv "$root/$app/VERSION.next" "$root/$app/VERSION"
     test "$(cat "$root/$app/VERSION")" = "$release"
     printf '%s %s\n' "$app" "$release"
   done
   for file in $files; do rm "$stage/$file"; done
   rmdir "$stage/bin" "$stage"
   ```

   独立核对时，逐个 App 读取 `VERSION` 确认是批准的提交，并对六个文件逐个执行 `git show "$release:mivo/gh-app-router/$file" | cmp - "$root/$app/$file"`，同时检查 `bin/gh` 可执行。只核对 `VERSION` 不足以验证安装。

   安装失败或自测不过时，先不要恢复任务。若还在备份阶段、没有开始覆盖，无需恢复代码；若已开始覆盖，用同一组变量从三个 App 各自的备份恢复代码和版本：

   ```sh
   for app in $apps; do
     dest="$root/$app"
     backup="$dest/_bak-$rollout"
     for file in $files VERSION; do test -f "$backup/$file"; done
   done
   for app in $apps; do
     dest="$root/$app"
     backup="$dest/_bak-$rollout"
     for file in $files VERSION; do
       cp -p "$backup/$file" "$dest/$file.next"
       mv "$dest/$file.next" "$dest/$file"
       cmp "$backup/$file" "$dest/$file"
     done
     test -x "$dest/bin/gh"
   done
   ```

   若 #265 已切换仓配置，先按它的回滚步骤还原仓配置，再恢复旧版分流；不要在新仓自动化仍运行时用旧版分流或全局停用开关代替回滚。已正常配置的 Mini 跳到自检；下面两步只适用于首次配置。

2. 把 App 私钥放到 `~/.config/mivo-github-apps/<app>.pem`，权限 600、属主是自己。

3. 写 `~/mivo-gh-router/<app>/config.json`，权限 600：

   ```json
   {
     "schemaVersion": 1,
     "app": "praisewatch",
     "appId": 5356740,
     "installationId": 172365507,
     "keyPath": "/Users/<user>/.config/mivo-github-apps/praisewatch.pem",
     "realGh": "/opt/homebrew/bin/gh",
     "repos": ["xindong/mivo-canvas-plugin"]
   }
   ```

   字段全部必填，除了 `tokenPermissions`（省略时用默认只读集：`actions`、`actions_variables`、`checks`、`contents`、`issues`、`metadata`、`pull_requests`、`statuses`；给了就整份替换，值只能是 `read`）和 `routes`（见上面「routes 开关」，省略即全关）、`writePermissions`（见「routes.writes：App 写」，省略 = 四类写权限都允许，总开关是 `routes.writes`）。App ID、Installation ID 只放在配置里，代码里不写死。`realGh` 必须是真实的 `gh`，不能指回包装器。

   `userGate` 可选，写法见上面「PraiseZhu 出口」一节；三个 App 目录写同一个 `maxConcurrent`。

   **`routes` 开关只在 praisebuild 打开**（praisetriage、praisewatch 不动）。只认 `adminRead`、`secretsRead`、`writes`；合并状态类读（`mergeStateStatus` / `mergeable_state`）按调用者算，永远走 PraiseZhu。

   - `adminRead` / `secretsRead`：**要等用户在 GitHub 上授权对应的只读权限之后才改 `config.json`**，顺序不能反：
     1. 用户在 GitHub 上给 PraiseBuild 这个 App 加 Administration（只读）/ Secrets（只读）权限，组织 owner 在安装页批准。没有这一步不要往下做。
     2. 把 `tokenPermissions` 写成默认集加新权限（整份替换），例如 `{"actions":"read","actions_variables":"read","checks":"read","contents":"read","issues":"read","metadata":"read","pull_requests":"read","statuses":"read","administration":"read","secrets":"read"}`；只开其中一个就只加那一个。权限没授到就先写进去，换令牌会失败（多半 422），这个目录所有 App 请求都会回落 PraiseZhu。改了权限，缓存的令牌自动作废、下一次重新换。
     3. 把 `routes.adminRead` / `routes.secretsRead` 改成 `true`。
     4. 按下面第 4 步自检，并看日志：这些端点该是 `route: "app"`；大量 `app>user` 加 `fallback:app_denied` 说明权限没生效，把开关改回 `false`。
   - 不授权的权限对应的开关保持 `false`，那些读继续走 PraiseZhu。
   - `writes`：同样**先授权后打开**，步骤、`writePermissions` 写法和自检见「routes.writes：App 写」。写权限没授到就打开，对应类别每次写都 403 且不会回落。

   | App | 用途 | `repos` |
   |---|---|---|
   | PraiseBuild | 前置审查、巡检 | `xindong/mivo-canvas-plugin` |
   | PraiseTriage | issue 评估 | `xindong/mivo-canvas-plugin`、`xindong/mivo-canvas`（App 已装到两个仓） |
   | PraiseWatch（App ID 5356740，Installation 172365507） | 发现器（以后接入） | `xindong/mivo-canvas-plugin` |

   每个 App 自己的 App ID / Installation ID 以 GitHub 上该 App 的设置页为准。

4. 自检（`GH_APP_ROUTER_EXPLAIN=1` 只打印分流决定，不起 `gh`、不换令牌）：

   #265 切新仓前，在 PraiseBuild 安装范围和 `repos` 都包含新仓，`routes.adminRead` / `routes.writes` 已打开，`tokenPermissions` 含 `administration: read`，`issues` 写类别可用，并且没有启用停用开关时，跑以下分类。`adminRead` 要看到 `app` / `rest_admin_read`；两次标签分类要看到 `app-write` / `issues`，三条的 `app` 字段都必须是 `praisebuild`。只分类不验证真实授权；真实请求由 #265 的 SC7 验收，任一失败都不要恢复新仓任务。

   ```sh
   gh_router="$HOME/mivo-gh-router/praisebuild/bin/gh"
   repo=xindong/cindy-mivo-plugin
   pr=7  # 分类占位，不访问这个 PR
   GH_APP_ROUTER_EXPLAIN=1 "$gh_router" api --method GET --paginate --slurp "repos/$repo/collaborators" -f affiliation=all -f permission=admin -f per_page=100
   GH_APP_ROUTER_EXPLAIN=1 "$gh_router" api --method POST "repos/$repo/issues/$pr/labels" -f 'labels[]=mivo-review:merge-ready'
   GH_APP_ROUTER_EXPLAIN=1 "$gh_router" api --method DELETE "repos/$repo/issues/$pr/labels/mivo-review%3Amerge-ready"
   ```

   ```sh
   GH_APP_ROUTER_EXPLAIN=1 ~/mivo-gh-router/praisebuild/bin/gh api 'repos/xindong/mivo-canvas-plugin/pulls?per_page=1'   # route: app
   GH_APP_ROUTER_EXPLAIN=1 ~/mivo-gh-router/praisebuild/bin/gh api user                                                  # route: user
   GH_APP_ROUTER_EXPLAIN=1 ~/mivo-gh-router/praisebuild/bin/gh api repos/xindong/mivo-canvas-plugin/collaborators/PraiseZhu/permission   # route: app，reason: rest_metadata（不需要开关）
   GH_APP_ROUTER_EXPLAIN=1 ~/mivo-gh-router/praisebuild/bin/gh pr view 1 -R xindong/mivo-canvas-plugin --json mergeStateStatus          # route: user（身份相关，任何开关都不放行）
   ```

   实测额度：终端里直接敲会按 `interactive` 走 PraiseZhu，所以要接管道：

   ```sh
   ~/mivo-gh-router/praisebuild/bin/gh api --include 'repos/xindong/mivo-canvas-plugin/pulls?per_page=1' | grep -i '^x-ratelimit-limit'
   ```

   走 App 时应是 `15000`。授权后打开 `adminRead` / `secretsRead` 要再真调一次确认权限生效（例如 `… bin/gh api repos/xindong/mivo-canvas-plugin/branches/main/protection | head -c 200`），然后看当天日志最后一行：`route` 应是 `app`，不是 `app>user`。首次真换令牌失败时看日志里的 `fallback:token_unavailable:mint_http_<code>`：422 多半是权限名（如 `actions_variables`）和 App 实际权限对不上，改 `tokenPermissions`。`rulesets/<id>` 打开 `adminRead` 后仍应是 `route: user`（`current_user_can_bypass` 按调用者算），见到 `app` 就是分类回归。

5. 影子对比（上线前建议）：几条常用读命令分别在启用和 `DISABLED` 下各跑一遍，diff 输出（忽略限流头）。有少数接口返回 200 但内容随身份不同，不会触发回落；本包装器已把它们归到 PraiseZhu（仓库对象的 `permissions`、`rulesets/<id>` 的 `current_user_can_bypass`、`mergeStateStatus` / `mergeable_state`、`requested_reviewers`、`branches` 的 protection 摘要、`rateLimit`），这一步用来确认没有漏网的。

## 接入

只改调用方用哪个 `gh`，不改调用方代码。建议先只接 issue 评估（只改一个路径、最容易回滚），看一天路由日志，再接前置审查。

- **issue 评估**：主备两份 `runtime.json` 的 `github.readerExecutable` 改成 `~/mivo-gh-router/praisetriage/bin/gh` 的绝对路径。`writerMode: "gh"` 的写入也经这个入口，按规则走 PraiseZhu，评论作者仍是 PraiseZhu；身份检查读的 `user`、`repos/<repo>` 也走 PraiseZhu。
- **前置审查**：launchd plist 的 `PATH` 前置 `~/mivo-gh-router/praisebuild/bin`。重载 plist 要走停机握手（deploy-tuple 的 `--stop hold`），不能直接 `bootout`（SIGTERM 会留下 60 分钟的锁）；细节以 Review-PR `mivo/README.md`「换版本」节为准，避开 06:00–07:00。
- **巡检**：`~/mivo-prereview/monitor/scripts/schedule-checks/mivo.mjs` 里的 `PATH` 常量前置同一目录。
- **以后的发现器**：把 Cindy 调度命令里的 `GH_BIN` 改成 `~/mivo-gh-router/praisewatch/bin/gh`；它的 `gh api user`、`branches/*/protection` 会自动走 PraiseZhu。
- **不经过包装器**：`mivo-2.mjs`、auto-update、deploy-tuple（不走 launchd `PATH`）；git credential helper（用 `gh` 绝对路径）也不该拦。

`bin/gh` 按自身所在目录找代码和配置，**不要软链它**；把 `bin/` 目录放进 `PATH`，或在调用方配置里填绝对路径。

## 日志

`<app>/state/logs/route-YYYY-MM-DD.jsonl`（本地日期），目录 700、文件 600，保留 14 天（每天第一次写入时清理）。每行：

```json
{"ts":"2026-10-17T03:04:05.678Z","route":"app","cmd":"api","reason":"rest_get","exit":0,"ms":412}
```

`route` 取 `app` / `user` / `app>user`（回落）/ `app-write`（App 写，不回落，多一个 `category` 字段）。`reason` 是分类原因：本版新增 `rest_metadata`（Metadata 读）、`rest_admin_read`、`rest_secrets_read`（对应开关打开后放行）、`label_read`（`label list`），以及 `json_field_not_allowlisted`（`label list` 的 `--json` 字段超出范围，走 PraiseZhu）；回落时是 `fallback:<原因>`，不再带原来的分类原因。不记 argv、端点、字段值、stdin、环境变量、令牌。写日志出错一律吞掉：日志只用于诊断，不能改变 `gh` 的行为。

`route: "app-write"` 的条目多一个 `category`（`actions` / `actions_variables` / `issues` / `pull_requests`），`reason` 是分类原因（`workflow_run`、`variable_set`、`issue_comment`、`pr_comment`、`pr_review_api` 等），失败时换成带类别的 `app_write_unauthorized:<类别>`、`app_write_denied:<类别>`、`app_write_rate_limited:<类别>`；拿不到写令牌时是 `app_write_token_unavailable:<类别>:<原因>`（退出码 1）。白名单命中但该类别没在 `writePermissions` 里开：`route: user`、`reason: write_category_disabled`。同样不含令牌、请求内容或 gh 的错误正文。

过 PraiseZhu 保护的请求（`route` 为 `user` / `app>user`，不含上面「不占槽」的直通）多这几个字段：

| 字段 | 含义 |
|---|---|
| `waitMs` | 等槽累计毫秒（不含退避等待） |
| `gate` | `acquired` / `timeout`（等槽超时照常执行）/ `error`（槽位目录出错照常执行） |
| `retried` | 是否真的发了第二次 `gh` |
| `rateLimited` | 最终返回的那次是否限流失败；只有抓住输出的只读请求有这个字段 |
| `spans` | 每次 `gh` 子进程的 `[开始, 结束]` 毫秒时间戳（最多 2 个） |

统计 PraiseZhu 并发峰值和限流失败（三个 App 的日志合在一起，区间按半开算，同一毫秒先算结束）：

```sh
cat ~/mivo-gh-router/*/state/logs/route-$(date +%F).jsonl \
  | jq -c 'select(.spans) | .spans[]' \
  | jq -s '[.[] | {t: .[0], d: 1}, {t: .[1], d: -1}] | sort_by(.t, .d) | reduce .[] as $e ({c: 0, max: 0}; .c += $e.d | .max = ([.max, .c] | max)) | .max'
cat ~/mivo-gh-router/*/state/logs/route-$(date +%F).jsonl | jq -s '[.[] | select(.rateLimited == true)] | length'
cat ~/mivo-gh-router/*/state/logs/route-$(date +%F).jsonl | jq -s '[.[] | select(.gate) | .waitMs] | add / length'
```

`gate` 不是 `acquired` 的请求（超时放行、目录出错）不受上限约束，统计时照常算进去，不要过滤。

看分流比例和回落原因：

```sh
jq -r .route ~/mivo-gh-router/praisebuild/state/logs/route-$(date +%F).jsonl | sort | uniq -c
jq -r 'select(.route=="app>user") | .reason' ~/mivo-gh-router/praisebuild/state/logs/route-$(date +%F).jsonl | sort | uniq -c
```

## 停用与回滚

- 停一个 App：`touch ~/mivo-gh-router/<app>/DISABLED`；停全部：`touch ~/mivo-gh-router/DISABLED`。下一次 `gh` 调用就生效，不用重载任何东西，配置坏了开关也有效。所有请求直通 PraiseZhu（剥掉 `GH_TOKEN` / `GITHUB_TOKEN`）。恢复：删掉该文件。
- 只停写：`touch ~/mivo-gh-router/<app>/WRITES_DISABLED`（全部：`~/mivo-gh-router/WRITES_DISABLED`）。下一次 `gh` 调用起白名单内的写也走 PraiseZhu，不读私钥换写令牌，读不受影响；删掉文件恢复。写出问题（评论重复、权限错、App 写 403 不断）先这样止血，再查日志里的 `category` 和 `reason`。
- 关掉某个 `routes` 开关：把 `config.json` 里对应的值改回 `false`（或删掉 `routes`），下一次调用生效，不用重载任何东西；该开关管的端点回到 PraiseZhu。权限没授到、日志里出现大量 `fallback:app_denied` 时就这样处理。
- 回滚接入：把 `readerExecutable` / `PATH` / `GH_BIN` 改回原值（plist 同样走停机握手）。
- 清令牌缓存：删 `<app>/state/token.json`。要吊销令牌，在 GitHub 上撤销该 App 的安装令牌或轮换私钥。
- 换版本：重新 `rsync` 一次（排除 `config.json`、`state/`、`DISABLED`、`_bak-*`，命令见「部署」），更新 `VERSION`。

## 已知限制

- **服务器后置审查不经过本包装器**：`.github/workflows/review-pr.yml` 的 prepare / publish 现用 PraiseBuild / Praise Reviewer App 在作业里铸的令牌，不再消耗 PraiseZhu 的额度。`review-model-check.yml` 取审查脚本自 #1876 起也改用 PraiseBuild 铸的只读令牌，不再消耗 PraiseZhu 的额度。
- Review-PR 的大 GraphQL 查询含 `viewer{login}`，整条仍走 PraiseZhu，最大的 GraphQL 用量省不下来；要省需要在 Review-PR 把 `viewer` 拆出去（另一仓）。它单独发的 `node(id:)` 翻页查询不含 `viewer`，会走 App。
- `node` 的全局 id 解不出所属仓，`repos` 白名单对 `node` / `nodes` 查询不起作用，也不按节点类型设白名单。App 能读到的节点都在已安装仓内（或是公开数据）；读不到时回落 PraiseZhu（App 未安装的仓每次都是 App 失败 + PraiseZhu 重试）。App 能读到、但内容随身份变化又不报错的内容（如组织下的 `repositories`）回落接不住，所以 `node` 查询里出现账号 / 组织类型或这类连接就整条走 PraiseZhu；名单之外的同类字段仍只靠影子对比发现。
- 只看显式类型条件和一批连接名，不审整棵选择树：从 PR、仓库等对象经 `owner`、`assignees`、`author` 隐式进入账号 / 组织后，如果再取当前规则未覆盖、且按可见性变化的连接，App 仍可能成功返回它看得到的子集、不回落。`repository` 根查询在 #1081 起就有这类限制，`node` 根与它同类。`node` / `nodes` 根下的 `pullRequests`、`issues` 连接自 #1144 起按名字一律走 PraiseZhu；`repository` 根下仍走 App，未穷举其它 User 连接。现有调用方（发现器、巡检、前置审查、issue 评估）只查 PR、评审线程、时间线和 CI，不做跨仓的用户 / 组织范围查询；新接入的调用方要做这类查询，先在这里加规则。
- 真不存在的资源（真 404）会多一次 PraiseZhu 请求，因为 404 无法和「App 没装到该仓」区分。日志里 `fallback:app_not_found` 可统计。
- 白名单里写了但 App 还没装到的仓，每次读都是 App 404 + PraiseZhu 重试，省不了额度。
- 人在终端里敲的命令一律走 PraiseZhu（保持颜色、分页、流式输出）。
- 两个进程同时判定旧锁过期，可能各换一次令牌；两张都有效，后写的覆盖，无害。
- 令牌在 `gh` 子进程的环境里，同用户的 `ps eww` 能看到（与 `gh` 自身同一信任边界）。
- 不支持 GHES、`gh` 扩展和别名、`repositories/<id>` 数字路径；不做响应缓存；不按剩余额度主动等待（限流后只对只读请求退避重试一次）；只支持 macOS / Linux。
- 参数表照 `gh` 2.89 的 `--help`；`gh` 升级后新增的参数会落到 `unsupported_flag` 走 PraiseZhu（安全降级）。
- `%2F` 只在 `commits/<ref>`、`rules/branches/<ref>`、`branches/<ref>` 的最后一段认。分支名带 `/` 时 `branches/<ref>/protection` 的 `%2F` 在中间段，仍是 `unsafe_path`，走 PraiseZhu（`routes.adminRead` 也不放行这种写法）；`branches/<ref>` 本身仍不放行，只是原因从 `unsafe_path` 变成 `endpoint_not_allowlisted`。
- `collaborators/<login>/permission` 的 `<login>` 只认普通用户名（字母数字加连字符，最多 39 位）；bot 账号（`xxx[bot]`）、含下划线的名字走 PraiseZhu。
- 以后要放行更多读命令（`branches`、`release`、`search`、`workflow view` 等），先做影子对比，再在 `classify.mjs` 里逐条加并补测试。
- App 写：`--input <文件>` 由包装器读一次分类、`gh` 稍后再读一次，两次之间文件被改会让校验与实际发送的内容不一致（`--input -` 不受影响：stdin 读一次后原字节转发）；调用方应写完文件再调用、调用期间不再改它。
- App 写：只放行 `DELETE issues/<N>/labels/<名>` 去掉一个标签，名字限于「受管标签」一节的两张名单（受管标签 + 旧门禁标签，前置审查实际在用）；不带名字的 `DELETE issues/<N>/labels` 会清掉该 issue 的**全部**标签（GitHub 语义），前置审查不用，不在白名单，走 PraiseZhu；名单外标签的 `DELETE` 也走 PraiseZhu。
- App 写：`pr review`（命令形式）、`api POST pulls/<N>/comments`（行内评审评论）、`api POST actions/runs/<id>/cancel` 不在白名单，走 PraiseZhu；要放行先补用例再加。
- App 写：写令牌只申请这一类要的权限（`issues` 类两项 write，其它类别一项），`gh` 子命令内部若需要别的读权限（除自动附带的 `metadata: read` 之外）会得到 403，且不会回落；遇到时看日志里的 `category`，再决定是补白名单的形状还是维持走 PraiseZhu。

## 开发

```sh
node --test "mivo/gh-app-router/*.test.mjs"
```

测试里的私钥运行时现生成，假令牌都带 `FAKEKEY`，不提交 PEM、JWT 或 `ghs_` 形态的字面量。`bin/gh` 在 git 里必须是 `100755`（`git add --chmod=+x`）。本目录文件只能互相 import 和用 node 内置模块，因为部署是整份拷走。
