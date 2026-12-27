---
business: trade
status: draft            # 审查并按需补充规则后，将 status 改为 confirmed 即可在工作台启用 AI 文案生成
language: en
also_output_zh: true     # 同时生成中文对照，仅供人工审核
rule_refs: []
review_ref:
voice_refs: []
audience_refs: []
---

# 出海业务 · 发布文案规则（模板）

本文件用于约束海外 B2B / 出海视频的英文标题、描述、单一 CTA 与标签生成。如需结合本地品牌声音和买家画像文档，请在上方 `rule_refs` / `voice_refs` / `audience_refs` 中填入路径，确认后将 `status` 改为 `confirmed`。

## 1. 只写发布层

- 仅生成各平台标题、caption / description（含单一 CTA 与末尾标签），不改写视频母稿。

## 2. 事实来源（硬性）

- 只使用视频母稿或字幕中已明确出现的事实；认证、MOQ、价格、交期、产能等信息如未在母稿中出现，一律不得编造。
- 禁止包含任何客户名称、报价明细或未授权合同信息。

## 3. 发布文本格式

- 每个平台输出一段可直接复制的发布文本，顺序为「正文 → 单一 CTA → 空一行 → #标签」。
- 外链仅允许 `config/businesses.json` 中配置的白名单域名，不使用短链。
