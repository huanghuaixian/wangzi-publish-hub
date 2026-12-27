import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_DB_PATH = resolve(ROOT, 'data/publish-hub.sqlite3');
export const SCHEMA_VERSION = 15;

const migrationV1 = `
CREATE TABLE IF NOT EXISTS schema_version (
  version INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS businesses (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  color TEXT NOT NULL,
  content_rule TEXT NOT NULL,
  review_requirement TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id),
  platform TEXT NOT NULL,
  handle TEXT NOT NULL,
  remote_id TEXT,
  driver TEXT NOT NULL CHECK (driver IN ('api','browser','relay')),
  credential_ref TEXT,
  chrome_profile TEXT,
  cdp_port INTEGER,
  status TEXT NOT NULL DEFAULT 'configured',
  login_required INTEGER NOT NULL DEFAULT 0 CHECK (login_required IN (0,1)),
  identity_candidate TEXT,
  identity_candidate_name TEXT,
  checked_at TEXT,
  demo INTEGER NOT NULL DEFAULT 0 CHECK (demo IN (0,1))
);

CREATE TABLE IF NOT EXISTS assets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  business_id TEXT NOT NULL REFERENCES businesses(id),
  sha256 TEXT NOT NULL UNIQUE,
  path TEXT NOT NULL,
  title TEXT,
  duration REAL,
  width INTEGER,
  height INTEGER,
  rotation INTEGER,
  fps REAL,
  vcodec TEXT,
  acodec TEXT,
  size INTEGER,
  faststart INTEGER CHECK (faststart IN (0,1) OR faststart IS NULL),
  source_note TEXT,
  license_note TEXT,
  tags TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  demo INTEGER NOT NULL DEFAULT 0 CHECK (demo IN (0,1))
);

CREATE TABLE IF NOT EXISTS asset_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_id INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  version TEXT NOT NULL,
  variant TEXT,
  path TEXT,
  cover_set TEXT,
  subtitles TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  demo INTEGER NOT NULL DEFAULT 0 CHECK (demo IN (0,1)),
  UNIQUE(asset_id, version)
);

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id),
  asset_id INTEGER REFERENCES assets(id),
  title TEXT NOT NULL,
  master_copy TEXT,
  zh_copy TEXT,
  planned_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  demo INTEGER NOT NULL DEFAULT 0 CHECK (demo IN (0,1))
);

CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  asset_id INTEGER NOT NULL REFERENCES assets(id),
  asset_version_id INTEGER REFERENCES asset_versions(id),
  copy_snapshot TEXT,
  scheduled_at TEXT,
  state TEXT NOT NULL DEFAULT 'draft' CHECK (state IN ('draft','ready','approved','uploading','filled','submitted','scheduled','published','failed','unknown')),
  approval_hash TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  demo INTEGER NOT NULL DEFAULT 0 CHECK (demo IN (0,1)),
  UNIQUE(project_id, account_id)
);

CREATE TABLE IF NOT EXISTS posts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id INTEGER REFERENCES jobs(id),
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  account_id TEXT REFERENCES accounts(id),
  platform TEXT NOT NULL,
  remote_id TEXT,
  permalink TEXT,
  published_at TEXT,
  scheduled_at TEXT,
  state TEXT NOT NULL DEFAULT 'published' CHECK (state IN ('draft','ready','approved','uploading','filled','submitted','scheduled','published','failed','unknown')),
  title_snapshot TEXT,
  external_key TEXT UNIQUE,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  demo INTEGER NOT NULL DEFAULT 0 CHECK (demo IN (0,1))
);

CREATE TABLE IF NOT EXISTS metric_samples (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  ts TEXT NOT NULL,
  views INTEGER,
  likes INTEGER,
  comments INTEGER,
  shares INTEGER,
  saves INTEGER,
  raw TEXT,
  trigger TEXT NOT NULL CHECK (trigger IN ('manual','weekly','import','demo')),
  demo INTEGER NOT NULL DEFAULT 0 CHECK (demo IN (0,1)),
  UNIQUE(post_id, ts, trigger)
);

CREATE TABLE IF NOT EXISTS account_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  ts TEXT NOT NULL,
  followers INTEGER,
  trigger TEXT NOT NULL CHECK (trigger IN ('manual','weekly','import','demo')),
  demo INTEGER NOT NULL DEFAULT 0 CHECK (demo IN (0,1)),
  UNIQUE(account_id, ts, trigger)
);

CREATE TABLE IF NOT EXISTS collect_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope_type TEXT NOT NULL CHECK (scope_type IN ('post','account','platform','business','all')),
  scope_value TEXT,
  trigger TEXT NOT NULL CHECK (trigger IN ('manual','weekly','demo')),
  started_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','running','completed','partial','failed')),
  results_json TEXT NOT NULL DEFAULT '[]',
  demo INTEGER NOT NULL DEFAULT 0 CHECK (demo IN (0,1))
);

CREATE TABLE IF NOT EXISTS approvals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  actor TEXT NOT NULL,
  approval_hash TEXT NOT NULL,
  approved_at TEXT NOT NULL,
  invalidated_at TEXT,
  demo INTEGER NOT NULL DEFAULT 0 CHECK (demo IN (0,1))
);

CREATE TABLE IF NOT EXISTS logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  business_id TEXT REFERENCES businesses(id),
  project_id TEXT REFERENCES projects(id),
  asset_id INTEGER REFERENCES assets(id),
  action TEXT NOT NULL,
  actor TEXT NOT NULL DEFAULT 'system',
  detail TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  demo INTEGER NOT NULL DEFAULT 0 CHECK (demo IN (0,1))
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS blocked_hashes (
  sha256 TEXT PRIMARY KEY,
  reason TEXT NOT NULL,
  business_id TEXT NOT NULL REFERENCES businesses(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_assets_business ON assets(business_id, demo);
CREATE INDEX IF NOT EXISTS idx_projects_business ON projects(business_id, demo);
CREATE INDEX IF NOT EXISTS idx_posts_project ON posts(project_id, demo);
CREATE INDEX IF NOT EXISTS idx_metric_samples_post_ts ON metric_samples(post_id, ts DESC);
CREATE INDEX IF NOT EXISTS idx_collect_runs_started ON collect_runs(started_at DESC, demo);
CREATE UNIQUE INDEX IF NOT EXISTS idx_accounts_platform_remote
ON accounts(platform, remote_id) WHERE remote_id IS NOT NULL AND remote_id <> '';

CREATE TRIGGER IF NOT EXISTS jobs_business_guard_insert
BEFORE INSERT ON jobs
BEGIN
  SELECT CASE WHEN (SELECT business_id FROM accounts WHERE id = NEW.account_id) IS NOT
                        (SELECT business_id FROM projects WHERE id = NEW.project_id)
    THEN RAISE(ABORT, '账号、项目与素材必须属于同一业务线') END;
  SELECT CASE WHEN (SELECT business_id FROM accounts WHERE id = NEW.account_id) IS NOT
                        (SELECT business_id FROM assets WHERE id = NEW.asset_id)
    THEN RAISE(ABORT, '账号、项目与素材必须属于同一业务线') END;
  SELECT CASE WHEN (SELECT business_id FROM accounts WHERE id = NEW.account_id) = 'trade'
                    AND EXISTS (
                      SELECT 1 FROM blocked_hashes b
                      JOIN assets a ON a.sha256 = b.sha256
                      WHERE a.id = NEW.asset_id
                    )
    THEN RAISE(ABORT, '外贸账号禁止使用短剧黑名单素材') END;
END;

CREATE TRIGGER IF NOT EXISTS jobs_business_guard_update
BEFORE UPDATE OF project_id, account_id, asset_id ON jobs
BEGIN
  SELECT CASE WHEN (SELECT business_id FROM accounts WHERE id = NEW.account_id) IS NOT
                        (SELECT business_id FROM projects WHERE id = NEW.project_id)
    THEN RAISE(ABORT, '账号、项目与素材必须属于同一业务线') END;
  SELECT CASE WHEN (SELECT business_id FROM accounts WHERE id = NEW.account_id) IS NOT
                        (SELECT business_id FROM assets WHERE id = NEW.asset_id)
    THEN RAISE(ABORT, '账号、项目与素材必须属于同一业务线') END;
  SELECT CASE WHEN (SELECT business_id FROM accounts WHERE id = NEW.account_id) = 'trade'
                    AND EXISTS (
                      SELECT 1 FROM blocked_hashes b
                      JOIN assets a ON a.sha256 = b.sha256
                      WHERE a.id = NEW.asset_id
                    )
    THEN RAISE(ABORT, '外贸账号禁止使用短剧黑名单素材') END;
END;

CREATE TRIGGER IF NOT EXISTS drama_asset_block_insert
AFTER INSERT ON assets
WHEN NEW.business_id = 'drama'
BEGIN
  INSERT OR IGNORE INTO blocked_hashes (sha256, reason, business_id)
  VALUES (NEW.sha256, '短剧素材全局隔离', 'drama');
END;

CREATE TRIGGER IF NOT EXISTS drama_asset_block_update
AFTER UPDATE OF business_id, sha256 ON assets
WHEN NEW.business_id = 'drama'
BEGIN
  INSERT OR IGNORE INTO blocked_hashes (sha256, reason, business_id)
  VALUES (NEW.sha256, '短剧素材全局隔离', 'drama');
END;
`;

