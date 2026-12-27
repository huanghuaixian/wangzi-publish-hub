function scopeWhere(scope) {
  if (scope.type === 'post') return { sql: '(po.project_id = ? OR CAST(po.id AS TEXT) = ?)', params: [scope.value, scope.value] };
  if (scope.type === 'account') return { sql: 'po.account_id = ?', params: [scope.value] };
  if (scope.type === 'platform') return { sql: 'po.platform = ?', params: [scope.value] };
  if (scope.type === 'business') return { sql: 'pr.business_id = ?', params: [scope.value] };
  return { sql: '1=1', params: [] };
}

export function runMockCollector(db, scope, now = new Date()) {
  const filter = scopeWhere(scope);
  const posts = db.prepare(`
    SELECT po.id, po.platform FROM posts po JOIN projects pr ON pr.id = po.project_id
    JOIN accounts ac ON ac.id = po.account_id
    WHERE po.demo = 1 AND pr.demo = 1 AND ac.login_required = 0 AND ac.status <> 'needs_login' AND ${filter.sql}
  `).all(...filter.params);
  const results = [];
  for (const post of posts) {
    const latest = db.prepare('SELECT views, likes, comments, shares, saves FROM metric_samples WHERE post_id = ? AND demo = 1 ORDER BY ts DESC LIMIT 1').get(post.id) || {};
    const increase = 1 + ((post.id % 4) + 1) / 100;
    const nextValue = (value) => value == null ? null : Math.max(value, Math.round(value * increase));
    db.prepare(`
      INSERT OR IGNORE INTO metric_samples (post_id, ts, views, likes, comments, shares, saves, raw, trigger, demo)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'demo', 1)
    `).run(post.id, now.toISOString(), nextValue(latest.views), nextValue(latest.likes), nextValue(latest.comments),
      nextValue(latest.shares), nextValue(latest.saves), JSON.stringify({ demo: true, collector: 'mock' }));
    results.push({ postId: post.id, platform: post.platform, status: 'mock_completed', message: '演示采集器已生成数据' });
  }
  return results;
}
