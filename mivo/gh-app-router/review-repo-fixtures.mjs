export const REVIEW_REPO = 'xindong/cindy-mivo-plugin'
export const REVIEW_LABEL = 'mivo-review:merge-ready'
export const REVIEW_ADMIN_ARGS = ['api', '--method', 'GET', '--paginate', '--slurp',
  'repos/' + REVIEW_REPO + '/collaborators', '-f', 'affiliation=all', '-f', 'permission=admin', '-f', 'per_page=100']
export const REVIEW_ADD_ARGS = ['api', '--method', 'POST',
  'repos/' + REVIEW_REPO + '/issues/7/labels', '-f', 'labels[]=' + REVIEW_LABEL]
export const REVIEW_REMOVE_ARGS = ['api', '--method', 'DELETE',
  'repos/' + REVIEW_REPO + '/issues/7/labels/' + encodeURIComponent(REVIEW_LABEL)]
export const REVIEW_ROUTES = { adminRead: true, secretsRead: true, writes: true }