const migrationV2 = `
DELETE FROM metric_samples
WHERE post_id IN (SELECT id FROM posts WHERE demo = 1 AND lower(platform) = 'zsz');
DELETE FROM posts WHERE demo = 1 AND lower(platform) = 'zsz';
`;

const migrationV3 = `
ALTER TABLE jobs ADD COLUMN copy_json TEXT;
ALTER TABLE jobs ADD COLUMN checks_json TEXT;
ALTER TABLE jobs ADD COLUMN approved_at TEXT;
ALTER TABLE jobs ADD COLUMN approved_by_note TEXT;
ALTER TABLE jobs ADD COLUMN handoff_dir TEXT;
ALTER TABLE jobs ADD COLUMN handoff_hash TEXT;
ALTER TABLE jobs ADD COLUMN external_ref TEXT;
ALTER TABLE jobs ADD COLUMN unknown_review_note TEXT;
ALTER TABLE jobs ADD COLUMN unknown_reviewed_at TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_jobs_asset_account_active
ON jobs(asset_id, account_id)
WHERE state <> 'failed';

CREATE UNIQUE INDEX IF NOT EXISTS idx_jobs_handoff_hash
ON jobs(handoff_hash)
WHERE handoff_hash IS NOT NULL;
`;

const migrationV4 = `
DROP TRIGGER IF EXISTS jobs_business_guard_insert;
DROP TRIGGER IF EXISTS jobs_business_guard_update;
CREATE TABLE accounts_v4 (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id),
  platform TEXT NOT NULL,
  handle TEXT NOT NULL,
  remote_id TEXT,
  driver TEXT NOT NULL CHECK (driver IN ('api','browser','relay')),
  credential_ref TEXT,
  chrome_profile TEXT,
  cdp_port INTEGER,
  status TEXT NOT NULL DEFAULT 'configured',
  login_required INTEGER NOT NULL DEFAULT 0 CHECK (login_required IN (0,1)),
  identity_candidate TEXT,
  identity_candidate_name TEXT,
  checked_at TEXT,
  demo INTEGER NOT NULL DEFAULT 0 CHECK (demo IN (0,1))
);
INSERT INTO accounts_v4 (
  id, business_id, platform, handle, remote_id, driver, credential_ref,
  chrome_profile, cdp_port, status, login_required, demo
)
SELECT id, business_id, platform, handle, NULLIF(remote_id, ''), driver, credential_ref,
  chrome_profile, cdp_port, status, login_required, demo
FROM accounts;
DROP TABLE accounts;
ALTER TABLE accounts_v4 RENAME TO accounts;
CREATE UNIQUE INDEX idx_accounts_platform_remote
ON accounts(platform, remote_id) WHERE remote_id IS NOT NULL AND remote_id <> '';

CREATE TRIGGER jobs_business_guard_insert
BEFORE INSERT ON jobs
BEGIN
  SELECT CASE WHEN (SELECT business_id FROM accounts WHERE id = NEW.account_id) IS NOT
                        (SELECT business_id FROM projects WHERE id = NEW.project_id)
    THEN RAISE(ABORT, '账号、项目与素材必须属于同一业务线') END;
  SELECT CASE WHEN (SELECT business_id FROM accounts WHERE id = NEW.account_id) IS NOT
                        (SELECT business_id FROM assets WHERE id = NEW.asset_id)
    THEN RAISE(ABORT, '账号、项目与素材必须属于同一业务线') END;
  SELECT CASE WHEN (SELECT business_id FROM accounts WHERE id = NEW.account_id) = 'trade'
                    AND EXISTS (SELECT 1 FROM blocked_hashes b JOIN assets a ON a.sha256 = b.sha256 WHERE a.id = NEW.asset_id)
    THEN RAISE(ABORT, '外贸账号禁止使用短剧黑名单素材') END;
END;

CREATE TRIGGER jobs_business_guard_update
BEFORE UPDATE OF project_id, account_id, asset_id ON jobs
BEGIN
  SELECT CASE WHEN (SELECT business_id FROM accounts WHERE id = NEW.account_id) IS NOT
                        (SELECT business_id FROM projects WHERE id = NEW.project_id)
    THEN RAISE(ABORT, '账号、项目与素材必须属于同一业务线') END;
  SELECT CASE WHEN (SELECT business_id FROM accounts WHERE id = NEW.account_id) IS NOT
                        (SELECT business_id FROM assets WHERE id = NEW.asset_id)
    THEN RAISE(ABORT, '账号、项目与素材必须属于同一业务线') END;
  SELECT CASE WHEN (SELECT business_id FROM accounts WHERE id = NEW.account_id) = 'trade'
                    AND EXISTS (SELECT 1 FROM blocked_hashes b JOIN assets a ON a.sha256 = b.sha256 WHERE a.id = NEW.asset_id)
    THEN RAISE(ABORT, '外贸账号禁止使用短剧黑名单素材') END;
END;
`;

