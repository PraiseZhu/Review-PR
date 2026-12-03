import { spawnSync } from 'node:child_process';
import { localPath } from './cutover-apply.mjs';
import { readyLabel } from './cutover-apply-github.mjs';

const liveRepo = 'xindong/cindy-mivo-plugin';
const router = 'mivo-gh-router/praisebuild/bin/gh';

export function praiseBuildProbes(pr) {
  if (!Number.isSafeInteger(pr) || pr < 1) throw new Error('PraiseBuild 自测需要有效的 PR 号');
  const repo = 'repos/' + liveRepo;
  const labels = repo + '/issues/' + pr + '/labels';
  return [
    { name: '读协作者权限', argv: ['api', repo + '/collaborators', '--method', 'GET', '--paginate', '--slurp',
      '-f', 'affiliation=all', '-f', 'permission=admin', '-f', 'per_page=100'], route: 'app' },
    { name: '加接单标签', argv: ['api', labels, '--method', 'POST', '-f', 'labels[]=' + readyLabel], route: 'app-write' },
    { name: '撤接单标签', argv: ['api', labels + '/' + encodeURIComponent(readyLabel), '--method', 'DELETE'], route: 'app-write' },
  ];
}

function explainRoute(home, argv) {
  const executable = localPath(home, router);
  const env = { ...process.env, HOME: home, GH_APP_ROUTER_EXPLAIN: '1' };
  for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'GH_DEBUG']) delete env[key];
  const result = spawnSync(executable, argv, { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000 });
  if (result.status !== 0 || result.stdout) return null;
  try { return JSON.parse(result.stderr); } catch { return null; }
}

export function verifyPraiseBuildRoutes({ home, manifest, explain = explainRoute }) {
  if (manifest.newRepo !== liveRepo) throw new Error('PraiseBuild 路由自测仅限本次新仓');
  for (const probe of praiseBuildProbes(manifest.selfTestPr)) {
    const evidence = explain(home, probe.argv);
    if (evidence?.app !== 'praisebuild' || evidence.route !== probe.route ||
        (probe.route === 'app-write' && evidence.category !== 'issues')) {
      throw new Error('PraiseBuild 自测无法确认「' + probe.name + '」经 App；保留 dry-run');
    }
  }
}
