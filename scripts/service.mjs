// 统一发布工作台 macOS 登录自启动服务（launchd 用户代理）。
// 用法：node scripts/service.mjs install|start|stop|restart|status|uninstall
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const label = 'com.local.publish-hub';
const root = resolve(import.meta.dirname, '..');
const support = resolve(homedir(), 'Library/Application Support/PublishHub');
const plist = resolve(homedir(), 'Library/LaunchAgents', `${label}.plist`);
const domain = () => `gui/${process.getuid()}`;
const target = () => `${domain()}/${label}`;
const launch = (...args) => execFileSync('/bin/launchctl', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

export function loaded() {
  try { launch('print', target()); return true; } catch { return false; }
}

const xml = (value) => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

// launchd 只给 /usr/bin:/bin:/usr/sbin:/sbin，ffprobe/ffmpeg 在 Homebrew 目录里，需显式加入 PATH。
export const servicePath = '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin';

export function plistContent({ runtime = process.execPath, workDir = root, logDir = support } = {}) {
  const values = {
    Label: label,
    WorkingDirectory: workDir,
    StandardOutPath: resolve(logDir, 'stdout.log'),
    StandardErrorPath: resolve(logDir, 'stderr.log'),
    // 交互型：需要在用户图形会话中运行，读取钥匙串时系统授权弹窗才能出现。
    ProcessType: 'Interactive',
  };
  const body = Object.entries(values).map(([key, value]) => `<key>${key}</key><string>${xml(value)}</string>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>${body}
<key>EnvironmentVariables</key><dict><key>PATH</key><string>${xml(servicePath)}</string></dict>
<key>ProgramArguments</key><array><string>${xml(runtime)}</string><string>${xml(resolve(workDir, 'server/app.mjs'))}</string></array>
<key>LimitLoadToSessionType</key><string>Aqua</string>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>10</integer><key>ExitTimeOut</key><integer>5</integer><key>Umask</key><integer>63</integer>
</dict></plist>
`;
}

export function serviceAction(action) {
  if (process.platform !== 'darwin') throw new Error('此管理命令仅支持 macOS');
  if (action === 'status') {
    if (!loaded()) return console.log('后台服务未加载');
    const status = launch('print', target());
    console.log(status.split('\n').filter((line) => /^\s*(state =|pid =|runs =|last exit code =|last terminating signal =)/.test(line)).join('\n'));
    return;
  }
  if (action === 'stop' || action === 'uninstall') {
    if (loaded()) launch('bootout', target());
    if (action === 'uninstall' && existsSync(plist)) unlinkSync(plist);
    console.log(action === 'uninstall' ? '已移除开机自启动；保留业务数据与日志' : '后台服务已停止，本次登录期间不会自动重启；下次登录恢复自启动');
    return;
  }
  if (action === 'install') {
    if (Number(process.versions.node.split('.')[0]) < 24) throw new Error('请使用 Node 24 或更高版本安装');
    if (loaded()) throw new Error('服务已加载；更新前先执行 stop');
    if (!existsSync(resolve(root, 'dist/index.html'))) throw new Error('前端尚未构建，请先运行 npm run build');
    mkdirSync(resolve(homedir(), 'Library/LaunchAgents'), { recursive: true, mode: 0o700 });
    mkdirSync(support, { recursive: true, mode: 0o700 });
    chmodSync(support, 0o700);
    for (const name of ['stdout.log', 'stderr.log']) {
      const path = resolve(support, name);
      if (!existsSync(path)) writeFileSync(path, '', { mode: 0o600 });
      chmodSync(path, 0o600);
    }
    writeFileSync(plist, plistContent(), { mode: 0o600 });
    chmodSync(plist, 0o600);
    execFileSync('/usr/bin/plutil', ['-lint', plist], { stdio: 'pipe' });
    launch('enable', target());
    launch('bootstrap', domain(), plist);
    console.log('已安装登录自启动与退出自动恢复，已绑定当前 Node 运行时');
    return;
  }
  if (action === 'start') {
    if (!existsSync(plist)) throw new Error('尚未安装后台服务，请先执行 install');
    launch('enable', target());
    if (!loaded()) launch('bootstrap', domain(), plist);
    console.log('后台服务已启动');
    return;
  }
  if (action === 'restart') {
    if (!loaded()) return serviceAction('start');
    launch('kickstart', '-k', target());
    console.log('后台服务已重启');
    return;
  }
  throw new Error('用法：node scripts/service.mjs install|start|stop|restart|status|uninstall');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { serviceAction(process.argv[2] || 'status'); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