const migrationV5 = `
ALTER TABLE jobs ADD COLUMN failure_reason TEXT;
`;

const migrationV6 = `
ALTER TABLE accounts ADD COLUMN credential_expires_at TEXT;

CREATE TABLE project_tags (
  project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  topics TEXT NOT NULL DEFAULT '[]',
  title_type TEXT CHECK (title_type IS NULL OR title_type IN ('tutorial','list','compare','question','story','number','other')),
  hook TEXT CHECK (hook IS NULL OR hook IN ('result_first','question','pain','counterintuitive','number','story','other')),
  updated_at TEXT NOT NULL
);

CREATE TABLE reviews (
  project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  verdict TEXT NOT NULL CHECK (verdict IN ('above','par','below','insufficient')),
  went_well TEXT NOT NULL DEFAULT '',
  change_next TEXT NOT NULL DEFAULT '',
  next_action TEXT NOT NULL DEFAULT '',
  age_days INTEGER,
  written_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE business_notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  business_id TEXT NOT NULL REFERENCES businesses(id),
  source_project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  created_at TEXT NOT NULL,
  done_at TEXT
);

CREATE TABLE weekly_reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  week_start TEXT NOT NULL,
  business_id TEXT NOT NULL,
  data_cutoff TEXT,
  generated_at TEXT NOT NULL,
  trigger TEXT NOT NULL CHECK (trigger IN ('weekly','manual')),
  payload TEXT NOT NULL,
  findings_text TEXT,
  demo INTEGER NOT NULL DEFAULT 0 CHECK (demo IN (0,1)),
  UNIQUE(week_start, business_id, demo)
);

CREATE INDEX idx_business_notes_open ON business_notes(business_id, done_at, created_at);
CREATE INDEX idx_weekly_reports_week ON weekly_reports(week_start DESC, business_id, demo);
`;

