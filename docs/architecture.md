# 架构概览

## 总体分层

Publish Hub 采用轻量化单机前后端架构，无外部数据库与外部消息队列依赖：

```text
React 19 + Vite 前端 (src/)
        │  HTTP JSON (127.0.0.1, localKey 鉴权)
        ▼
Node.js 原生 HTTP 服务 (server/app.mjs)
  ├── 业务线与隔离层 (server/businesses.mjs, server/db.mjs)
  ├── 发布流转与预检层 (server/publishing.mjs, server/release-package.mjs)
  ├── 浏览器驱动与平台适配层 (server/browser/*, vendor/maitian-publisher/*)
  ├── 图文发布与 Markdown 转换层 (server/articles.mjs, server/zhihu-markdown*.mjs, server/csdn-article.mjs)
  ├── 数据采集与复盘层 (server/collectors/*, server/metrics.mjs, server/analysis.mjs, server/weekly-reports.mjs)
  └── 可选 AI 文案层 (server/ai/copy.mjs, server/ai/codex-runner.mjs)
        │
        ▼
SQLite 本地数据库 (node:sqlite, WAL 模式, 默认 data/publish-hub.sqlite3)
```

## 核心设计原则

### 1. 业务线与素材隔离

- `businesses` 表定义业务线元数据（默认三条：`ai_media`、`trade`、`drama`，来自 `config/businesses.json`）。
- 每个 `asset`、`project`、`account` 都强绑定 `business_id`。
- 创建任务（`jobs`）时，应用层 `validateJobIsolation()` 与 SQLite 触发器同时校验：
  - `project.business_id === account.business_id === asset.business_id`；
  - `drama` 业务线素材入库自动将 `sha256` 写入 `blocked_hashes`；任何 `trade` 账号命中黑名单哈希都会在应用层和数据库层被同时拒绝。

### 2. 浏览器独立资料与账号锁

- 每个 `driver: "browser"` 的账号拥有独立的 `data/chrome-profiles/<account-id>`（权限 `700`）与独立本机 CDP 端口（默认从 `9341` 递增）。
- 启动 Chrome 时统一注入 `TZ`（默认 `Asia/Shanghai`），避免平台定时发布组件因宿主机时区偏差导致排期错位。
- `server/browser/account-lock.mjs` 为单账号提供操作互斥锁，避免并发填写或采集互相覆盖页面状态。
- 每次填写前会先校验页面登录身份是否与已绑定的 `remote_id` 一致，防止串号操作。

### 3. 状态机与人工终审

- 发布任务状态流转：`draft → ready → approved → filled / submitted → published / scheduled`；任何中途中断或结果不明的状态都收敛到 `unknown`（待核实），系统不自动重试。
- 发布工程改动文案、素材或计划时间会自动使已有批准哈希（`preflight_hash` / `approval_hash`）失效，要求重新预检与批准。

### 4. 诚实指标与周报复盘

- `metric_samples` 按时间序列保存每次采集快照，支持第 1 / 3 / 7 天等节点回看与同类内容对比（`server/analysis.mjs`）。
- 平台接口或页面未返回的指标字段一律写入 `NULL`，前端统一渲染为 `–`。
