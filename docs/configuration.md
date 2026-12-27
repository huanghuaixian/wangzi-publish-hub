# 配置指南

## 1. 业务线配置（`config/businesses.json`）

`config/businesses.json` 定义各业务线的显示名称、颜色、审核说明及外链白名单域名（`link_domains`）。首次启动或运行服务时自动同步到数据库 `businesses` 表。

> 注意：数据库隔离触发器与前端默认标签使用 `ai_media`、`trade`、`drama` 三个业务线 ID，建议保留 ID 不变，仅修改 `name`、`color`、`content_rule`、`review_requirement` 与 `link_domains`。

## 2. 账号配置（`config/accounts.local.json`）

运行 `npm run accounts:init` 会将 `config/accounts.example.json` 复制为 `config/accounts.local.json`（权限 `600`，已被 `.gitignore` 忽略）。运行时若存在 `config/accounts.local.json`，优先读取本地版本。

主要字段说明：

| 字段 | 说明 |
|---|---|
| `id` | 账号唯一标识（如 `ai-douyin-main`） |
| `business_id` | 所属业务线 ID（`ai_media` / `trade` / `drama`） |
| `platform` | 平台代码（`douyin` / `bilibili` / `xhs` / `channels` / `wechat_mp` / `zhihu` / `csdn` / `youtube` / `facebook` / `instagram` / `tiktok` / `x` / `linkedin` / `threads` / `pinterest`） |
| `handle` | 界面显示的账号名称 |
| `remote_id` | 平台侧账号 ID（浏览器账号首次体检绑定后自动持久化；重启同步配置不会覆盖已绑定的 `remote_id`） |
| `driver` | `browser`（独立 Chrome + CDP）或 `api`（官方只读采集 / 交接包） |
| `credential_ref` | 仅 API 账号使用，格式为 `service/account`，对应 macOS 钥匙串条目名，**禁止填写明文令牌** |
| `cdp_port` | 浏览器账号的本机 CDP 调试端口（各账号必须唯一） |

## 3. API 凭据与 macOS 钥匙串

API 账号的令牌与可选周报飞书 Webhook 均保存在 macOS 钥匙串中。可通过命令行保存，例如：

```bash
# 交互式保存 Meta 令牌（默认条目 pubhub-meta/ai-facebook-main）
npm run credential:meta

# 或使用 macOS security 命令保存自定义 service/account
security add-generic-password -U -s "pubhub-youtube" -a "trade-youtube-main" -w
```

## 4. AI 文案规则（`config/copy-rules/*.md`）

AI 文案生成默认关闭。如需启用：

1. 编辑对应业务线的规则文件（如 `config/copy-rules/ai_media.md`），按需补充 `rule_refs` / `voice_refs` / `audience_refs` 本地 Markdown 路径；
2. 审查确认后，将文件头中的 `status: draft` 改为 `status: confirmed`；
3. 确保本机已安装并登录 Codex CLI，必要时通过 `PUBHUB_CODEX_BIN` 与 `PUBHUB_AI_MODEL` 指定可执行文件与模型；
4. 在界面「设置与账号」中启用 AI 文案生成。

## 5. 海外 API 发布交接包（可选，不随仓库提供）

`publishers/meta/publisher.py` 与 `publishers/youtube/uploader.py` **不随本开源仓库提供**。

- 如需通过外部脚本执行海外 API 交接包上传，请自行准备对应实现，并在启动前通过环境变量指定路径：
  - `PUBHUB_META_PUBLISHER`：Meta API 发布脚本路径（默认指向 `publishers/meta/publisher.py`）
  - `PUBHUB_META_WORKDIR`：Meta API 发布工作目录（默认指向 `publishers/meta`）
  - `PUBHUB_YOUTUBE_UPLOADER`：YouTube API 上传脚本路径（默认指向 `publishers/youtube/uploader.py`）
- 如不配置外部海外 API 脚本，**浏览器半自动填写功能（包括国内平台以及 YouTube / X / Instagram 等海外平台的浏览器填写）与官方 API 只读数据采集均不受影响**。

## 6. 环境变量一览

详见项目根目录 [`.env.example`](../.env.example)。所有路径型环境变量均支持 `~/` 展开。
