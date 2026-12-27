import { mergeCalendarRows } from './metrics.mjs';

const BEIJING_DATE = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
});

export function beijingDateKey(value) {
  if (!value) return '';
  const text = String(value).trim();
  // SQLite CURRENT_TIMESTAMP 没有时区后缀，项目内约定它表示 UTC。
  const normalized = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(text)
    ? `${text.replace(' ', 'T')}Z` : text;
  const date = new Date(normalized);
  if (Number.isNaN(date.getTime())) return text.slice(0, 10);
  return BEIJING_DATE.format(date);
}

function businessClause(business, alias = 'pr') {
  return business && business !== 'all' ? { sql: ` AND ${alias}.business_id = ?`, params: [business] } : { sql: '', params: [] };
}

export function calendarItems(db, { demo = false, from = '1970-01-01', to = '2999-12-31', business = 'all' } = {}) {
  const filter = businessClause(business);
  const videoRows = db.prepare(`
    WITH post_candidates AS (
      SELECT po.id, po.project_id, pr.title, pr.business_id,
        COALESCE(po.published_at, po.scheduled_at,
          CASE WHEN po.state = 'published' THEN po.created_at END) AS planned_at,
        po.state, po.platform, COALESCE(ac.handle, '') AS account,
        ROW_NUMBER() OVER (
          PARTITION BY po.project_id, po.platform
          ORDER BY datetime(COALESCE(po.published_at, po.scheduled_at,
            CASE WHEN po.state = 'published' THEN po.created_at END)) DESC, po.id DESC
        ) AS position
      FROM posts po
      JOIN projects pr ON pr.id = po.project_id
      LEFT JOIN accounts ac ON ac.id = po.account_id
      WHERE ${demo ? '1=1' : 'po.demo = 0'} AND ${demo ? '1=1' : 'pr.demo = 0'} ${filter.sql}
    )
    SELECT project_id, title, business_id, planned_at, state, platform, account, 'video' AS kind
    FROM post_candidates WHERE position = 1 AND planned_at IS NOT NULL

    UNION ALL

    SELECT pr.id, pr.title, pr.business_id, COALESCE(j.scheduled_at, pr.planned_at),
      j.state, ac.platform, ac.handle, 'video'
    FROM jobs j
    JOIN projects pr ON pr.id = j.project_id
    JOIN accounts ac ON ac.id = j.account_id
    WHERE ${demo ? '1=1' : 'j.demo = 0'} AND ${demo ? '1=1' : 'pr.demo = 0'} ${filter.sql}
      AND COALESCE(j.scheduled_at, pr.planned_at) IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM posts po
        WHERE ${demo ? '1=1' : 'po.demo = 0'}
          AND (po.job_id = j.id OR (po.job_id IS NULL AND po.project_id = j.project_id
            AND po.platform = ac.platform AND (po.account_id = j.account_id OR po.account_id IS NULL)))
      )

    UNION ALL

    SELECT pr.id, pr.title, pr.business_id, pr.planned_at, 'draft', NULL, '', 'video'
    FROM projects pr
    WHERE ${demo ? '1=1' : 'pr.demo = 0'} ${filter.sql}
      AND pr.planned_at IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.project_id = pr.id AND ${demo ? '1=1' : 'j.demo = 0'})
      AND NOT EXISTS (SELECT 1 FROM posts po WHERE po.project_id = pr.id AND ${demo ? '1=1' : 'po.demo = 0'})
  `).all(...filter.params, ...filter.params, ...filter.params);

  let articleRows = [];
  if (!business || business === 'all' || business === 'ai_media') {
    articleRows = db.prepare(`
      SELECT 'article-' || ap.article_id AS project_id,
        COALESCE((SELECT aft.title FROM article_fill_tasks aft
          WHERE aft.article_id = ap.article_id AND aft.platform = ap.platform
          ORDER BY aft.id DESC LIMIT 1), ap.article_id) AS title,
        'ai_media' AS business_id, ap.confirmed_at AS planned_at,
        ap.state, ap.platform, ac.handle AS account, 'article' AS kind,
        ap.article_id, 'articles' AS action_page
      FROM article_posts ap JOIN accounts ac ON ac.id = ap.account_id
      WHERE ${demo ? '1=1' : 'ap.demo = 0'} AND ${demo ? '1=1' : 'ac.demo = 0'}

      UNION ALL

      SELECT 'article-' || aft.article_id, aft.title, 'ai_media', aft.updated_at,
        aft.state, aft.platform, ac.handle, 'article', aft.article_id, 'articles'
      FROM article_fill_tasks aft JOIN accounts ac ON ac.id = aft.account_id
      WHERE aft.state = 'filled' AND ${demo ? '1=1' : 'ac.demo = 0'}
        AND aft.id = (SELECT MAX(x.id) FROM article_fill_tasks x
          WHERE x.article_id = aft.article_id AND x.platform = aft.platform)
        AND NOT EXISTS (SELECT 1 FROM article_posts ap
          WHERE ap.article_id = aft.article_id AND ap.platform = aft.platform AND ap.state = 'published'
            AND ${demo ? '1=1' : 'ap.demo = 0'})
    `).all();
  }

  const ranged = [...videoRows, ...articleRows].flatMap((row) => {
    const calendarDate = beijingDateKey(row.planned_at);
    return calendarDate >= from && calendarDate <= to ? [{ ...row, calendar_date: calendarDate }] : [];
  });
  return mergeCalendarRows(ranged);
}