const migrationV7 = `
ALTER TABLE projects ADD COLUMN video_copy TEXT;
`;

const migrationV8 = `
CREATE TABLE account_publish_defaults (
  account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  author TEXT NOT NULL,
  original_enabled INTEGER NOT NULL DEFAULT 1 CHECK (original_enabled IN (0,1)),
  original_author TEXT NOT NULL,
  original_quick_reprint INTEGER NOT NULL DEFAULT 1 CHECK (original_quick_reprint IN (0,1)),
  original_acknowledge INTEGER NOT NULL DEFAULT 1 CHECK (original_acknowledge IN (0,1)),
  reward_enabled INTEGER NOT NULL DEFAULT 1 CHECK (reward_enabled IN (0,1)),
  reward_account TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE article_fill_tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  article_id TEXT NOT NULL,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  title TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('uploading','filled','failed','unknown')),
  step TEXT NOT NULL,
  failure_reason TEXT,
  fields_json TEXT NOT NULL,
  started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  completed_at TEXT
);

CREATE UNIQUE INDEX idx_article_fill_account_active
ON article_fill_tasks(account_id) WHERE state = 'uploading';
CREATE INDEX idx_article_fill_account_recent
ON article_fill_tasks(account_id, id DESC);
`;

const migrationV9 = `
ALTER TABLE projects ADD COLUMN pinned_comment TEXT;
ALTER TABLE projects ADD COLUMN editor_notes TEXT;
`;

