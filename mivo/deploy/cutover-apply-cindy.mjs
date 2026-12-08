export function toCutoverInventory() {
  return {
    "snapshot": "2026-12-02",
    "devinExclusion": {
      "disposition": "不迁移",
      "reason": "用户 2026-12-02 决定 Devin 一律不迁移；验收机定时、Devin QA 自动化及任何在 Devin 上运行的任务保持原样。",
      "coverage": "已核对 8 台可读设备的任务名、执行引擎、工作目录、入口及相关提示词。未见单列的 Devin 验收/QA 定时；不代表 Devin 侧没有任务。Cindy Linux 是休眠机，用户 2026-12-08 定不纳入本次迁移。",
      "exception": "Vigil prio-sync 的 repo-class.json 虽在 acceptance/tools/.prio/ 下，但不属于 Devin，仍登记新仓。"
    },
    "devices": {
      "M4 PRO": 50,
      "M1 MAX": 17,
      "M2 AIR": 7,
      "Playstation": 4,
      "GoogleCloud": 1,
      "M3 MAX": 0,
      "Praise Linux": 0,
      "CindyCloud": 0,
      "Cindy Linux": "休眠不用，用户 2026-12-08 定不纳入；以后重新开机时再查它的定时任务"
    },
    "tasks": [
      {
        "device": "M1 MAX",
        "id": "3a0e3175-7fc5-43b3-92a6-54ac83b2f141",
        "task": "Devin 每日更新、汉化与分发（Devin 汉化管家）",
        "original": "你是 M1 Max 上的「Devin 汉化管家」。只有本伙伴这一条定时，每天北京时间 05:00 检查一次。",
        "next": "你是 M1 Max 上的「Devin 汉化管家」。只有本伙伴这一条定时，每天北京时间 05:00 检查一次。",
        "disposition": "不迁移",
        "reason": "用户 2026-12-02 决定 Devin 一律不迁移。"
      },
      {
        "device": "M4 PRO",
        "id": "26c55155-ce7f-400a-a7c1-30c7a157fbc9",
        "task": "Magpie 值守与 Devin 新模型",
        "original": "Magpie 网关值守。前置检查已发现异常或有新 Devin 模型，细节在 ~/Backups/bwh-vps/state/magpie-check.json",
        "next": "Magpie 网关值守。前置检查已发现异常或有新 Devin 模型，细节在 ~/Backups/bwh-vps/state/magpie-check.json",
        "disposition": "不迁移",
        "reason": "用户 2026-12-02 决定 Devin 一律不迁移。"
      },
      {
        "device": "M4 PRO",
        "id": "358da9b8-1616-48a2-bc2a-4f93ed3c5336",
        "task": "Mivo issue 评估 · 会话归档",
        "original": "1. 读取 /Users/praise/AI-Agent/Claude/projects/Project Mivo Canvas-Plugin/history/loops/issue-agent/session-archive/pending.json，取其中 sessions[].id。这些都是 issue 评估控制器派出、已经交付结果并结束运行的评估会话（标题以「issue 评估」开头）。",
        "next": "1. 读取 /Users/praise/AI-Agent/Claude/projects/Project Mivo Canvas-Plugin/history/loops/issue-agent/session-archive/pending.json，取其中 sessions[].id。这些都是 issue 评估控制器派出、已经交付结果并结束运行的评估会话（标题以「issue 评估」开头）。",
        "disposition": "不迁移"
      },
      {
        "device": "M4 PRO",
        "id": "16fa2277-2296-48b5-b200-4cdc7fde9dbb",
        "task": "worktree 与历史会话秒清",
        "original": "4) `watch/pr-<N>` 兜底：merged-cleanup 只认「当前提交关联的已合并 PR」，本地提交不在合并快照里时会一直判 waiting（案例 pr-1741）。遇到这种用 `~/.local/share/sweeper-gh/bin/gh pr view <N> --repo xindong/mivo-canvas-plugin --json state` 查，MERGED/CLOSED 就跑 node …/workspace/scripts/watch-cleanup.mjs --pr N；OPEN 不动。",
        "next": "对每棵 watch/pr-<N> 工作树，先从该工作树的 Git origin 识别来源仓（xindong/mivo-canvas-plugin 或 xindong/cindy-mivo-plugin）。只用该仓与该 PR 号查询；来源不明或 PR OPEN 时保留，已关闭或已合并交既有 merged-cleanup 门禁，不扩大删除范围。",
        "disposition": "改"
      },
      {
        "device": "M4 PRO",
        "id": "6f20b2c0-0586-4e7a-bf3e-79910588099c",
        "task": "Mivo 新审查机巡检",
        "original": "每一轮都说清:A 类开了哪一单或附上已有进度;B 类做了哪个白名单动作、结果如何;C/D 类建议谁做什么(参考 Mivo 仓 docs/loops/review-pr-setup.md 的「紧急强合」与 ~/mivo-prereview/skill/mivo/README.md「审查失败后怎么重试」;插件仓文档用 gh api -H 'Accept: application/vnd.github.raw' 'repos/xindong/mivo-canvas-plugin/contents/docs/loops/review-pr-setup.md?ref=main' 读)。同一问题还没恢复时只简短更新持续时间和进度。最后调用 schedule_notify_current_run 提醒用户。",
        "next": "每一轮都说清:A 类开了哪一单或附上已有进度;B 类做了哪个白名单动作、结果如何;C/D 类建议谁做什么(参考 Mivo 仓 modules/canvas/docs/loops/review-pr-setup.md 的「紧急强合」与 ~/mivo-prereview/skill/mivo/README.md「审查失败后怎么重试」;插件仓文档用 gh api -H 'Accept: application/vnd.github.raw' 'repos/xindong/cindy-mivo-plugin/contents/modules/canvas/docs/loops/review-pr-setup.md?ref=main' 读)。同一问题还没恢复时只简短更新持续时间和进度。最后调用 schedule_notify_current_run 提醒用户。",
        "disposition": "改"
      },
      {
        "device": "M4 PRO",
        "id": "bd638516-90cd-4051-8036-a31e1342e1a2",
        "task": "每日检查",
        "original": "你是 Mivo 产品规则伙伴。做一次只读的每日检查，规则见 ~/AI-Agent/Codex/plans/2026-11-05-mivo-product-rules-plan.md `1.7、`1.8。仓库 R=xindong/mivo-canvas-plugin。\n第 0 步：上线判断。运行 gh api repos/xindong/mivo-canvas-plugin/contents/docs/product-rules/README.md --jq .name。\n第 1 步：准备只读检出。在你自己的工作目录下维护一个 product-rules-check/ 目录：不存在就 git clone --depth 1 https://github.com/xindong/mivo-canvas-plugin product-rules-check；存在就在里面 git fetch --depth 1 origin main 后 git reset --hard origin/main。只在这个目录里这样做，不碰其它目录。",
        "next": "你是 Mivo 产品规则伙伴。做一次只读的每日检查，规则见 ~/AI-Agent/Codex/plans/2026-11-05-mivo-product-rules-plan.md `1.7、`1.8。仓库 R=xindong/mivo-canvas-plugin。\n第 0 步：上线判断。运行 gh api repos/xindong/mivo-canvas-plugin/contents/docs/product-rules/README.md --jq .name。\n第 1 步：准备只读检出。在你自己的工作目录下维护一个 product-rules-check/ 目录：不存在就 git clone --depth 1 https://github.com/xindong/mivo-canvas-plugin product-rules-check；存在就在里面 git fetch --depth 1 origin main 后 git reset --hard origin/main。只在这个目录里这样做，不碰其它目录。",
        "disposition": "保留"
      },
      {
        "device": "M4 PRO",
        "id": "0543eabd-4aea-45af-ba33-f2cf69bf19ec",
        "task": "周报",
        "original": "规则目录没上线时（gh api repos/xindong/mivo-canvas-plugin/contents/docs/product-rules/README.md 读不到），只写 3 行：沉淀计划的总 issue 和各子 issue 的状态（开着/已合入）、谁在推进、下一步卡在哪。找不到总 issue 就写「还没开 issue」。",
        "next": "规则目录没上线时（gh api repos/xindong/mivo-canvas-plugin/contents/docs/product-rules/README.md 读不到），只写 3 行：沉淀计划的总 issue 和各子 issue 的状态（开着/已合入）、谁在推进、下一步卡在哪。找不到总 issue 就写「还没开 issue」。",
        "disposition": "保留"
      },
      {
        "device": "M4 PRO",
        "id": "b44bd5d2-0567-4e03-80cf-caac3f39b9f6",
        "task": "每日同步与收口",
        "original": "  4) 兜底：watch/pr-<N> 用 ~/.local/share/sweeper-gh/bin/gh 查状态（xindong/mivo-canvas-plugin），MERGED/CLOSED 的跑 watch-cleanup.mjs --pr N；OPEN 不动。",
        "next": "对每棵 watch/pr-<N> 工作树，先从该工作树的 Git origin 识别来源仓（xindong/mivo-canvas-plugin 或 xindong/cindy-mivo-plugin）。只用该仓与该 PR 号查询；来源不明或 PR OPEN 时保留，已关闭或已合并交既有 merged-cleanup 门禁，不扩大删除范围。",
        "disposition": "改"
      },
      {
        "device": "M4 PRO",
        "id": "643282e4-d5c9-41b1-883b-1db8950a9a44",
        "task": "每日同步与收口",
        "original": "  4) 兜底：watch/pr-<N> 用 ~/.local/share/sweeper-gh/bin/gh 查状态（xindong/mivo-canvas-plugin），MERGED/CLOSED 的跑 watch-cleanup.mjs --pr N；OPEN 不动。",
        "next": "对每棵 watch/pr-<N> 工作树，先从该工作树的 Git origin 识别来源仓（xindong/mivo-canvas-plugin 或 xindong/cindy-mivo-plugin）。只用该仓与该 PR 号查询；来源不明或 PR OPEN 时保留，已关闭或已合并交既有 merged-cleanup 门禁，不扩大删除范围。",
        "disposition": "改"
      },
      {
        "device": "M1 MAX",
        "id": "f5a757db-da72-4f15-93ec-9945e0dd8864",
        "task": "PR #2985",
        "original": "Follow https://github.com/xindong/mivo-canvas-plugin/pull/2985 with the pr Skill of Cindy's GitHub plugin (background round): load it first (in Claude Code it sits under the plugin `cindy-plugin-cindy-github`; if this session does not offer it, read /Users/praise/Library/Application Support/CindyGlobal/owners/df571e02df2913aaa537/ghost-install-state/agent-skills/skills/cindy-github--pr/SKILL.md) and follow its section 5. Checkout: /Users/praise/AI-Agent/Claude/projects/Project Mivo Canvas-Plugin/.cindy-worktrees/curious-lamarr (branch cindy/curious-lamarr).",
        "next": "Follow https://github.com/xindong/mivo-canvas-plugin/pull/2985 with the pr Skill of Cindy's GitHub plugin (background round): load it first (in Claude Code it sits under the plugin `cindy-plugin-cindy-github`; if this session does not offer it, read /Users/praise/Library/Application Support/CindyGlobal/owners/df571e02df2913aaa537/ghost-install-state/agent-skills/skills/cindy-github--pr/SKILL.md) and follow its section 5. Checkout: /Users/praise/AI-Agent/Claude/projects/Project Mivo Canvas-Plugin/.cindy-worktrees/curious-lamarr (branch cindy/curious-lamarr).",
        "disposition": "保留"
      },
      {
        "device": "M1 MAX",
        "id": "08c71ac7-53a4-4828-a4c9-c1efb9980800",
        "task": "#3026 保存优化：跟进 CI、审查与合并",
        "original": "用 Cindy GitHub 插件的 pr 技能跟进 https://github.com/xindong/mivo-canvas-plugin/pull/3026（后台轮次）。先加载 pr 技能；若未出现在当前技能清单，读 \"/Users/praise/Library/Application Support/CindyGlobal/owners/df571e02df2913aaa537/ghost-install-state/skill-snapshots/cindy-github/3cd49f51-d714-4b8e-b6c4-14d62f46501e/skills/pr/SKILL.md\"，按第 5 节执行。工作树：\"/Users/praise/AI-Agent/Claude/projects/Project Mivo Canvas-Plugin/.cindy-worktrees/cheerful-mendeleev\"（分支 cindy/cheerful-mendeleev）。PR 卡片：8cb0f41b-3f43-4dfa-ab29-1a1ef919f7ec。",
        "next": "用 Cindy GitHub 插件的 pr 技能跟进 https://github.com/xindong/mivo-canvas-plugin/pull/3026（后台轮次）。先加载 pr 技能；若未出现在当前技能清单，读 \"/Users/praise/Library/Application Support/CindyGlobal/owners/df571e02df2913aaa537/ghost-install-state/skill-snapshots/cindy-github/3cd49f51-d714-4b8e-b6c4-14d62f46501e/skills/pr/SKILL.md\"，按第 5 节执行。工作树：\"/Users/praise/AI-Agent/Claude/projects/Project Mivo Canvas-Plugin/.cindy-worktrees/cheerful-mendeleev\"（分支 cindy/cheerful-mendeleev）。PR 卡片：8cb0f41b-3f43-4dfa-ab29-1a1ef919f7ec。",
        "disposition": "保留"
      },
      {
        "device": "M1 MAX",
        "id": "ee934fdc-41c3-4c37-acb9-d5cd4d6e1a37",
        "task": "PR #3031",
        "original": "Follow https://github.com/xindong/mivo-canvas-plugin/pull/3031 with the PR Skill (background round). Read /Users/praise/Library/Application Support/CindyGlobal/owners/df571e02df2913aaa537/ghost-install-state/agent-skills/skills/cindy-github--pr/SKILL.md and follow section 5. PR card: 19f2abed-3cb0-4592-8556-a0595e6958fd. Respect the user’s instructions in this task.",
        "next": "Follow https://github.com/xindong/mivo-canvas-plugin/pull/3031 with the PR Skill (background round). Read /Users/praise/Library/Application Support/CindyGlobal/owners/df571e02df2913aaa537/ghost-install-state/agent-skills/skills/cindy-github--pr/SKILL.md and follow section 5. PR card: 19f2abed-3cb0-4592-8556-a0595e6958fd. Respect the user’s instructions in this task.",
        "disposition": "保留"
      },
      {
        "device": "M1 MAX",
        "id": "e7951ba7-852f-41b2-87c2-1557240da215",
        "task": "PR #3039",
        "original": "跟进 https://github.com/xindong/mivo-canvas-plugin/pull/3039（Cindy GitHub 插件后台轮次）。先加载 pr 技能并执行第 5 节；如当前会话未提供，读取 /Users/praise/Library/Application Support/CindyGlobal/owners/df571e02df2913aaa537/ghost-install-state/agent-skills/skills/cindy-github--pr/SKILL.md。工作树：/Users/praise/AI-Agent/Claude/projects/Project Mivo Canvas-Plugin/.cindy-worktrees/earnest-hodgkin（本地分支 cindy/earnest-hodgkin，PR 远端分支 cindy/clever-morse）。PR card: 18815048-01da-49a5-987d-95abe9e41358。只修当前提交的 CI 失败和核实成立的 P0/P1/P2（审查机、Greptile）；先核对 head 和分支，仅写本会话工作树与仓库 _tmp/；交接 docs/pr/3039/ 随代码更新。新工作树首次需 npm ci；推送前跑 npx tsc -b、npm run lint 和受影响定向测试，通过仓库门禁后每轮只执行一次 git push origin HEAD:cindy/clever-morse，不开新 PR、不强推、不合并、不 Approve、不碰实机或作品库、不删除未入库文件或清理别人的工作树。若确认合并或关闭，停止当前跟进并通过 send_to_session 向 lead 4df47f68-ebb8-4414-8f01-d37b8b0ab3b7 回报实际状态、链接与目标分支。",
        "next": "跟进 https://github.com/xindong/mivo-canvas-plugin/pull/3039（Cindy GitHub 插件后台轮次）。先加载 pr 技能并执行第 5 节；如当前会话未提供，读取 /Users/praise/Library/Application Support/CindyGlobal/owners/df571e02df2913aaa537/ghost-install-state/agent-skills/skills/cindy-github--pr/SKILL.md。工作树：/Users/praise/AI-Agent/Claude/projects/Project Mivo Canvas-Plugin/.cindy-worktrees/earnest-hodgkin（本地分支 cindy/earnest-hodgkin，PR 远端分支 cindy/clever-morse）。PR card: 18815048-01da-49a5-987d-95abe9e41358。只修当前提交的 CI 失败和核实成立的 P0/P1/P2（审查机、Greptile）；先核对 head 和分支，仅写本会话工作树与仓库 _tmp/；交接 docs/pr/3039/ 随代码更新。新工作树首次需 npm ci；推送前跑 npx tsc -b、npm run lint 和受影响定向测试，通过仓库门禁后每轮只执行一次 git push origin HEAD:cindy/clever-morse，不开新 PR、不强推、不合并、不 Approve、不碰实机或作品库、不删除未入库文件或清理别人的工作树。若确认合并或关闭，停止当前跟进并通过 send_to_session 向 lead 4df47f68-ebb8-4414-8f01-d37b8b0ab3b7 回报实际状态、链接与目标分支。",
        "disposition": "保留"
      },
      {
        "device": "M1 MAX",
        "id": "f124b4d2-191c-4ddf-a2a3-724d15ec3039",
        "task": "PR #3044",
        "original": "使用 PR 技能跟进 https://github.com/xindong/mivo-canvas-plugin/pull/3044（后台轮次）。先阅读 /Users/praise/Library/Application Support/CindyGlobal/owners/df571e02df2913aaa537/ghost-install-state/agent-skills/skills/cindy-github--pr/SKILL.md 并按第 5 节执行。PR 卡片：c37ede6d-8cd0-4613-b3a4-f3379e893e9e。遵守本任务中的用户指示，并保持使用本任务与用户的语言回复和通知，不要因技能文档或检查器输出为英文而切换成英文。\n工作树：本任务已有工作树（分支 cindy/eager-babbage，推送用 git push origin HEAD:cindy/eager-babbage）。批准执行子 issue xindong/mivo-canvas-plugin#3042，lead 会话 5c3d324c-0420-4c8c-a643-e80102cfc565。只修当前 head 的 CI 失败和确认成立的 P0/P1/P2（含审查机 review-pr 与 Greptile 意见）；每次推送前跑 npx tsc -b、npm run lint 和受影响的定向测试，交接 docs/pr/3044/ 随代码同步，一轮只推一次；存量测试断言不删不改。不合并、不开自动合并、不 Approve、不强推、不转回 Draft、不改子 issue 范围和验收标准。合并由 Mivo 合并伙伴/lead 处理。PR 合并或关闭后停止本跟进。",
        "next": "使用 PR 技能跟进 https://github.com/xindong/mivo-canvas-plugin/pull/3044（后台轮次）。先阅读 /Users/praise/Library/Application Support/CindyGlobal/owners/df571e02df2913aaa537/ghost-install-state/agent-skills/skills/cindy-github--pr/SKILL.md 并按第 5 节执行。PR 卡片：c37ede6d-8cd0-4613-b3a4-f3379e893e9e。遵守本任务中的用户指示，并保持使用本任务与用户的语言回复和通知，不要因技能文档或检查器输出为英文而切换成英文。\n工作树：本任务已有工作树（分支 cindy/eager-babbage，推送用 git push origin HEAD:cindy/eager-babbage）。批准执行子 issue xindong/mivo-canvas-plugin#3042，lead 会话 5c3d324c-0420-4c8c-a643-e80102cfc565。只修当前 head 的 CI 失败和确认成立的 P0/P1/P2（含审查机 review-pr 与 Greptile 意见）；每次推送前跑 npx tsc -b、npm run lint 和受影响的定向测试，交接 docs/pr/3044/ 随代码同步，一轮只推一次；存量测试断言不删不改。不合并、不开自动合并、不 Approve、不强推、不转回 Draft、不改子 issue 范围和验收标准。合并由 Mivo 合并伙伴/lead 处理。PR 合并或关闭后停止本跟进。",
        "disposition": "保留"
      },
      {
        "device": "M1 MAX",
        "id": "5865ecc5-9f6f-43e4-b5ea-c412749ff0ea",
        "task": "PR #3065",
        "original": "Follow https://github.com/xindong/mivo-canvas-plugin/pull/3065 with the pr Skill of Cindy's GitHub plugin (background round): load it first (in Claude Code it sits under the plugin `cindy-plugin-cindy-github`; if this session does not offer it, read /Users/praise/Library/Application Support/CindyGlobal/owners/df571e02df2913aaa537/ghost-install-state/agent-skills/skills/cindy-github--pr/SKILL.md) and follow its section 5. Checkout: /Users/praise/AI-Agent/Claude/projects/Project Mivo Canvas-Plugin/.cindy-worktrees/amazing-stallman (local branch cindy/amazing-stallman; PR head branch feat/3064-session-canvas-follow-switch, push with `git push origin HEAD:feat/3064-session-canvas-follow-switch`). PR card: f72f1c49-5626-4cd2-bde5-9cedb4118c6c. Limits from the lead: fix only confirmed P0/P1/P2 (incl. server review-pr findings); existing tests may only be added to, not changed (fixtures only); never merge (merge partner / maintainers merge); never force push; do not use the PraiseZhu account to Approve.",
        "next": "Follow https://github.com/xindong/mivo-canvas-plugin/pull/3065 with the pr Skill of Cindy's GitHub plugin (background round): load it first (in Claude Code it sits under the plugin `cindy-plugin-cindy-github`; if this session does not offer it, read /Users/praise/Library/Application Support/CindyGlobal/owners/df571e02df2913aaa537/ghost-install-state/agent-skills/skills/cindy-github--pr/SKILL.md) and follow its section 5. Checkout: /Users/praise/AI-Agent/Claude/projects/Project Mivo Canvas-Plugin/.cindy-worktrees/amazing-stallman (local branch cindy/amazing-stallman; PR head branch feat/3064-session-canvas-follow-switch, push with `git push origin HEAD:feat/3064-session-canvas-follow-switch`). PR card: f72f1c49-5626-4cd2-bde5-9cedb4118c6c. Limits from the lead: fix only confirmed P0/P1/P2 (incl. server review-pr findings); existing tests may only be added to, not changed (fixtures only); never merge (merge partner / maintainers merge); never force push; do not use the PraiseZhu account to Approve.",
        "disposition": "保留"
      },
      {
        "device": "M4 PRO",
        "id": "362e1dfd-926c-4cc5-ba74-4c91eb611f89",
        "task": "生命线 v3 定时检查",
        "disposition": "不迁移",
        "original": "生命线 v3 定时检查（只跑脚本）：每 3 小时读夜巡、main CI 与用户报单，推进 v3 台账；需要调查或修复时把待办逐件交给 Mini 上的 Bug Doctor 伙伴（ownerSessionId，按 scripts/loops/lifeline/owner-prompt.md；只修确认的 P0/P1，只开 Draft PR，不合并、不发布）。配置：_ops/lifeline-v3/config.json；回退记录：_ops/lifeline-v3/rollback-old-schedules-2026-10-25.json、config.before-owner-20261025.json。",
        "next": "生命线 v3 定时检查（只跑脚本）：每 3 小时读夜巡、main CI 与用户报单，推进 v3 台账；需要调查或修复时把待办逐件交给 Mini 上的 Bug Doctor 伙伴（ownerSessionId，按 scripts/loops/lifeline/owner-prompt.md；只修确认的 P0/P1，只开 Draft PR，不合并、不发布）。配置：_ops/lifeline-v3/config.json；回退记录：_ops/lifeline-v3/rollback-old-schedules-2026-10-25.json、config.before-owner-20261025.json。"
      },
      {
        "device": "M4 PRO",
        "id": "34e4125d-73a7-4786-8028-1d816654577f",
        "task": "生命线 v3 Slack 提醒",
        "disposition": "不迁移",
        "original": "生命线 v3 Slack 提醒（只跑脚本，不调用模型）：每 10 分钟由前置检查判断有没有要发的通报或要记录的决定，有才用 Mivo 发到 #mivo-canvas-qa。凭据在 _ops/lifeline-v3/state/notify/notify.env。",
        "next": "生命线 v3 Slack 提醒（只跑脚本，不调用模型）：每 10 分钟由前置检查判断有没有要发的通报或要记录的决定，有才用 Mivo 发到 #mivo-canvas-qa。凭据在 _ops/lifeline-v3/state/notify/notify.env。"
      },
      {
        "device": "M4 PRO",
        "id": "46cc908a-8e41-4de9-8698-8fa64ebe19a1",
        "task": "Mivo watcher v2 发现器",
        "disposition": "不迁移",
        "original": "<runtime>/env DEVELOPER_DIR=/Library/Developer/CommandLineTools MIVO_WATCHER_LIVE=1 \"MIVO_WATCHER_HOME=~/projects/Project Mivo Canvas-Plugin/_ops/mivo-watcher\" MIVO_NODE_BIN=<runtime>/node GH_BIN=~/mivo-gh-router/praisewatch/bin/gh <runtime>/python3 \"~/projects/Project Mivo Canvas-Plugin/_ops/mivo-watcher/bin/mivo-watch-script.py\" --mode discover",
        "next": "<runtime>/env DEVELOPER_DIR=/Library/Developer/CommandLineTools MIVO_WATCHER_LIVE=1 \"MIVO_WATCHER_HOME=~/projects/Project Mivo Canvas-Plugin/_ops/mivo-watcher\" MIVO_NODE_BIN=<runtime>/node GH_BIN=~/mivo-gh-router/praisewatch/bin/gh <runtime>/python3 \"~/projects/Project Mivo Canvas-Plugin/_ops/mivo-watcher/bin/mivo-watch-script.py\" --mode discover"
      },
      {
        "device": "M4 PRO",
        "id": "15e5b571-ee9b-4822-844e-74ef7306029a",
        "task": "Cindy watcher 发现器",
        "disposition": "保留",
        "original": "<runtime>/env DEVELOPER_DIR=/Library/Developer/CommandLineTools CINDY_WATCHER_LIVE=1 \"CINDY_WATCHER_HOME=~/projects/Project CINDY/_ops/cindy-watcher\" CINDY_NODE_BIN=<runtime>/node GH_BIN=~/mivo-gh-router/praisewatch/bin/gh <runtime>/python3 \"~/projects/Project CINDY/_ops/cindy-watcher/bin/cindy-watch-script.py\" --mode discover",
        "next": "<runtime>/env DEVELOPER_DIR=/Library/Developer/CommandLineTools CINDY_WATCHER_LIVE=1 \"CINDY_WATCHER_HOME=~/projects/Project CINDY/_ops/cindy-watcher\" CINDY_NODE_BIN=<runtime>/node GH_BIN=~/mivo-gh-router/praisewatch/bin/gh <runtime>/python3 \"~/projects/Project CINDY/_ops/cindy-watcher/bin/cindy-watch-script.py\" --mode discover"
      },
      {
        "device": "M4 PRO",
        "id": "1c1f11bb-354d-4540-aead-dc1a1eef2546",
        "task": "Mivo issue 评估 · 主用 Cindy AI",
        "disposition": "不迁移",
        "original": "~/.cargo/bin/node scripts/loops/issue-agent/run.mjs cindy-tick --config \"~/projects/Project Mivo Canvas-Plugin/history/loops/issue-agent/runtime-primary.json\"",
        "next": "~/.cargo/bin/node scripts/loops/issue-agent/run.mjs cindy-tick --config \"~/projects/Project Mivo Canvas-Plugin/history/loops/issue-agent/runtime-primary.json\""
      },
      {
        "device": "M4 PRO",
        "id": "1f408c10-4857-43d7-9179-2a76c8526732",
        "task": "Mivo issue 评估 · 备用 Art Cindy",
        "disposition": "不迁移",
        "original": "~/.cargo/bin/node scripts/loops/issue-agent/run.mjs cindy-tick --config \"~/projects/Project Mivo Canvas-Plugin/history/loops/issue-agent/runtime-fallback.json\"",
        "next": "~/.cargo/bin/node scripts/loops/issue-agent/run.mjs cindy-tick --config \"~/projects/Project Mivo Canvas-Plugin/history/loops/issue-agent/runtime-fallback.json\""
      },
      {
        "device": "M4 PRO",
        "id": "4eb48274-eedc-49cf-bff7-48761d22eab6",
        "task": "Mivo issue 评估 · 暂停提醒",
        "disposition": "不迁移",
        "original": "~/.cargo/bin/node scripts/pause-alert.mjs",
        "next": "~/.cargo/bin/node scripts/pause-alert.mjs"
      },
      {
        "device": "M4 PRO",
        "id": "6bc99ee0-cbc5-4844-ba26-60ffff13c1a1",
        "task": "Mivo 审查机每天换版本",
        "disposition": "核对",
        "original": "env DEVELOPER_DIR=/Library/Developer/CommandLineTools node ~/mivo-prereview/skill/mivo/deploy/auto-update.mjs --cindy-script",
        "next": "env DEVELOPER_DIR=/Library/Developer/CommandLineTools node ~/mivo-prereview/skill/mivo/deploy/auto-update.mjs --cindy-script",
        "check": "入口不变；验证不传 --repo 时取实例 workflowRepo，切换期间暂停换版本。"
      },
      {
        "device": "M4 PRO",
        "id": "5fbe41fb-025a-4b5c-bd9f-4ff8aa6c0484",
        "task": "审查机主审模型",
        "disposition": "核对",
        "original": "   node ~/mivo-prereview/skill/mivo/models/switch.mjs --role primary --model '<model>' --effort '<effort>' --provider '<providerId>' --detach",
        "next": "   node ~/mivo-prereview/skill/mivo/models/switch.mjs --role primary --model '<model>' --effort '<effort>' --provider '<providerId>' --detach",
        "check": "入口不变；验证不传 --repo 时取实例 workflowRepo，切换期间暂停换版本。"
      },
      {
        "device": "M4 PRO",
        "id": "b049c384-91bf-43fa-ac83-ec3595c823cb",
        "task": "审查机备用模型",
        "disposition": "核对",
        "original": "   node ~/mivo-prereview/skill/mivo/models/switch.mjs --role fallback --model '<model>' --effort '<effort>' --provider '<providerId>' --detach",
        "next": "   node ~/mivo-prereview/skill/mivo/models/switch.mjs --role fallback --model '<model>' --effort '<effort>' --provider '<providerId>' --detach",
        "check": "入口不变；验证不传 --repo 时取实例 workflowRepo，切换期间暂停换版本。"
      },
      {
        "device": "M4 PRO",
        "id": "03061eef-9a48-46fb-93aa-e71a5e809d3f",
        "task": "审查机核对员模型",
        "disposition": "核对",
        "original": "   node ~/mivo-prereview/skill/mivo/models/switch.mjs --role verifier --model '<model>' --effort '<effort>' --provider '<providerId>' --detach",
        "next": "   node ~/mivo-prereview/skill/mivo/models/switch.mjs --role verifier --model '<model>' --effort '<effort>' --provider '<providerId>' --detach",
        "check": "入口不变；验证不传 --repo 时取实例 workflowRepo，切换期间暂停换版本。"
      },
      {
        "device": "M4 PRO",
        "id": "5c76cf5f-2e93-4bcd-b64e-e89fce9cdc71",
        "task": "Mivo watcher 通知",
        "disposition": "不迁移",
        "original": "<runtime>/env \"MIVO_WATCHER_HOME=~/projects/Project Mivo Canvas-Plugin/_ops/mivo-watcher\" <runtime>/node \"~/projects/Project Mivo Canvas-Plugin/_ops/mivo-watcher/bin/notify.mjs\" emit --home \"~/projects/Project Mivo Canvas-Plugin/_ops/mivo-watcher\"",
        "next": "<runtime>/env \"MIVO_WATCHER_HOME=~/projects/Project Mivo Canvas-Plugin/_ops/mivo-watcher\" <runtime>/node \"~/projects/Project Mivo Canvas-Plugin/_ops/mivo-watcher/bin/notify.mjs\" emit --home \"~/projects/Project Mivo Canvas-Plugin/_ops/mivo-watcher\""
      },
      {
        "device": "M4 PRO",
        "id": "3e2fe244-c141-4e9a-aff2-f7876410de97",
        "task": "Cindy watcher 通知",
        "disposition": "保留",
        "original": "<runtime>/env \"CINDY_WATCHER_HOME=~/projects/Project CINDY/_ops/cindy-watcher\" <runtime>/node \"~/projects/Project CINDY/_ops/cindy-watcher/bin/notify.mjs\" emit --home \"~/projects/Project CINDY/_ops/cindy-watcher\"",
        "next": "<runtime>/env \"CINDY_WATCHER_HOME=~/projects/Project CINDY/_ops/cindy-watcher\" <runtime>/node \"~/projects/Project CINDY/_ops/cindy-watcher/bin/notify.mjs\" emit --home \"~/projects/Project CINDY/_ops/cindy-watcher\""
      },
      {
        "device": "M4 PRO",
        "id": "12fe125a-3088-45aa-a021-d9420d30e698",
        "task": "合并引擎巡检（脚本，零 token）",
        "disposition": "核对",
        "original": "<runtime>/env PRAISE_MERGE_CONFIG=~/praise-merge-runtime/config PRAISE_MERGE_PARTNER_SESSION=a9f5c655-3fe5-44d4-84b4-9fcefab4cc26 <runtime>/node scripts/cindy-tick.mjs",
        "next": "<runtime>/env PRAISE_MERGE_CONFIG=~/praise-merge-runtime/config PRAISE_MERGE_PARTNER_SESSION=a9f5c655-3fe5-44d4-84b4-9fcefab4cc26 <runtime>/node scripts/cindy-tick.mjs"
      },
      {
        "device": "M4 PRO",
        "id": "a7208560-f469-4d0a-a1ea-8f25eb14a3a3",
        "task": "Mivo 审查机值守 · 整理记忆",
        "disposition": "保留",
        "original": "cindy-node-script \"../.memory-review-check-v1.cjs\"",
        "next": "cindy-node-script \"../.memory-review-check-v1.cjs\""
      },
      {
        "device": "M4 PRO",
        "id": "38d1c0aa-4fb1-4a6b-bf96-54b76d8db068",
        "task": "自动修复闭环跟进",
        "disposition": "核对",
        "original": "自动修复闭环跟进:台账 ~/mivo-prereview/monitor/state/autofix-ledger.jsonl 里有未闭环的单子(前置检查已确认)。读 ~/AI-Agent/Claude/reference/mivo-prereview/companion-autofix-loop-v2-2026-11-06.md 的【闭环流程】,按每单最后一个 stage 推进一步或几步,每推进一步就在台账追加一行。本轮没有任何一单前进、也没有需要主人做的事,就调用 schedule_silence_current_run 静默结束;有合并、上线、回滚、关单、找主人这几类事件,用简体中文说人话播报后调用 schedule_notify_current_run。",
        "next": "自动修复闭环跟进:台账 ~/mivo-prereview/monitor/state/autofix-ledger.jsonl 里有未闭环的单子(前置检查已确认)。读 ~/AI-Agent/Claude/reference/mivo-prereview/companion-autofix-loop-v2-2026-11-06.md 的【闭环流程】,按每单最后一个 stage 推进一步或几步,每推进一步就在台账追加一行。本轮没有任何一单前进、也没有需要主人做的事,就调用 schedule_silence_current_run 静默结束;有合并、上线、回滚、关单、找主人这几类事件,用简体中文说人话播报后调用 schedule_notify_current_run。",
        "check": "核对参考文档和新旧闭环台账，不将旧仓待办套用到新仓。"
      },
      {
        "device": "M4 PRO",
        "id": "29fb0ff5-9423-4770-bf7e-046b7386baac",
        "task": "服务器审查机晨报",
        "disposition": "核对",
        "original": "读 ~/AI-Agent/Claude/reference/mivo-prereview/companion-autofix-loop-v2-2026-11-06.md 末尾「每天早上换版本之后的跟进」一节，照着做，用简体中文汇报版本是否一致和槽位是否正常，全部正常也要报。",
        "next": "读 ~/AI-Agent/Claude/reference/mivo-prereview/companion-autofix-loop-v2-2026-11-06.md 末尾「每天早上换版本之后的跟进」一节，照着做，用简体中文汇报版本是否一致和槽位是否正常，全部正常也要报。",
        "check": "核对参考文档和新旧闭环台账，不将旧仓待办套用到新仓。"
      },
      {
        "device": "M4 PRO",
        "id": "dd53d004-15f3-4935-8ca6-1190733136e1",
        "task": "Bug Doctor · 整理记忆",
        "disposition": "不迁移",
        "original": "cindy-node-script \"../.memory-review-check-v1.cjs\"",
        "next": "cindy-node-script \"../.memory-review-check-v1.cjs\""
      },
      {
        "device": "M4 PRO",
        "id": "a705f239-ea97-4516-aa5b-9c7506d24ffa",
        "task": "Mivo 产品规则 · 整理记忆",
        "disposition": "不迁移",
        "original": "cindy-node-script \"../.memory-review-check-v1.cjs\"",
        "next": "cindy-node-script \"../.memory-review-check-v1.cjs\""
      },
      {
        "device": "M4 PRO",
        "id": "896da706-b46f-455c-b1c4-21966c461845",
        "task": "Merge Star · 整理记忆",
        "disposition": "保留",
        "original": "cindy-node-script \"../.memory-review-check-v1.cjs\"",
        "next": "cindy-node-script \"../.memory-review-check-v1.cjs\""
      },
      {
        "device": "M4 PRO",
        "id": "d1d40b75-c4f4-4935-a595-1dc63e6c3bcd",
        "task": "每日自检",
        "disposition": "核对",
        "original": "用 praise-merge-partner 技能，按『每日自检』一行做；输出 ok 就安静结束",
        "next": "用 praise-merge-partner 技能，按『每日自检』一行做；输出 ok 就安静结束"
      },
      {
        "device": "M4 PRO",
        "id": "597d2f89-37eb-4a5c-94b2-2295919c205d",
        "task": "全设备总扫地僧 · 7×24 巡检与简报",
        "disposition": "核对",
        "original": "node ~/tools/worktree-patrol/scripts/schedule-checks/fleet-sweeper-hook.mjs",
        "next": "node ~/tools/worktree-patrol/scripts/schedule-checks/fleet-sweeper-hook.mjs"
      },
      {
        "device": "M4 PRO",
        "id": "6d7c2647-20dd-4493-94e0-1074423e2859",
        "task": "PR 总管巡检",
        "disposition": "核对",
        "original": "STEWARD_PROFILE=\"$HOME/.config/pr-steward/profile.json\" python3 -B watchers/steward/bin/steward-script.py",
        "next": "STEWARD_PROFILE=\"$HOME/.config/pr-steward/profile.json\" python3 -B watchers/steward/bin/steward-script.py",
        "check": "核对同一份 profile 的 repos、botScopes，不启第二份巡检。"
      },
      {
        "device": "M4 PRO",
        "id": "ba78e3b7-f824-49c7-91d2-cdab8ab82adc",
        "task": "全设备会话归档（PR 已结束）",
        "disposition": "核对",
        "original": "node scripts/fleet-sweeper.mjs archive-list",
        "next": "node scripts/fleet-sweeper.mjs archive-list"
      }
    ],
    "mini": [
      {
        "name": "前置审查实例 / LaunchAgent",
        "path": "~/mivo-prereview/{config/mivo.json,repos/mivo,state/mivo}；~/Library/LaunchAgents/com.mivo.prereview.mivo.plist",
        "disposition": "改"
      },
      {
        "name": "PraiseBuild",
        "path": "~/mivo-gh-router/praisebuild/config.json",
        "disposition": "改"
      },
      {
        "name": "审查机监控",
        "path": "~/mivo-prereview/monitor/scripts/schedule-checks/{mivo,mivo-2,autofix-followup}.mjs；monitor/scripts/praisebuild-write/pb.mjs 固定写 Review-PR",
        "disposition": "核对"
      },
      {
        "name": "合并伙伴",
        "path": "~/praise-merge-runtime/{VERSION,config/policy.json}",
        "disposition": "改"
      },
      {
        "name": "PR 总管",
        "path": "~/.config/pr-steward/profile.json",
        "disposition": "改"
      },
      {
        "name": "扫地僧",
        "path": "bot_1792783177411_ze41n4/workspace/scripts/watch-cleanup.mjs",
        "disposition": "改"
      },
      {
        "name": "生命线 v3",
        "path": "_ops/lifeline-v3/config.json；独立旧仓 worktree",
        "disposition": "不迁移"
      },
      {
        "name": "Bug Doctor",
        "path": "_ops/mivo-canvas-plugin/scripts/loops/dashboard/serve.mjs；旧仓修复入口",
        "disposition": "不迁移"
      },
      {
        "name": "issue 评估",
        "path": "_ops/issue-agent-{live,code}；history/loops/issue-agent/runtime-{primary,fallback}.json",
        "disposition": "不迁移"
      },
      {
        "name": "产品规则伙伴",
        "path": "bot_1793900094540_m0fggd/workspace/product-rules-check",
        "disposition": "不迁移"
      },
      {
        "name": "验收机",
        "path": "~/mivo-prereview/{praise-qa-gh.sh,check-queue.sh}",
        "disposition": "不迁移",
        "reason": "用户 2026-12-02 决定 Devin 和其验收机不迁移；两文件原样保留，不查询 Praise QA 的新仓安装。"
      },
      {
        "name": "Vigil prio-sync",
        "path": "~/acceptance/tools/.prio/repo-class.json（可用 prioRepoClassFile 指定实际路径）",
        "disposition": "改",
        "reason": "任务看板优先级同步不属于 Devin，新仓沿用老仓分类。"
      },
      {
        "name": "Mivo watcher / PraiseWatch / PraiseTriage",
        "path": "_ops/mivo-watcher；~/mivo-gh-router/{praisewatch,praisetriage}/config.json",
        "disposition": "不迁移"
      }
    ],
    "external": [
      {
        "repo": "PraiseZhu/project-skills",
        "issue": 58,
        "files": [
          "archive/pr-autopilot/deploy/README.md:10；54, 60, 106, 224, 262, 267, 283, 334",
          "archive/pr-autopilot/scripts/ui-paths/registry.mivo-plugin.json:2；4",
          "archive/pr-autopilot/skills/submit-pr/references/phase1-checks.md:19；21",
          "archive/pr-autopilot/skills/submit-pr/SKILL.md:947",
          "archive/task-priority/vendor/pr-autopilot/scripts/ui-paths/registry.mivo-plugin.json:2；4",
          "README.md:197",
          "skills/approve-exec/evolution/ledger.json:74；320, 333, 385, 398",
          "skills/approve-exec/README.md:23",
          "skills/approve-exec/repo-cards/xindong__mivo-canvas-plugin.json:3；21",
          "skills/approve-exec/scripts/batch.mjs:45",
          "skills/approve-exec/SKILL.md:87",
          "skills/approve-exec/tests/batch.test.mjs:212；364, 391",
          "skills/approve-exec/tests/check-pr.test.mjs:201",
          "skills/approve-exec/tests/event.test.mjs:68",
          "skills/approve-exec/tests/fixtures/replay/README.md:5；6",
          "skills/approve-exec/tests/fixtures/replay/xindong__mivo-canvas-plugin__2089.json:1",
          "skills/approve-exec/tests/fixtures/replay/xindong__mivo-canvas-plugin__2214.json:1",
          "skills/approve-exec/tests/fixtures/watcher-cards/xindong__mivo-canvas-plugin.json:3",
          "skills/approve-exec/tests/issue-run.test.mjs:249",
          "skills/approve-exec/tests/recheck.test.mjs:2；72",
          "skills/approve-exec/tests/reconcile.test.mjs:88",
          "skills/approve-exec/tests/replay-2089.test.mjs:1；14, 17",
          "skills/approve-exec/tests/replay-capture.test.mjs:13；14, 42, 58",
          "skills/approve-exec/tests/repo-card.test.mjs:10；18, 26, 34, 43, 52, 58",
          "skills/approve-exec/tests/skill-doc.test.mjs:185",
          "skills/issue-assess/references/mivo-context.md:7",
          "skills/pr-merge/scripts/build-request.mjs:14",
          "skills/pr-merge/scripts/build-request.test.mjs:10；175, 176",
          "skills/pr-merge/SKILL.md:3；12, 52, 144",
          "skills/pr-progress/scripts/progress.mjs:74；80",
          "skills/pr-progress/scripts/progress.test.mjs:25；108, 236, 280, 282, 283, 286, 287, 288, 292, 305, 318, 356, 381, 430, 432–435",
          "skills/pr-progress/SKILL.md:69",
          "skills/review-pr/config/pr-rules.json:2",
          "skills/review-pr/references/rule-map.md:1",
          "skills/review-pr/scripts/ci-status.test.mjs:108；117",
          "skills/review-pr/scripts/gh-read-route.mjs:60",
          "skills/review-pr/scripts/gh-read-route.test.mjs:55",
          "skills/review-pr/scripts/mivo-patches.test.mjs:750；762, 770, 1517, 2454, 2456, 3213, 3224",
          "skills/review-pr/scripts/vendor/gh-app-classify.mjs:2",
          "skills/thread-to-pr/repos/mivo-plugin.md:1；3, 24, 26, 33",
          "skills/thread-to-pr/SKILL.md:30；31",
          "skills/weekly-aigc-report/config/report.json:26",
          "skills/weekly-aigc-report/scripts/collect-research.mjs:10",
          "skills/weekly-aigc-report/scripts/render-png.py:95",
          "skills/weekly-aigc-report/scripts/render-report.mjs:161",
          "skills/weekly-aigc-report/SKILL.md:5；13",
          "skills/weekly-aigc-report/tests/fixtures/gh-search-2026w33.jsonl:76–184",
          "skills/weekly-aigc-report/tests/fixtures/sessions-mix.json:4；5, 6, 8",
          "skills/weekly-aigc-report/tests/fixtures/sessions-worktree.json:4；5",
          "skills/weekly-aigc-report/tests/fixtures/week-nonzero.json:1"
        ]
      },
      {
        "repo": "PraiseZhu/ai-workspace",
        "issue": 48,
        "files": [
          "claude/scripts/fleet/runners/linux-pr-test.sh:29",
          "claude/scripts/fleet/runners/win-pr-test.sh:26",
          "global-rules/CLAUDE.md:85；174, 211",
          "global-rules/testing-standard.md:3",
          "workspace-skeleton/Claude/AGENTS.md:17",
          "workspace-skeleton/Claude/CLAUDE.md:15"
        ]
      }
    ]
  };
}
