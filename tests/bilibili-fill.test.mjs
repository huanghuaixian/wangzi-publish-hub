import assert from 'node:assert/strict';
import test from 'node:test';
import { loadAdapter } from '../server/browser/adapters.mjs';
import { fillBilibiliCover, fillBilibiliTags } from '../server/browser/adapters/bilibili-fields.mjs';
import { fillBilibiliOptions } from '../server/browser/adapters/bilibili-options.mjs';
import { bilibiliDraft } from './fixtures/bilibili-draft.mjs';

test('B站按当前视频上传状态启用封面，完成后处理双比例同步确认', async () => {
  const draft = bilibiliDraft();
  const adapter = await loadAdapter('bilibili');
  const events = [];
  const context = {
    tabId: 601,
    cover: (ratio) => ratio === '16x9' ? '/offline/封面-横版-16比9.png' : null,
    withFocus: async (action) => { events.push('focus'); await action(); },
    log: (message) => events.push(message),
    fail: assert.fail,
  };
  assert.equal(draft.expression(adapter.uploadDone), false);
  draft.state.uploaded = true;
  assert.equal(draft.expression(adapter.uploadDone), true);
  await draft.run(() => adapter.afterUpload({ ...context, fillBilibiliCover: () => fillBilibiliCover(context) }));
  assert.deepEqual(draft.actions, ['添加封面', '上传横版封面', '完成', '确认同步']);
  assert.equal(draft.state.applied, true);
  assert.deepEqual(events, ['focus', '封面：16:9']);
});

test('B站在创作声明下拉框选择含AI生成内容并验证只读输入值', async () => {
  const draft = bilibiliDraft();
  const logs = [];
  const context = {
    tabId: 602, p: { original: true, declare_ai_generated: true },
    log: (message) => logs.push(message), note: assert.fail,
  };
  await draft.run(() => fillBilibiliOptions(draft, context));
  assert.equal(draft.statement.value, '含AI生成内容');
  assert.deepEqual(logs, ['创作声明：已勾选含 AI 生成内容', '类型：创作声明未选择转载']);
  await draft.run(() => fillBilibiliOptions(draft, context));
  assert.deepEqual(draft.actions, ['含AI生成内容']);
});

test('B站在新版表单遇到转载声明时留下类型提示', async () => {
  const draft = bilibiliDraft();
  draft.statement.value = '内容为转载';
  const notes = [];
  await draft.run(() => fillBilibiliOptions(draft, {
    tabId: 603, p: { original: true },
    log: assert.fail, note: (message) => notes.push(message),
  }));
  assert.deepEqual(draft.actions, []);
  assert.deepEqual(notes, ['当前页面通过创作声明标注转载，请人工确认稿件类型']);
});

test('B站保留同名标签并逐项回读，拒收时保留页面提示且继续填后面的标签', async () => {
  const draft = bilibiliDraft();
  const logs = [];
  const notes = [];
  await draft.run(() => fillBilibiliTags({
    tabId: 604, p: { tags: ['DemoTool', '测试拒收', 'AI工具'] },
    log: (message) => logs.push(message), note: (message) => notes.push(message),
  }));
  assert.deepEqual(draft.actions, ['测试拒收', 'AI工具']);
  assert.deepEqual(draft.tags, ['DEMOTOOL', 'AI工具']);
  assert.deepEqual(notes, ['B 站标签「测试拒收」未添加：标签与已选活动冲突']);
  assert.deepEqual(logs, ['标签：DEMOTOOL、AI工具']);
});
