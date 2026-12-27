import { withTransaction } from './db.mjs';

export const TITLE_TYPES = new Set(['tutorial', 'list', 'compare', 'question', 'story', 'number', 'other']);
export const HOOK_TYPES = new Set(['result_first', 'question', 'pain', 'counterintuitive', 'number', 'story', 'other']);
export const REVIEW_VERDICTS = new Set(['above', 'par', 'below', 'insufficient']);

function projectRow(db, projectId) {
  const project = db.prepare(`
    SELECT pr.id, pr.business_id, pr.demo, ast.duration,
      MIN(po.published_at) AS published_at
    FROM projects pr
    LEFT JOIN assets ast ON ast.id = pr.asset_id
    LEFT JOIN posts po ON po.project_id = pr.id
    WHERE pr.id = ? GROUP BY pr.id
  `).get(projectId);
  if (!project) throw new Error('发布工程不存在');
  return project;
}

export function durationBucket(seconds) {
  if (seconds == null) return '未标注';
  if (seconds < 30) return '< 30 秒';
  if (seconds <= 60) return '30–60 秒';
  if (seconds <= 180) return '1–3 分';
  return '> 3 分';
}

export function timeSlot(value) {
  if (!value) return '未标注';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '未标注';
  const hour = date.getHours();
  if (hour < 8) return '08 点前';
  if (hour < 12) return '08–12';
  if (hour < 18) return '12–18';
  if (hour < 22) return '18–22';
  return '22 点后';
}

function normalizeTopics(input) {
  if (!Array.isArray(input)) throw new Error('选题必须是字符串数组');
  const topics = [...new Set(input.map((item) => String(item).trim()).filter(Boolean))];
  if (topics.length > 8) throw new Error('选题最多 8 个');
  if (topics.some((item) => [...item].length > 20)) throw new Error('每个选题最多 20 字');
  return topics;
}

function parseTopics(value) {
  try {
    const parsed = JSON.parse(value || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function getProjectTags(db, projectId) {
  const project = projectRow(db, projectId);
  const row = db.prepare('SELECT * FROM project_tags WHERE project_id = ?').get(projectId);
  return {
    project_id: projectId,
    business_id: project.business_id,
    topics: parseTopics(row?.topics),
    title_type: row?.title_type ?? null,
    hook: row?.hook ?? null,
    updated_at: row?.updated_at ?? null,
    duration_bucket: durationBucket(project.duration),
    time_slot: timeSlot(project.published_at),
  };
}

export function putProjectTags(db, projectId, input, now = new Date()) {
  projectRow(db, projectId);
  const topics = normalizeTopics(input.topics || []);
  const titleType = input.title_type == null || input.title_type === '' ? null : String(input.title_type);
  const hook = input.hook == null || input.hook === '' ? null : String(input.hook);
  if (titleType && !TITLE_TYPES.has(titleType)) throw new Error('标题类型无效');
  if (hook && !HOOK_TYPES.has(hook)) throw new Error('开头钩子无效');
  db.prepare(`
    INSERT INTO project_tags (project_id, topics, title_type, hook, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(project_id) DO UPDATE SET
      topics = excluded.topics, title_type = excluded.title_type,
      hook = excluded.hook, updated_at = excluded.updated_at
  `).run(projectId, JSON.stringify(topics), titleType, hook, now.toISOString());
  return getProjectTags(db, projectId);
}

function boundedText(value, label) {
  const text = String(value || '').trim();
  if ([...text].length > 1000) throw new Error(`${label}最多 1000 字`);
  return text;
}

export function projectAgeDays(db, projectId, now = new Date()) {
  const project = projectRow(db, projectId);
  if (!project.published_at) return null;
  return Math.max(0, Math.floor((now.getTime() - new Date(project.published_at).getTime()) / 86_400_000));
}

export function getProjectReview(db, projectId) {
  const project = projectRow(db, projectId);
  const row = db.prepare('SELECT * FROM reviews WHERE project_id = ?').get(projectId);
  return {
    project_id: projectId,
    business_id: project.business_id,
    review: row || null,
  };
}

export function addBusinessNote(db, { businessId, projectId, text }, now = new Date()) {
  const project = projectRow(db, projectId);
  if (project.business_id !== businessId) throw new Error('不能给别的业务线项目写备注');
  const normalized = boundedText(text, '下期备注');
  if (!normalized) throw new Error('下期备注不能为空');
  const result = db.prepare(`
    INSERT INTO business_notes (business_id, source_project_id, text, created_at)
    VALUES (?, ?, ?, ?)
  `).run(businessId, projectId, normalized, now.toISOString());
  return db.prepare('SELECT * FROM business_notes WHERE id = ?').get(Number(result.lastInsertRowid));
}

export function putProjectReview(db, projectId, input, now = new Date()) {
  const project = projectRow(db, projectId);
  const verdict = String(input.verdict || '');
  if (!REVIEW_VERDICTS.has(verdict)) throw new Error('复盘结论无效');
  const wentWell = boundedText(input.went_well, '做对了什么');
  const changeNext = boundedText(input.change_next, '下次改什么');
  const nextAction = boundedText(input.next_action, '下一条行动');
  const timestamp = now.toISOString();
  const ageDays = projectAgeDays(db, projectId, now);
  let note = null;
  withTransaction(db, () => {
    db.prepare(`
      INSERT INTO reviews (project_id, verdict, went_well, change_next, next_action, age_days, written_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(project_id) DO UPDATE SET
        verdict = excluded.verdict, went_well = excluded.went_well,
        change_next = excluded.change_next, next_action = excluded.next_action,
        age_days = excluded.age_days, updated_at = excluded.updated_at
    `).run(projectId, verdict, wentWell, changeNext, nextAction, ageDays, timestamp, timestamp);
    if (input.append_note) {
      note = addBusinessNote(db, {
        businessId: String(input.business_id || project.business_id),
        projectId,
        text: nextAction,
      }, now);
    }
  });
  return { ...getProjectReview(db, projectId), note };
}

export function listBusinessNotes(db, businessId) {
  if (!businessId || businessId === 'all') throw new Error('请选择业务线');
  return db.prepare(`
    SELECT n.*, pr.title AS source_title
    FROM business_notes n JOIN projects pr ON pr.id = n.source_project_id
    WHERE n.business_id = ? AND n.done_at IS NULL
    ORDER BY n.created_at DESC, n.id DESC
  `).all(businessId);
}

export function markBusinessNoteDone(db, noteId, now = new Date()) {
  const existing = db.prepare('SELECT * FROM business_notes WHERE id = ?').get(noteId);
  if (!existing) throw new Error('下期备注不存在');
  db.prepare('UPDATE business_notes SET done_at = ? WHERE id = ?').run(now.toISOString(), noteId);
  return db.prepare('SELECT * FROM business_notes WHERE id = ?').get(noteId);
}
