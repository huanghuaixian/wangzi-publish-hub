# 贡献指南

欢迎提交 Issue 与 Pull Request 改进 Publish Hub。在参与开发前，请先阅读并遵守以下核心约定：

## 安全红线（不可突破）

1. **永不自动点击最终发布按钮**：国内视频/图文平台只负责填写内容与停留在编辑页，最终发布必须由人工确认操作。修改任何适配器后，必须通过 `server/browser/vendor-guard.mjs` 的静态守卫检查。
2. **业务线隔离不可绕过**：项目、账号与素材必须属于同一业务线；黑名单素材哈希必须在应用层与 SQLite 触发器两处同时拦截。
3. **凭据与密钥保护**：令牌、Webhook、OAuth 密钥不得写入 SQLite、配置文件、日志或 HTTP 响应。
4. **本地监听边界**：后端仅绑定 `127.0.0.1`，所有 `/api/*` 接口必须校验本地访问口令。
5. **诚实数据原则**：平台采集不到的指标必须存为 `NULL` 并在界面显示 `–`，不得填 `0` 或伪造数据。

## 本地开发与测试

- 运行环境：Node.js `>= 24`（纯 ESM + 内置 `node:sqlite`，后端不引入第三方框架），前端使用 React 19 + Vite。
- 单元测试一律使用临时数据库，禁止触碰真实 `data/` 目录与真实平台账号：

```bash
npm install
npm run build
npm test
```

## 修改第三方固定副本

`vendor/maitian-publisher` 为固定副本并受 `MANIFEST.json` 的 SHA-256 校验保护。如需修改其中的文件：
1. 在 `vendor/maitian-publisher/NOTICE.md` 记录改动原因与时间；
2. 同步更新 `vendor/maitian-publisher/MANIFEST.json` 中对应文件的 SHA-256；
3. 确保 `npm test` 中的 `vendor-guard` 守卫全部通过。
