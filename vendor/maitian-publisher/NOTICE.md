# 麦田发布助手固定副本说明

本目录保存麦田发布助手（`mdldm-maitian-publisher`）的受控固定副本：

- **上游仓库**：https://github.com/CzzzzzzJ/mdldm-maitian-publisher
- **作者**：`CzzzzzzJ`
- **开源协议**：Apache License 2.0（协议正文保存在本目录 `LICENSE`）

本目录为固定副本，禁止自动更新。任何修改都须经过审查，并同步更新 `MANIFEST.json` 的 sha256。

## 本仓库改动记录

1. `lib/bundle.js` 删除对未纳入固定副本的 `platforms/extra-specs.js` 的导入与展开，使文件可独立加载，现有字段规则保持原值。
（审查说明：`lib/platforms/bilibili.js` 保持原版在 B站创作中心页面内读取稿件列表接口的逻辑；小红书禁止页面内接口调用。）

2. 新增固定副本 `lib/platforms/youtube.js`、`lib/platforms/x.js`、`lib/platforms/instagram.js`。`x.js` 与 `instagram.js` 保持来源版本内容。

3. `lib/platforms/youtube.js` 「是否面向儿童」改为读取编辑器值 `ctx.p.madeForKids`：编辑器默认「否」，用户可改为「是」；旧数据缺值时按默认「否」填写并记录日志。

4. `lib/platforms/youtube.js` 按编辑器字段增加可见性填写，只选择私密、不公开或公开单选项，不点击任何最终上传或发布按钮。

5. `lib/platforms/bilibili.js` 接受工作台提供的 16:9 封面，分区由用户选择；类型与 AI 创作声明由工作台适配层填写。

除上述记录外，其余固定副本文件保持来源版本内容。
