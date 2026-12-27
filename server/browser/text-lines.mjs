import { insertHumanText, send } from './human-input.mjs';
export function normalizeXText(value) {
  // innerText 对连续空行的表示可能不同，保留至多一个空行进行比较。
  return String(value ?? '').replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\u00a0/g, ' ')
    .split(/\r\n|\r|\n/).map(line => line.trim()).join('\n').replace(/^\n+|\n+$/g, '').replace(/\n{3,}/g, '\n\n');
}
export async function insertLines(session, tab, text, options) {
  const lines = String(text).split(/\r\n|\r|\n/);
  for (let i = 0; i < lines.length; i++) {
    if (i) {
      const key = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 };
      await send(session, tab, 'Input.dispatchKeyEvent', { type: 'rawKeyDown', ...key });
      await send(session, tab, 'Input.dispatchKeyEvent', { type: 'char', text: '\r', ...key });
      await send(session, tab, 'Input.dispatchKeyEvent', { type: 'keyUp', ...key });
    }
    if (lines[i]) await insertHumanText(session, tab, lines[i], options);
  }
}