const migrationV10 = `
ALTER TABLE accounts ADD COLUMN status_message TEXT;
ALTER TABLE jobs ADD COLUMN upload_session_id TEXT;
ALTER TABLE jobs ADD COLUMN upload_video_id TEXT;
ALTER TABLE jobs ADD COLUMN upload_offset INTEGER;
ALTER TABLE jobs ADD COLUMN upload_size INTEGER;
ALTER TABLE jobs ADD COLUMN upload_warning TEXT;
`;

const migrationV11 = `
ALTER TABLE article_fill_tasks ADD COLUMN platform TEXT NOT NULL DEFAULT 'wechat_mp' CHECK (platform IN ('wechat_mp','zhihu'));
ALTER TABLE account_publish_defaults ADD COLUMN paid_enabled INTEGER NOT NULL DEFAULT 0 CHECK (paid_enabled IN (0,1));
ALTER TABLE account_publish_defaults ADD COLUMN paid_price TEXT;
ALTER TABLE account_publish_defaults ADD COLUMN paid_trial_ratio TEXT;

CREATE TABLE article_posts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  article_id TEXT NOT NULL,
  platform TEXT NOT NULL CHECK (platform IN ('wechat_mp','zhihu')),
  account_id TEXT NOT NULL REFERENCES accounts(id),
  state TEXT NOT NULL CHECK (state IN ('published','unknown')),
  url TEXT,
  confirmed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  confirmed_by TEXT NOT NULL DEFAULT 'user' CHECK (confirmed_by = 'user'),
  demo INTEGER NOT NULL DEFAULT 0 CHECK (demo IN (0,1)),
  UNIQUE(article_id, platform)
);
CREATE INDEX idx_article_posts_article ON article_posts(article_id, platform);
`;

const migrationV12 = `
ALTER TABLE jobs ADD COLUMN preflight_hash TEXT;
`;

const migrationV13 = `
CREATE TRIGGER accounts_business_guard_update
BEFORE UPDATE OF business_id ON accounts
WHEN OLD.business_id IS NOT NEW.business_id
  AND (EXISTS (SELECT 1 FROM jobs WHERE account_id=OLD.id)
    OR EXISTS (SELECT 1 FROM posts WHERE account_id=OLD.id))
BEGIN
  SELECT RAISE(ABORT, '已有任务或发布记录的账号不能修改业务线');
END;
`;

function ensureParent(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
}

export function databasePath() {
  return process.env.PUBHUB_DB || DEFAULT_DB_PATH;
}

export function openDatabase(path = databasePath(), options = {}) {
  ensureParent(path);
  const db = options.readOnly ? new DatabaseSync(path, { readOnly: true }) : new DatabaseSync(path);
  if (!options.readOnly) {
    db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;');
    migrate(db);
  } else {
    db.exec('PRAGMA query_only = ON;');
  }
  return db;
}

