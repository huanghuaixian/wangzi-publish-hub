const COVER_EDITOR = '.cover-editor';
const SYNC_DIALOG = '.videoup-confirm-modal';
const COVER_SLOT = '.cover-module-main .cover-slot';
const COVER_INPUT = COVER_EDITOR + ' .cover-upload input[type="file"][accept*="image/png"]';
const COVER_COMPLETE = COVER_EDITOR + ' .cover-editor-button .button.submit:not(.submit-disabled)';
const SYNC_BUTTON = SYNC_DIALOG + ' .modal-footer button.bcc-button--primary';
const node = (selector) => `document.querySelector(${JSON.stringify(selector)})`;
const visible = (expression) => `!!(${expression})?.getClientRects().length`;

const COVER_APPLIED = `(() => {
  if (${visible(node(COVER_EDITOR))} || ${visible(node(SYNC_DIALOG))}) return false;
  const cover = ${node(COVER_SLOT + ':not(.cover-slot-offline) .cover-img')};
  if (!cover?.getClientRects().length) return false;
  if (cover instanceof HTMLImageElement) return cover.complete && cover.naturalWidth > 0;
  return getComputedStyle(cover).backgroundImage.startsWith('url(');
})()`;

const SYNC_READY = `(() => {
  const button = ${node(SYNC_BUTTON)};
  if (!button?.getClientRects().length || button.disabled || button.textContent.trim() !== '确认同步') return false;
  return ['4-3', '16-9'].every(ratio => {
    const image = button.closest('${SYNC_DIALOG}').querySelector(
      '.sync-confirm-preview-item--' + ratio + ' img.sync-confirm-preview-img'
    );
    return image?.complete && image.naturalWidth > 0;
  });
})()`;

export async function fillBilibiliCover({ tabId, cover, withFocus, log, fail }) {
  const standard = cover('4x3');
  const file = standard || cover('16x9');
  if (!file) return;
  const { click, evaluate, setFiles, waitFor } = await import('../../../vendor/maitian-publisher/lib/cdp.js');
  try {
    await withFocus(async () => {
      if (!await evaluate(tabId, visible(node(COVER_EDITOR))) &&
        !await click(tabId, node(COVER_SLOT))) throw new Error('找不到主封面入口');
      if (!await waitFor(tabId, `!!${node(COVER_INPUT)} && ${visible(node(COVER_EDITOR))}`)) {
        throw new Error('找不到封面图片上传框');
      }
      // 裁剪框默认居中，保留编辑器的初始缩放和位置。
      await setFiles(tabId, node(COVER_INPUT), [file]);
      const ready = `${visible(node(COVER_COMPLETE))} && ${visible(node(COVER_EDITOR + ' .cover-upload .upload-area.has-image'))}`;
      if (!await waitFor(tabId, ready, 30_000) || !await click(tabId, node(COVER_COMPLETE))) {
        throw new Error('封面编辑器未准备好');
      }
      const next = await waitFor(tabId, `${COVER_APPLIED} ? 'applied' : ${SYNC_READY} ? 'sync' : false`, 30_000);
      if (next === 'sync') {
        if (!await click(tabId, node(SYNC_BUTTON)) || !await waitFor(tabId, COVER_APPLIED, 30_000)) {
          throw new Error('确认同步后主封面没有出现');
        }
      } else if (next !== 'applied') {
        throw new Error('封面完成后主封面没有出现');
      }
      log(`封面：${standard ? '4:3' : '16:9'}`);
    });
  } catch (error) {
    fail(`封面没设上，请手动上传封面（${error.message}）`);
  }
}

const TAG_INPUT = node('.tag-input-wrp input[placeholder="按回车键Enter创建标签"]');
const TAG_ITEMS = '.tag-pre-wrp .label-item-v2-content';
const TAGS = `[...document.querySelectorAll('${TAG_ITEMS}')].map(e => e.textContent.trim())`;
const TAG_ERRORS = `[...document.querySelectorAll('.tag-error-wrp, .tag-other-tag-error-wrp')]
  .filter(e => e.getClientRects().length).map(e => e.textContent.trim()).filter(Boolean)`;
const normalize = (tag) => tag.trim().toLowerCase();

export async function fillBilibiliTags({ tabId, p, log, note }) {
  const { evaluate, insertText, pressKey, setValue, waitFor } = await import('../../../vendor/maitian-publisher/lib/cdp.js');
  const requested = (p.tags || []).map(tag => tag.trim()).filter(Boolean);
  if (!await evaluate(tabId, visible(TAG_INPUT))) {
    if (requested.length) note(`找不到 B 站标签输入框，待人工核对：${requested.join('、')}`);
    return;
  }
  const hasTag = (tag) => `${TAGS}.some(text => text.toLowerCase() === ${JSON.stringify(normalize(tag))})`;
  const initial = await evaluate(tabId, TAGS);
  const wanted = new Set(requested.map(normalize));
  for (const tag of initial.filter(tag => !wanted.has(normalize(tag)))) {
    const removed = await evaluate(tabId, `(() => {
      const item = [...document.querySelectorAll('${TAG_ITEMS}')].find(e => e.textContent.trim() === ${JSON.stringify(tag)});
      const close = item?.closest('.label-item-v2-container')?.querySelector('svg.close');
      return !!close?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    })()`);
    if (removed) await waitFor(tabId, `!(${hasTag(tag)})`, 1000, 100);
  }
  for (const tag of requested) {
    if (await evaluate(tabId, hasTag(tag))) continue;
    await setValue(tabId, TAG_INPUT, '');
    await evaluate(tabId, `${TAG_INPUT}.focus()`);
    const previousErrors = await evaluate(tabId, TAG_ERRORS);
    await insertText(tabId, tag);
    await pressKey(tabId, 'Enter');
    const result = await waitFor(tabId, `(() => {
      if (${hasTag(tag)}) return { added: true };
      const warning = (${TAG_ERRORS}).find(text => !${JSON.stringify(previousErrors)}.includes(text));
      return warning ? { warning } : null;
    })()`, 3000, 100);
    if (!result?.added && !await evaluate(tabId, hasTag(tag))) {
      note(`B 站标签「${tag}」未添加：${result?.warning || '提交后未出现在稿件标签中，页面未返回可确认的原因'}`);
      await setValue(tabId, TAG_INPUT, '');
    }
  }
  const saved = await evaluate(tabId, TAGS);
  log(`标签：${saved.join('、')}`);
}
