import { setTimeout as delay } from 'node:timers/promises';
import { fromList, request } from './cutover-apply-github.mjs';
import { toStep } from './cutover-lib.mjs';

const runnerName = (seat) => 'mivo-review-l20-1-' + seat;

export function toRunnerBatch(manifest, batch) {
  if (batch !== 1 && batch !== 2) throw new Error('runner 批次只接受 1、2');
  const { firstBatch, seats, issue } = manifest.server;
  const low = batch === 1 ? 1 : firstBatch + 1;
  const high = batch === 1 ? firstBatch : seats;
  const range = low + '-' + high;
  const marker = '<!-- mivo-review-cutover:runner-batch-' + batch + ':' + (manifest.migrationStart ?? 'rehearsal') + ' -->';
  const body = [marker, '### 审查 runner 第 ' + batch + ' 批：座位 ' + range,
    '@zhongxingtian-ai 只在已获迁移授权的 L20-1 维护窗口执行。先确认本批没有运行中的任务。',
    '使用本 issue 由管理员现场确认的命令和 systemd 单元名；尚未贴出或不匹配现场则停止。',
    '1. 撤销老仓 ' + manifest.oldRepo + ' 的本批注册，留存旧 runner 目录，保留 home/spill 和其他座位。',
    '2. 对新仓 ' + manifest.newRepo + ' 用老仓副本内 setup-mivo-review-runner.sh 做 --dry-run，再正式注册，最后 --verify。',
    '3. PraiseZhu 在执行之前分别准备老仓注销和新仓注册的 0600 文件，不贴令牌。',
    '确认新仓 mivo-review 在线座位 1–' + high + ' 均已上线。' + (batch === 1 ? '等 Mini 自测通过和老仓审查工作流停用后才开始第 2 批。' : ''),
  ].join('\n');
  return { issue, low, high, marker, body };
}

export function onlineRunnerSeats(manifest, read = request, repo = manifest.newRepo) {
  const runners = fromList('repos/' + repo + '/actions/runners', 'runners', read);
  return new Set(runners.filter(({ status, labels }) => status === 'online' && labels.some(({ name }) => name === manifest.runnerLabel)).map(({ name }) => name));
}

export function batchReady(runners, high) {
  return Array.from({ length: high }, (_, index) => runnerName(index + 1)).every((name) => runners.has(name));
}

export function toRunnerStep(manifest, batch, read = request) {
  const plan = toRunnerBatch(manifest, batch);
  const endpoint = 'repos/' + manifest.newRepo + '/issues/' + plan.issue;
  const issue = read({ method: 'GET', endpoint });
  if (issue?.state !== 'open' || issue.pull_request) throw new Error('runner 交接 #' + plan.issue + ' 不是开着的 issue');
  const comments = fromList(endpoint + '/comments', null, read);
  const skip = batchReady(onlineRunnerSeats(manifest, read), plan.high) || comments.some(({ body }) => body?.includes(plan.marker));
  return toStep('交接 runner', '#' + plan.issue + ' 第 ' + batch + ' 批', null, plan.low + '–' + plan.high,
    skip || manifest.rehearsal ? null : { method: 'POST', endpoint: endpoint + '/comments', body: { body: plan.body } },
    { type: 'runner-handoff' },
    manifest.rehearsal ? '演练不通知管理员' : skip ? '已在线或已贴过本批' : undefined);
}

export async function waitForSeats(manifest, batch, { read = request, now = Date.now, pause = delay } = {}) {
  const { high, issue } = toRunnerBatch(manifest, batch);
  const deadline = now() + manifest.server.timeoutSeconds * 1000;
  while (true) {
    const online = onlineRunnerSeats(manifest, read);
    if (batchReady(online, high)) {
      if (!manifest.rehearsal) {
        const remainingOld = onlineRunnerSeats(manifest, read, manifest.oldRepo);
        const overlap = Array.from({ length: high }, (_, i) => runnerName(i + 1)).filter((name) => remainingOld.has(name));
        if (overlap.length) throw new Error('新老仓同时在线，暂停换仓：' + overlap.join('、'));
      }
      return;
    }
    const remaining = deadline - now();
    if (remaining <= 0) throw new Error('第 ' + batch + ' 批 runner 超时：#' + issue + '，缺 ' +
      Array.from({ length: high }, (_, i) => runnerName(i + 1)).filter((name) => !online.has(name)).join('、'));
    await pause(Math.min(30_000, remaining));
  }
}
