# Publish Hub（统一发布工作台）

本地优先的跨业务线多平台内容发布、排期日历、素材档案与数据复盘工作台。

- **多业务线隔离**：支持多条业务线并行管理（默认提供自媒体 / 出海业务 / 独立频道三线结构），项目、素材与账号在应用层与 SQLite 触发器两处强隔离，支持素材 SHA-256 全局黑名单防串号。
- **多平台半自动填写（「只填不发」）**：支持按业务线共享 Chrome 浏览器（含实例级互斥锁与单账号独立例外），覆盖抖音、B站、小红书、视频号、公众号、知乎、CSDN、YouTube、X、Facebook、Instagram、TikTok、LinkedIn、Threads、Pinterest 等平台；填写完成后停在平台编辑页，**最终发布一律由人工确认操作**。
- **视频、图文与短文案三工作流**：支持视频发布包自动识别/批量导入与多平台填写；支持微信公众号 / 知乎（Markdown 含本地图片顺序粘贴、原草稿断点续填、断线自动续填与超限图片跳过）/ CSDN 文章一键填写；支持知乎想法与 X 短文案一键多平台填写。
- **内容数据与复盘**：支持浏览器只读采集与官方 API 只读采集（YouTube / Facebook / Instagram），采集时间序列留档、同龄对比与周报汇总（可选飞书机器人推送）。
- **零外部后端框架**：后端基于 Node.js 24+ 原生 `node:http` 与 `node:sqlite`（纯 ESM），前端基于 React 19 + Vite，可独立运行也可作为组件嵌入其他本地 React 应用。

> [!NOTE]
> **系统兼容性**：当前版本为 **macOS-first**。核心 Web 服务、SQLite、视频扫描与 CDP 浏览器控制均支持通过环境变量覆写路径，但 API 钥匙串读写（`/usr/bin/security`）、知乎剪贴板图片粘贴（`osascript`）与后台自启动管理（`launchctl`）默认面向 macOS。

---

## 运行环境要求

- **Node.js `>= 24`**（需要内置 `node:sqlite` 与 ESM 支持）
- **Google Chrome**（用于浏览器驱动平台的独立登录态与页面填写）
- **`ffprobe` / `ffmpeg`**（可选：用于本地视频扫描提取时长/分辨率/编码/faststart，运行扫描相关测试需要）

---

## 快速开始

```bash
# 1. 安装前端构建依赖
npm install

# 2. 构建前端静态资源
npm run build

# 3. 运行全量离线单元测试（仅使用临时数据库，不触碰真实平台）
npm test

# 4. 生成本地账号配置（从 config/accounts.example.json 复制，权限 600，不覆盖已有文件）
npm run accounts:init

# 5. （可选）写入演示数据，快速预览完整界面
npm run demo

# 6. 启动本地服务（默认监听 http://127.0.0.1:3300）
npm start
```

首次启动会自动生成 `data/config.local.json`（权限 `600`），其中包含随机生成的本地访问口令 `localKey`。在浏览器打开：

```text
http://127.0.0.1:3300/?key=<data/config.local.json 中的 localKey>
```

> 演示数据默认带 `demo=1` 标记并隐藏；进入页面后在顶栏打开「显示演示数据」即可查看完整示例。

---

## 常用命令

```bash
# 前端开发热更新
npm run dev

# 扫描本地视频目录（默认仅预览，加 --apply 写入本地库；不复制、不移动原文件）
npm run scan -- /path/to/videos --business ai_media
npm run scan -- /path/to/videos --business trade --apply

# 历史发布记录导入（默认 dry-run；可通过 --path 指定来源）
npm run import -- trade-meta --path /path/to/records
npm run import -- youtube --path /path/to/uploads.sqlite3

# macOS 后台登录自启动管理（launchd）
npm run service -- install
npm run service -- status
npm run service -- restart
npm run service -- stop
npm run service -- uninstall
```

---

## 环境变量配置

所有关键本机路径与运行参数均可通过环境变量覆盖，完整清单见 [`.env.example`](.env.example) 与 [配置指南](docs/configuration.md)。常用项：

