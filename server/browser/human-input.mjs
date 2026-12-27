import { execFile as execFileCallback } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFile = promisify(execFileCallback);
const DEFAULT_TIMEOUT = 60_000;

export function delayMs(random, min, max) {
  return Math.floor(min + random() * (max - min + 1));
}

export async function pause(options = {}, min = 500, max = 2000) {
  await (options.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms))))(delayMs(options.random || Math.random, min, max));
}

export async function send(session, tabId, method, params = {}) {
  if (session.command) return session.command(tabId, method, params);
  if (!session.client?.debugger?.sendCommand) throw new Error('CDP 会话缺少命令通道');
  return session.client.debugger.sendCommand({ tabId }, method, params);
}

export async function evaluate(session, tabId, expression, returnByValue = true) {
  if (session.evaluate && returnByValue) return session.evaluate(tabId, expression);
  const response = await send(session, tabId, 'Runtime.evaluate', { expression, returnByValue, awaitPromise: true, userGesture: false });
  if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description || response.exceptionDetails.text || '页面脚本执行失败');
  return returnByValue ? response.result?.value : response.result;
}

export async function waitFor(action, options = {}, message = '等待页面元素超时', timeoutMs = DEFAULT_TIMEOUT, intervalMs = 250) {
  const started = Date.now();
  while (Date.now() - started <= timeoutMs) {
    const value = await action();
    if (value) return value;
    await (options.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms))))(intervalMs);
  }
  throw new Error(message);
}

export async function waitOptional(action, options = {}, timeoutMs = 5000, intervalMs = 250) {
  const started = Date.now();
  while (Date.now() - started <= timeoutMs) {
    const value = await action();
    if (value) return value;
    await (options.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms))))(intervalMs);
  }
  return null;
}

export function rectExpression(selector) {
  return `(()=>{const el=document.querySelector(${JSON.stringify(selector)});if(!el)return null;el.scrollIntoView({block:'center',inline:'center'});const r=el.getBoundingClientRect();if(!r.width||!r.height)return null;return{x:r.left+r.width/2,y:r.top+r.height/2,width:r.width,height:r.height}})()`;
}

export async function locate(session, tabId, selector, options = {}) {
  return waitFor(() => evaluate(session, tabId, rectExpression(selector)), options, `页面元素未出现：${selector}`, options.elementTimeoutMs ?? DEFAULT_TIMEOUT);
}

export async function locateMatchingText(session, tabId, selector, value, options = {}) {
  const expression = `(()=>{const el=[...document.querySelectorAll(${JSON.stringify(selector)})].find(item=>String(item.innerText||item.textContent||'').trim().includes(${JSON.stringify(value)}));if(!el)return null;el.scrollIntoView({block:'center',inline:'center'});const r=el.getBoundingClientRect();if(!r.width||!r.height)return null;return{x:r.left+r.width/2,y:r.top+r.height/2,width:r.width,height:r.height}})()`;
  return waitFor(() => evaluate(session, tabId, expression), options, `页面选项未出现：${value}`, options.elementTimeoutMs ?? DEFAULT_TIMEOUT);
}

export async function clickPoint(session, tabId, point, options = {}) {
  const random = options.random || Math.random;
  for (let index = 0; index < 3; index += 1) {
    await send(session, tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x + (random() - 0.5) * 8, y: point.y + (random() - 0.5) * 6, button: 'none', buttons: 0 });
  }
  await send(session, tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', buttons: 1, clickCount: 1 });
  await send(session, tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', buttons: 0, clickCount: 1 });
}

export async function cdpClick(session, tabId, selector, options = {}) {
  await clickPoint(session, tabId, await locate(session, tabId, selector, options), options);
}

export async function cdpClickMatchingText(session, tabId, selector, value, options = {}) {
  await clickPoint(session, tabId, await locateMatchingText(session, tabId, selector, value, options), options);
}

export async function selectAll(session, tabId) {
  await send(session, tabId, 'Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', modifiers: 4, commands: ['selectAll'] });
  await send(session, tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', modifiers: 4 });
}

export async function insertHumanText(session, tabId, value, options = {}) {
  const input = String(value || '');
  const random = options.random || Math.random;
  let offset = 0;
  while (offset < input.length) {
    const size = Math.min(input.length - offset, delayMs(random, 2, 6));
    await send(session, tabId, 'Input.insertText', { text: input.slice(offset, offset + size) });
    offset += size;
    if (offset < input.length) await pause(options, 200, 700);
  }
}

export async function paste(session, tabId) {
  await send(session, tabId, 'Input.dispatchKeyEvent', { type: 'keyDown', key: 'v', code: 'KeyV', modifiers: 4, commands: ['paste'] });
  await send(session, tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', key: 'v', code: 'KeyV', modifiers: 4 });
}

export async function writeHtmlClipboard(html, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'pubhub-article-html-'));
  const path = join(directory, 'article.html');
  try {
    await writeFile(path, html, 'utf8');
    const script = `ObjC.import('AppKit');ObjC.import('Foundation');function run(argv){const p=$.NSPasteboard.generalPasteboard;p.clearContents;const s=$.NSString.stringWithContentsOfFileEncodingError($(argv[0]),$.NSUTF8StringEncoding,null);if(!p.setStringForType(s,'public.html'))throw new Error('public.html write failed');}`;
    await (options.execFile || execFile)('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script, path], { timeout: 20_000, maxBuffer: 1024 * 1024 });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