export function withTransaction(db, action) {
  if (db.isTransaction) return action();
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = action();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function migrate(db) {
  db.exec('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
  const applied = new Set(db.prepare('SELECT version FROM schema_version').all().map((row) => row.version));
  if (!applied.has(1)) {
    withTransaction(db, () => {
      db.exec(migrationV1);
      db.prepare('INSERT OR IGNORE INTO schema_version (version, applied_at) VALUES (?, ?)').run(1, new Date().toISOString());
    });
  }
  if (!applied.has(2)) {
    withTransaction(db, () => {
      db.exec(migrationV2);
      db.prepare('INSERT OR IGNORE INTO schema_version (version, applied_at) VALUES (?, ?)').run(2, new Date().toISOString());
    });
  }
  if (!applied.has(3)) {
    withTransaction(db, () => {
      db.exec(migrationV3);
      db.prepare('INSERT OR IGNORE INTO schema_version (version, applied_at) VALUES (?, ?)').run(3, new Date().toISOString());
    });
  }
  if (!applied.has(4)) {
    db.exec('PRAGMA foreign_keys = OFF');
    try {
      withTransaction(db, () => {
        db.exec(migrationV4);
        db.prepare('INSERT OR IGNORE INTO schema_version (version, applied_at) VALUES (?, ?)').run(4, new Date().toISOString());
      });
    } finally {
      db.exec('PRAGMA foreign_keys = ON');
    }
  }
  if (!applied.has(5)) {
    withTransaction(db, () => {
      db.exec(migrationV5);
      db.prepare('INSERT OR IGNORE INTO schema_version (version, applied_at) VALUES (?, ?)').run(5, new Date().toISOString());
    });
  }
  if (!applied.has(6)) {
    withTransaction(db, () => {
      db.exec(migrationV6);
      db.prepare('INSERT OR IGNORE INTO schema_version (version, applied_at) VALUES (?, ?)').run(6, new Date().toISOString());
    });
  }
  if (!applied.has(7)) {
    withTransaction(db, () => {
      db.exec(migrationV7);
      db.prepare('INSERT OR IGNORE INTO schema_version (version, applied_at) VALUES (?, ?)').run(7, new Date().toISOString());
    });
  }
  if (!applied.has(8)) {
    withTransaction(db, () => {
      db.exec(migrationV8);
      db.prepare('INSERT OR IGNORE INTO schema_version (version, applied_at) VALUES (?, ?)').run(8, new Date().toISOString());
    });
  }
  if (!applied.has(9)) {
    withTransaction(db, () => {
      db.exec(migrationV9);
      db.prepare('INSERT OR IGNORE INTO schema_version (version, applied_at) VALUES (?, ?)').run(9, new Date().toISOString());
    });
  }
  if (!applied.has(10)) {
    withTransaction(db, () => {
      db.exec(migrationV10);
      db.prepare('INSERT OR IGNORE INTO schema_version (version, applied_at) VALUES (?, ?)').run(10, new Date().toISOString());
    });
  }
  if (!applied.has(11)) {
    withTransaction(db, () => {
      db.exec(migrationV11);
      db.prepare('INSERT OR IGNORE INTO schema_version (version, applied_at) VALUES (?, ?)').run(11, new Date().toISOString());
    });
  }
  if (!applied.has(12)) {
    withTransaction(db, () => {
      db.exec(migrationV12);
      db.prepare('INSERT OR IGNORE INTO schema_version (version, applied_at) VALUES (?, ?)').run(12, new Date().toISOString());
    });
  }
  if (!applied.has(13)) {
    withTransaction(db, () => {
      db.exec(migrationV13);
      db.prepare('INSERT OR IGNORE INTO schema_version (version, applied_at) VALUES (?, ?)').run(13, new Date().toISOString());
    });
  }
  if (!applied.has(14)) {
    withTransaction(db, () => {
      db.exec(`CREATE TEMP TABLE previous_article_platforms AS SELECT id,platform FROM article_fill_tasks;
        ALTER TABLE article_fill_tasks DROP COLUMN platform;
        ALTER TABLE article_fill_tasks ADD COLUMN platform TEXT NOT NULL DEFAULT 'wechat_mp' CHECK(platform IN ('wechat_mp','zhihu','csdn'));
        UPDATE article_fill_tasks SET platform=(SELECT platform FROM previous_article_platforms p WHERE p.id=article_fill_tasks.id);
        DROP TABLE previous_article_platforms;`);
      db.prepare('INSERT INTO schema_version(version,applied_at) VALUES(14,?)').run(new Date().toISOString());
    });
  }
  if (!applied.has(15)) {
    withTransaction(db, () => {
      db.exec(`CREATE TABLE IF NOT EXISTS short_posts (id TEXT PRIMARY KEY, business_id TEXT NOT NULL REFERENCES businesses(id) CHECK(business_id='ai_media'), title TEXT, text TEXT NOT NULL, overrides_json TEXT NOT NULL DEFAULT '{}', images_json TEXT NOT NULL DEFAULT '[]', demo INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
      CREATE TABLE IF NOT EXISTS short_post_fill_tasks (id INTEGER PRIMARY KEY, short_post_id TEXT NOT NULL REFERENCES short_posts(id) ON DELETE CASCADE, account_id TEXT NOT NULL REFERENCES accounts(id), platform TEXT NOT NULL CHECK(platform IN ('zhihu_idea','x')), state TEXT NOT NULL CHECK(state IN ('uploading','filled','failed','unknown')), failure_reason TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_short_uploading ON short_post_fill_tasks(account_id) WHERE state='uploading';
      CREATE TABLE IF NOT EXISTS short_post_posts (id INTEGER PRIMARY KEY, short_post_id TEXT NOT NULL REFERENCES short_posts(id) ON DELETE CASCADE, account_id TEXT NOT NULL REFERENCES accounts(id), platform TEXT NOT NULL CHECK(platform IN ('zhihu_idea','x')), state TEXT NOT NULL CHECK(state IN ('published','unknown')), url TEXT, confirmed_by TEXT NOT NULL CHECK(confirmed_by='user'), confirmed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(short_post_id,platform));`);
      db.prepare('INSERT INTO schema_version(version,applied_at) VALUES(15,?)').run(new Date().toISOString());
    });
  }
  for (const [name, type] of [['browser_group','TEXT'], ['isolated_chrome_profile','TEXT'], ['isolated_cdp_port','INTEGER']]) {
    if (!db.prepare('PRAGMA table_info(accounts)').all().some(column => column.name === name)) db.exec(`ALTER TABLE accounts ADD COLUMN ${name} ${type}`);
  }
  db.exec(`UPDATE accounts SET isolated_chrome_profile=chrome_profile WHERE isolated_chrome_profile IS NULL AND chrome_profile IS NOT NULL AND replace(chrome_profile, '\\', '/') NOT LIKE '%/shared-%' AND chrome_profile NOT LIKE 'shared-%';
    UPDATE accounts SET isolated_cdp_port=cdp_port WHERE isolated_cdp_port IS NULL AND cdp_port IS NOT NULL AND cdp_port < 9401`);
  seedBusinesses(db);
  seedSettings(db);
  return SCHEMA_VERSION;
}

export function seedBusinesses(db) {
  const businesses = JSON.parse(readFileSync(resolve(ROOT, 'config/businesses.json'), 'utf8'));
  const insert = db.prepare(`
    INSERT INTO businesses (id, name, color, content_rule, review_requirement)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      color = excluded.color,
      content_rule = excluded.content_rule,
      review_requirement = excluded.review_requirement
  `);
  for (const business of businesses) {
    insert.run(business.id, business.name, business.color, business.content_rule, business.review_requirement);
  }
}

export function seedSettings(db) {
  const insert = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
  insert.run('weekly_collect', JSON.stringify({ enabled: true, weekday: 1, time: '10:00' }));
  insert.run('show_demo', 'false');
  insert.run('browser_mode', 'shared');
  insert.run('ai_copy', JSON.stringify({ enabled: false, model: 'gpt-5.6-sol', reasoning: 'low', login_checked_at: null }));
  insert.run('package_source_dir', process.env.PUBHUB_PACKAGE_SOURCE_DIR || '~/publish-hub/videos/');
  insert.run('package_copy_fallback_dir', process.env.PUBHUB_PACKAGE_COPY_FALLBACK_DIR || '~/publish-hub/scripts/');
}

export function tableNames(db) {
  return db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map((row) => row.name);
}
