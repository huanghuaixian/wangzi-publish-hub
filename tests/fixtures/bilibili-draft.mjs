import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { createFakeChromeClient, withChromeClient } from '../../server/browser/shim.mjs';

export function bilibiliDraft() {
  const nodes = new Map();
  const actions = [];
  const clicks = new Map();
  const state = { uploaded: false, editor: false, inputSet: false, sync: false, applied: false, list: false, warning: '' };
  const tags = ['DEMOTOOL', '系统推荐'];
  let point = 0;
  let fileInput;

  function element(textContent = '', { shown = () => true, click, ...attrs } = {}) {
    const x = point += 20;
    if (click) clicks.set(x + 5, click);
    return {
      textContent, disabled: false, getClientRects: () => shown() ? [1] : [],
      scrollIntoView() {}, getBoundingClientRect: () => ({ x, y: 0, width: 10, height: 10 }), ...attrs,
    };
  }
  class FormInput {
    valueText = '';
    get value() { return this.valueText; }
    set value(value) { this.valueText = value; }
    getClientRects() { return [1]; }
    dispatchEvent() {}
    focus() {}
  }
  const tagInput = new FormInput();
  const statement = Object.assign(element('', { click: () => { state.list = true; } }), { value: '' });
  const statementChoice = (textContent) => element(textContent, {
    shown: () => state.list,
    matches: () => false,
    querySelector: (selector) => { assert.equal(selector, 'span'); return { textContent }; },
    click: () => {
      actions.push(textContent);
      statement.value = textContent;
      state.list = false;
    },
  });
  const optionList = ['内容无需标注', '含AI生成内容', '内容为转载'].map(statementChoice);

  nodes.set('.task-selected .task-status-success .text', () => state.uploaded ? element('上传完成') : null);
  nodes.set('.cover-module-main .cover-slot', () => element('', { click: () => {
    assert.equal(state.uploaded, true);
    actions.push('添加封面');
    state.editor = true;
  } }));
  nodes.set('.cover-editor', () => state.editor ? element() : null);
  nodes.set('.cover-editor .cover-upload input[type="file"][accept*="image/png"]', () => state.editor ? fileInput : null);
  nodes.set('.cover-editor .cover-upload .upload-area.has-image', () => state.inputSet ? element() : null);
  nodes.set('.cover-editor .cover-editor-button .button.submit:not(.submit-disabled)', () => state.inputSet ? element('完成', {
    click: () => { actions.push('完成'); state.sync = true; },
  }) : null);
  const dialog = { querySelector(selector) {
    assert.match(selector, /^\.sync-confirm-preview-item--(?:4-3|16-9) img\.sync-confirm-preview-img$/);
    return { complete: true, naturalWidth: 420 };
  } };
  nodes.set('.videoup-confirm-modal', () => state.sync ? element() : null);
  nodes.set('.videoup-confirm-modal .modal-footer button.bcc-button--primary', () => state.sync ? element('确认同步', {
    closest(selector) { assert.equal(selector, '.videoup-confirm-modal'); return dialog; },
    click: () => { actions.push('确认同步'); state.sync = false; state.editor = false; state.applied = true; },
  }) : null);
  nodes.set('.cover-module-main .cover-slot:not(.cover-slot-offline) .cover-img', () => state.applied ? element() : null);
  nodes.set('.statement-main .statement-content .bcc-select input.bcc-select-input-inner', () => statement);
  nodes.set('.tag-input-wrp input[placeholder="按回车键Enter创建标签"]', () => tagInput);
  fileInput = { type: 'file', accept: 'image/png, image/jpeg' };

  const lists = new Map([
    ['.statement-main .statement-content .bcc-select li.bcc-option', () => optionList],
    ['.tag-error-wrp, .tag-other-tag-error-wrp', () => state.warning ? [element(state.warning)] : []],
    ['.tag-pre-wrp .label-item-v2-content', () => tags.map(tag => ({
      textContent: tag,
      closest(selector) {
        assert.equal(selector, '.label-item-v2-container');
        return { querySelector(selector) {
          assert.equal(selector, 'svg.close');
          return { dispatchEvent() { tags.splice(tags.indexOf(tag), 1); return true; } };
        } };
      },
    }))],
  ]);
  const document = {
    body: { innerText: '帮助中心：上传完成后可填写' },
    querySelector(selector) { assert.ok(nodes.has(selector), selector); return nodes.get(selector)(); },
    querySelectorAll(selector) { assert.ok(lists.has(selector), selector); return lists.get(selector)(); },
  };
  const expression = (source) => runInNewContext(source, {
    document, HTMLImageElement: class {}, MouseEvent: class {}, Event: class {},
    getComputedStyle: () => ({ backgroundImage: 'url("data:image/png;fixture")' }),
  });
  const client = createFakeChromeClient({
    'debugger.sendCommand': async (_target, method, params) => {
      if (method === 'Runtime.evaluate') {
        const value = expression(params.expression);
        return { result: value === fileInput ? { objectId: 'cover-file-input' } : { value } };
      }
      if (method === 'DOM.setFileInputFiles') {
        assert.equal(params.objectId, 'cover-file-input');
        assert.deepEqual(params.files, ['/offline/封面-横版-16比9.png']);
        actions.push('上传横版封面');
        state.inputSet = true;
        return {};
      }
      if (method === 'Input.dispatchMouseEvent') {
        if (params.type === 'mouseReleased') {
          assert.ok(clicks.has(params.x), '操作必须落在已知控件内');
          clicks.get(params.x)();
        }
        return {};
      }
      if (method === 'Input.insertText') {
        assert.equal(tagInput.value, '');
        tagInput.value = params.text;
        return {};
      }
      if (method === 'Input.dispatchKeyEvent') {
        if (params.type !== 'rawKeyDown') return {};
        assert.equal(params.key, 'Enter');
        actions.push(tagInput.value);
        if (tagInput.value === '测试拒收') {
          state.warning = '标签与已选活动冲突';
        } else {
          state.warning = '';
          tags.push(tagInput.value);
          tagInput.value = '';
        }
        return {};
      }
      assert.equal(method, 'Emulation.setFocusEmulationEnabled');
      return {};
    },
  });
  return {
    state, actions, tags, statement, expression,
    evaluate: async (_tabId, source) => expression(source),
    run: (action) => withChromeClient(client, action),
  };
}
