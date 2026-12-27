import { test } from 'node:test';
import assert from 'node:assert/strict';
import { publishActionFor, oneClickPlan, browserPublishPlan, partitionPreflightTargets, runSequential } from '../src/publish-utils.mjs';

test('发布动作分流与队列共用规则', () => {
  const examples = [
    [{ driver: 'browser' }, 'fill'],
    [{ driver: 'api', account_id: 'ai-facebook-main', copy: { upload_method: 'browser' } }, 'fill'],
    [{ driver: 'api', account_id: 'ai-facebook-main', copy: { upload_method: 'api' } }, 'api-upload'],
    [{ driver: 'api', account_id: 'ai-facebook-main' }, 'api-upload'],
    [{ driver: 'api', account_id: 'other' }, 'handoff'],
    [{ driver: 'api', account_id: 'other', handoff_dir: '/package' }, null],
    [{ driver: 'api', account_id: 'ai-facebook-main', uploadMethod: 'browser' }, 'fill'],
  ];
  for (const [job, expected] of examples) assert.equal(publishActionFor(job), expected);
});

test('只计划所选的 ready 和 approved，记录其他状态原因', () => {
  const states = ['ready', 'approved', 'draft', 'failed', 'filled', 'published', 'unknown'];
  const jobs = states.map((state) => ({ state, account_id: state, driver: 'browser' }));
  jobs.push({ state: 'ready', account_id: 'unselected', driver: 'browser' });
  const result = oneClickPlan(jobs, states);
  assert.deepEqual(result.plan.map((row) => [row.job.state, row.needsApprove]), [['ready', true], ['approved', false]]);
  assert.deepEqual(result.skipped.map((row) => row.job.state), states.slice(2));
  assert.ok(result.skipped.every((row) => row.reason));
});

test('顺序执行时中间失败不影响后续', async () => {
  const seen = [];
  const rows = await runSequential([1, 2, 3], async (item) => { seen.push(item); if (item === 2) throw new Error('失败'); return item; });
  assert.deepEqual(seen, [1, 2, 3]);
  assert.deepEqual(rows.map((row) => row.ok), [true, false, true]);
  assert.equal(rows[1].error, '失败');
});

test('批量填写只包含已选且预检通过的浏览器任务', () => {
  const jobs = [
    { id: 1, account_id: 'ok', state: 'ready', driver: 'browser', checks: [{ status: 'pass' }] },
    { id: 2, account_id: 'warn', state: 'ready', driver: 'browser', checks: [{ status: 'warn' }] },
    { id: 3, account_id: 'bad', state: 'ready', driver: 'browser', checks: [{ status: 'fail' }] },
    { id: 4, account_id: 'empty', state: 'ready', driver: 'browser', checks: [] },
    { id: 5, account_id: 'ai-facebook-main', state: 'ready', driver: 'api', checks: [{ status: 'pass' }] },
    { id: 6, account_id: 'unknown', state: 'unknown', driver: 'browser', checks: [{ status: 'pass' }] },
    { id: 7, account_id: 'unselected', state: 'ready', driver: 'browser', checks: [{ status: 'pass' }] },
    { id: 8, account_id: 'request-error', state: 'ready', driver: 'browser', checks: [{ status: 'pass' }] },
  ];
  const selected = jobs.filter(job => job.id !== 7).map(job => job.account_id);
  const failedRequest = [{ item: jobs[7], ok: false, error: '预检失败' }];
  assert.deepEqual(browserPublishPlan(jobs, selected, failedRequest).map(row => row.job.id), [1, 2]);
  assert.deepEqual(browserPublishPlan(jobs, selected, failedRequest, true), []);
  assert.deepEqual(browserPublishPlan(jobs, selected, [{ item: jobs[0], ok: true, value: { ready: false } }]).map(row => row.job.id), [2, 8]);
});

test('批量预检按账号状态区分可处理和跳过的原因', () => {
  const jobs = ['draft', 'ready', 'failed', 'approved', 'filled', 'uploading', 'submitted', 'scheduled', 'published', 'unknown']
    .map((state, id) => ({ id, state, account_id: state }));
  const { eligible, skipped } = partitionPreflightTargets(jobs, jobs.map(job => job.account_id));
  assert.deepEqual(eligible.map(job => job.state), ['draft', 'ready', 'failed']);
  assert.deepEqual(skipped.map(row => row.job.state), ['approved', 'filled', 'uploading', 'submitted', 'scheduled', 'published', 'unknown']);
  assert.match(skipped.find(row => row.job.state === 'filled').reason, /等待你/);
  assert.match(skipped.find(row => row.job.state === 'unknown').reason, /不能自动重试/);
  assert.deepEqual(partitionPreflightTargets(jobs, ['ready', 'filled']).eligible.map(job => job.state), ['ready']);
  assert.deepEqual(partitionPreflightTargets(jobs, ['ready', 'filled'], 1).skipped, []);
});
