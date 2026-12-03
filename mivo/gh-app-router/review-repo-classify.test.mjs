import assert from 'node:assert/strict'
import test from 'node:test'
import { classify } from './classify.mjs'
import { REVIEW_ADD_ARGS, REVIEW_ADMIN_ARGS, REVIEW_LABEL, REVIEW_REMOVE_ARGS, REVIEW_REPO, REVIEW_ROUTES } from './review-repo-fixtures.mjs'

const options = { repos: [REVIEW_REPO], routes: REVIEW_ROUTES, app: 'praisebuild' }

test('#268: #266 的 admin 查询和 PR 挂标、撤标只为 PraiseBuild 增加分流', () => {
  assert.deepEqual(classify(REVIEW_ADMIN_ARGS, options), { route: 'app', reason: 'rest_admin_read', cmd: 'api', appOnly: true })
  for (const [argv, reason] of [[REVIEW_ADD_ARGS, 'issue_labels_add'], [REVIEW_REMOVE_ARGS, 'issue_label_remove']]) {
    assert.deepEqual(classify(argv, options), { route: 'app-write', category: 'issues', reason, cmd: 'api', appOnly: true })
  }
  for (const app of ['praisewatch', 'praisetriage']) {
    assert.deepEqual(classify(REVIEW_ADMIN_ARGS, { ...options, app }), { route: 'user', reason: 'admin_endpoint', cmd: 'api' })
    assert.deepEqual(classify(REVIEW_REMOVE_ARGS, { ...options, app }), { route: 'user', reason: 'write_method', cmd: 'api' })
    assert.deepEqual(classify(REVIEW_ADD_ARGS, { ...options, app }), { route: 'app-write', category: 'issues', reason: 'issue_labels_add', cmd: 'api' })
  }
  for (const argv of [REVIEW_ADMIN_ARGS, REVIEW_ADD_ARGS, REVIEW_REMOVE_ARGS]) {
    const blocked = classify(argv, { ...options, routes: {} })
    assert.equal(blocked.route, 'user')
    assert.equal(blocked.appOnly, true)
    assert.equal(classify(argv, { ...options, repos: [] }).appOnly, undefined)
  }
})

test('#268: 不把仓级建标、全量撤标、其他标签或更宽的协作者查询加入白名单', () => {
  assert.equal(classify(['api', '--method', 'POST', 'repos/' + REVIEW_REPO + '/labels',
    '-f', 'name=' + REVIEW_LABEL, '-f', 'color=0E8A16', '-f', 'description=Mivo 自动审查:当前 head 审查通过'], options).route, 'user')
  assert.equal(classify(REVIEW_REMOVE_ARGS.map((arg) => arg.replace('/' + encodeURIComponent(REVIEW_LABEL), '')), options).route, 'user')
  assert.equal(classify(REVIEW_REMOVE_ARGS.map((arg) => arg.replace('mivo-review', 'another')), options).route, 'user')
  assert.equal(classify(REVIEW_ADMIN_ARGS.map((arg) => arg.replace('permission=admin', 'permission=write')), options).route, 'user')
  assert.equal(classify([...REVIEW_ADMIN_ARGS, '-f', 'permission=read'], options).route, 'user')
  assert.equal(classify(['api', 'repos/' + REVIEW_REPO + '/collaborators'], options).route, 'user')
  assert.equal(classify(['api', 'repos/' + REVIEW_REPO + '/pulls/7'], options).route, 'user')
})
