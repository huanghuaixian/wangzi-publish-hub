// 账号登录和身份体检适配器；文章填写仍待单独实现和验收。
export default {
  id: 'csdn', name: 'CSDN',
  url: 'https://editor.csdn.net/md/',
  healthUrl: 'https://editor.csdn.net/md/',
  healthReady: `document.readyState === 'complete'`,
};
