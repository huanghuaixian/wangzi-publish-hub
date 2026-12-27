import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { projectStatusGroup, groupQueueByProject, computeWorkspaceStep, partitionPreflightChecks } from '../src/publish-utils.mjs';

test('工程状态突出异常与待发布', () => {
  assert.equal(projectStatusGroup([]), 'preparing');
  assert.equal(projectStatusGroup([{ state: 'published' }]), 'done');
  assert.equal(projectStatusGroup([{ state: 'filled' }, { state: 'published' }]), 'ready_to_publish');
  assert.equal(projectStatusGroup([{ state: 'filled' }, { state: 'unknown' }]), 'attention');
});
test('队列按工程聚合平台、数量与时间', () => {
  const [group] = groupQueueByProject([{ project_id: 'a', platform: 'x', state: 'draft', planned_at: '2026-02-01' }, { project_id: 'a', platform: 'x', state: 'filled', planned_at: '2026-01-01' }]);
  assert.deepEqual(group.platforms, ['x']); assert.equal(group.counts.filled, 1); assert.equal(group.planned_at, '2026-01-01'); assert.equal(group.group, 'ready_to_publish');
});
test('步骤依据实际状态变化', () => {
  assert.equal(computeWorkspaceStep(null, []).current, 1);
  assert.equal(computeWorkspaceStep({}, [{ state: 'draft' }]).current, 2);
  assert.equal(computeWorkspaceStep({}, [{ state: 'approved' }]).current, 3);
  assert.equal(computeWorkspaceStep({}, [{ state: 'filled' }]).current, 4);
});
test('预检结果分组及空结果', () => {
  assert.equal(partitionPreflightChecks([]).allPassed, false);
  assert.equal(partitionPreflightChecks([{ status: 'pass' }]).allPassed, true);
  const result = partitionPreflightChecks([{ status: 'pass' }, { status: 'warn' }, { status: 'fail' }]);
  assert.equal(result.warnings.length, 1); assert.equal(result.failures.length, 1); assert.equal(result.allPassed, false);
});

test('一级导航包含五个模块且没有阶段标记', () => {
 const source = readFileSync(new URL('../src/lib/constants.ts', import.meta.url), 'utf8');
 const nav = source.slice(source.indexOf('const NAV = ['), source.indexOf('const PAGE_TITLES'));
 for (const [id, title] of [['workbench','工作台'], ['publish','发布中心'], ['calendar','排期日历'], ['assets-data','素材与数据'], ['settings-accounts','设置与账号']]) assert.ok(nav.includes(`['${id}', '${title}']`));
 assert.equal((nav.match(/\['/g) || []).length, 5); assert.doesNotMatch(nav, /P\d+/);
});


test('文章切换同步预览，确认发布使用本地弹窗', () => {
 const source = readFileSync(new URL('../src/pages/ArticlesPage.tsx', import.meta.url), 'utf8');
 assert.match(source, /platform === 'zhihu' \? localUrl\('zhihu-preview'\)/);
 assert.doesNotMatch(source, /window\.prompt\(/);
 assert.match(source, /InputModal/);
});
test('日历详情可前往发布中心', () => {
 const source = readFileSync(new URL('../src/pages/CalendarPage.tsx', import.meta.url), 'utf8');
 assert.match(source, /在发布中心处理/);
 assert.match(source, /routeHash\('publish'/);
});
test('前端不使用原生输入和确认弹窗', async () => {
 const { readdirSync } = await import('node:fs');
 const { join } = await import('node:path');
 const { fileURLToPath } = await import('node:url');
 const scan = dir => readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? scan(join(dir, e.name)) : [join(dir, e.name)]);
 for (const file of scan(fileURLToPath(new URL('../src', import.meta.url)))) if (/\.(tsx?|mjs)$/.test(file)) assert.doesNotMatch(readFileSync(file, 'utf8'), /window\.(prompt|confirm)\(/, file);
});

test('发布中心拆分组件与导入预检', async () => {
 const { existsSync } = await import('node:fs');
 const read = path => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8');
 assert.equal(existsSync(new URL('../src/pages/LegacyPublishTemp.tsx', import.meta.url)), false);
 const workspace = read('components/VideoWorkspace.tsx');
 assert.match(workspace, /accountIds.includes\(account.id\)/); assert.match(workspace, /partitionPreflightChecks/); assert.match(workspace, /computeWorkspaceStep/);
 assert.doesNotMatch(workspace, /<input[^>]+(?:humanReviewed|englishReviewed|comparisonReviewed|aiCheckConfirmed|warningsAcknowledged)/);
 assert.match(read('components/ImportPackageDrawer.tsx'), /release-packages\/import[\s\S]*\/preflight/);
 const flat = read('components/FlatFilledQueue.tsx'); assert.match(flat, /我已全部发布/); assert.match(flat, /我已发布所选/); assert.doesNotMatch(flat, /window\.prompt/);
 assert.match(read('PublishHub.tsx'), /CollectDrawer[\s\S]*采集数据/);
});
