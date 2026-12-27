function selectOption(pattern) {
  const visible = (element) => element?.getClientRects().length > 0;
  const controls = [...document.querySelectorAll('input[type="radio"], input[type="checkbox"], [role="radio"], [role="checkbox"], [role="switch"]')];
  const matches = [];
  for (const control of controls) {
    if (control.disabled || control.getAttribute('aria-disabled') === 'true') continue;
    const labels = [...(control.labels || [])];
    const target = visible(control) ? control : labels.find(visible);
    const names = [control.getAttribute('aria-label'), control.textContent, ...labels.map((label) => label.textContent)];
    if (target && names.some((name) => pattern.test((name || '').replace(/\s/g, '')))) matches.push({ control, target });
  }
  if (matches.length !== 1) return false;
  const { control, target } = matches[0];
  const checked = () => control.checked === true || control.getAttribute('aria-checked') === 'true';
  if (!checked()) target.click();
  return checked();
}

const STATEMENT = '.statement-main .statement-content .bcc-select';
const STATEMENT_INPUT = `document.querySelector('${STATEMENT} input.bcc-select-input-inner')`;
const AI_LABEL = '含AI生成内容';
const AI_OPTION = `[...document.querySelectorAll('${STATEMENT} li.bcc-option')]
  .find(option => option.getClientRects().length && !option.matches('.disabled, [aria-disabled="true"]') &&
    option.querySelector('span')?.textContent.trim() === '${AI_LABEL}')`;
const STATEMENT_VALUE = `${STATEMENT_INPUT}?.value.replace(/\\s/g, '')`;

export async function fillBilibiliOptions(session, { tabId, p, log, note }) {
  if (p.original !== true && p.declare_ai_generated !== true) return;
  const evaluate = (expression) => session.evaluate(tabId, expression);
  if (await evaluate(`!!${STATEMENT_INPUT}?.getClientRects().length`).catch(() => false)) {
    const { click, waitFor } = await import('../../../vendor/maitian-publisher/lib/cdp.js');
    if (p.declare_ai_generated === true) {
      const selected = `${STATEMENT_VALUE} === '${AI_LABEL}'`;
      if (!await evaluate(selected)) {
        if (!await evaluate(`!!(${AI_OPTION})`)) await click(tabId, STATEMENT_INPUT);
        if (await waitFor(tabId, `!!(${AI_OPTION})`, 3000)) await click(tabId, AI_OPTION);
      }
      if (await waitFor(tabId, selected, 3000)) log('创作声明：已勾选含 AI 生成内容');
      else note('未能确认含 AI 生成内容选项，请人工勾选创作声明');
    }
    if (p.original === true) {
      const statement = await evaluate(STATEMENT_VALUE);
      // 新版表单把「内容为转载」放在声明列表里，页面没有单独的自制单选。
      if (statement && statement !== '内容为转载') log('类型：创作声明未选择转载');
      else note('当前页面通过创作声明标注转载，请人工确认稿件类型');
    }
    return;
  }

  const select = (pattern) => evaluate(`(${selectOption.toString()})(${pattern})`).catch(() => false);
  if (p.original === true) {
    if (await select(/^(?:自制|原创)$/)) log('类型：自制');
    else note('未能确认自制选项，请人工检查');
  }
  if (p.declare_ai_generated === true) {
    if (await select(/^(?:本稿件)?(?:含(?:有)?|包含)?AI生成内容$/i)) log('创作声明：已勾选含 AI 生成内容');
    else note('未能确认含 AI 生成内容选项，请人工勾选创作声明');
  }
}
