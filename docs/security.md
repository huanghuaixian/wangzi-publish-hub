# 安全模型与防误发机制

Publish Hub 的核心设计目标之一是「**降低多平台重复操作成本，同时把误发、串号与密钥泄露风险压到最低**」。

## 1. 本地边界与访问控制

- **仅绑定 `127.0.0.1`**：服务不监听 `0.0.0.0` 或局域网网卡。
- **随机本地口令**：首次启动自动生成 32 字节随机 `localKey` 写入 `data/config.local.json`（文件权限 `600`），所有 `/api/*` 接口校验 `X-Publish-Hub-Key` 或查询参数 `key`，无有效口令一律返回 `401`。
- **防点击劫持**：静态页面响应头设置 `Content-Security-Policy: frame-ancestors 'self'`（可通过 `PUBHUB_FRAME_ANCESTORS` 按需放行本机父应用）与 `Referrer-Policy: no-referrer`。

## 2. 防自动发布守卫（`server/browser/vendor-guard.mjs`）

- 第三方固定副本 `vendor/maitian-publisher` 禁止自动更新，每次测试都会通过 `verifyVendorManifest()` 校验全部文件的 SHA-256。
- `scanFinalPublishClicks()` 对 vendor 适配器与自研平台适配器执行静态代码扫描，拦截白名单之外的点击/提交/发布调用，确保国内平台「只填不发」。
- `scanWechatArticleFinalActions()` 专门校验微信公众号文章填写代码不触发群发/发表动作。

## 3. 业务线与账号隔离

- 账号、项目与素材必须属于同一业务线；`drama` 素材哈希自动登记进全局 `blocked_hashes` 表，应用层与 SQLite 触发器双重阻止 `trade` 账号使用。
- 浏览器账号强制独占 Chrome User Data Dir（`0700`）与独立 CDP 端口，并在填写前进行页面账号身份核验，身份不符立即阻断并标记 `identity_mismatch`。

## 4. 凭据与敏感信息保护

- 配置文件与数据库只保存 `credential_ref`（钥匙串条目名），不保存明文 Token、Cookie 导出或密码。
- `redactSecrets()` 与 `safeRaw()` 对采集错误、日志与原始接口快照中的敏感字段统一脱敏为 `[REDACTED]`。
- AI 文案子进程通过 `cleanEnv()` 清理 `OPENAI_API_KEY` / `CODEX_API_KEY` 等环境变量，并运行在只读沙箱中，禁止调用工具或读取用户目录外的无关文件。
- YouTube 历史导入器仅查询 `content_id, digest, status, video_id`，明确禁止读取续传 `url` 列。