| 环境变量 | 说明 | 默认值 |
|---|---|---|
| `PUBHUB_DB` | SQLite 数据库路径 | `data/publish-hub.sqlite3` |
| `PUBHUB_PORT` | 本地监听端口（固定绑定 `127.0.0.1`） | `3300` |
| `PUBHUB_FRAME_ANCESTORS` | CSP `frame-ancestors` 策略 | `frame-ancestors 'self'` |
| `PUBHUB_CHROME_BINARY` | Chrome 可执行文件路径 | `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome` |
| `PUBHUB_TIMEZONE` | 平台浏览器启动时区 | `Asia/Shanghai` |
| `PUBHUB_PACKAGE_SOURCE_DIR` | 视频发布包默认来源目录 | `~/publish-hub/videos/` |
| `PUBHUB_ARTICLE_SOURCE_DIR` | 图文终审稿默认来源目录 | `~/publish-hub/articles/` |
| `PUBHUB_DEFAULT_AUTHOR` | 图文默认作者名 | `示例作者` |
| `PUBHUB_META_PUBLISHER` | 可选：外部 Meta API 发布脚本路径（不随仓库提供） | `publishers/meta/publisher.py` |
| `PUBHUB_YOUTUBE_UPLOADER` | 可选：外部 YouTube API 上传脚本路径（不随仓库提供） | `publishers/youtube/uploader.py` |

> [!NOTE]
> **海外 API 发布器说明**：`publishers/meta/publisher.py` 与 `publishers/youtube/uploader.py` **不随本开源仓库提供**。如需使用海外 API 交接包上传功能，请自行准备对应外部发布脚本，并通过 `PUBHUB_META_PUBLISHER`、`PUBHUB_META_WORKDIR`、`PUBHUB_YOUTUBE_UPLOADER` 环境变量指定路径。**所有平台的浏览器半自动填写功能（含 YouTube / X / Instagram 及国内各平台）与官方只读数据采集均不受影响。**

---

## 嵌入其他本地 React 应用

根组件支持通过 `basePath` 与 `apiBase` 挂载到已有 React 应用（使用 hash 路由，样式全部限定在 `.pubhub` 作用域内）：

```tsx
import { PublishHub } from './src/PublishHub';
import './src/publish-hub.css';

<PublishHub basePath="publish-hub" apiBase="/api/publish-hub" />;
```

若需要通过 `<iframe>` 嵌入其他本地页面，可通过 `PUBHUB_FRAME_ANCESTORS="frame-ancestors 'self' http://127.0.0.1:<port>"` 放行对应来源。

---

## 目录结构

```text
.
├── config/                  # 业务线配置、账号模板与 AI 文案规则模板
├── docs/                    # 架构、配置与安全说明文档
├── scripts/                 # macOS 后台服务管理与钥匙串辅助脚本
├── server/                  # Node.js 后端服务（HTTP/SQLite/CDP/采集/图文/AI）
│   ├── ai/                  # 可选 AI 文案规则解析与沙箱执行器
│   ├── api-upload/          # API 上传适配
│   ├── browser/             # Chrome Profile 管理、CDP 封装、各平台填写适配与安全守卫
│   ├── collectors/          # 各平台只读数据采集器
│   └── importers/           # 外部历史记录只读导入器
├── src/                     # React 19 + Vite 前端界面
├── tests/                   # 离线单元测试与脱敏测试夹具（node:test）
└── vendor/                  # 受控第三方固定副本（带 LICENSE / NOTICE / SHA-256 校验）
```

---

## 核心安全边界

更多细节见 [安全文档](docs/security.md) 与 [SECURITY.md](SECURITY.md)：

1. **永不自动点击最终发布**：所有国内视频与图文适配器均受 `server/browser/vendor-guard.mjs` 静态扫描约束，只填表并停在编辑页。
2. **仅本机回环 + 强制口令**：只监听 `127.0.0.1`，所有 `/api/*` 接口无口令返回 `401`。
3. **不存平台密码与明文令牌**：API 令牌通过 `credential_ref` 从系统钥匙串读取，日志和报错均经脱敏处理。
4. **不确定结果绝不自动重试**：填写或上传中途中断统一进入 `unknown`（待核实）状态，由人工核查后处理。
5. **指标诚实展示**：缺失指标一律存 `NULL`，界面展示为 `–`，不填 `0` 也不编造数值。

---

## 开源协议与致谢

本项目采用 [Apache License 2.0](LICENSE) 协议开源。第三方固定副本的许可与署名声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
