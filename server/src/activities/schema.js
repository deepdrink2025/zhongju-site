/**
 * 活动管理模块建表（幂等）
 * 与名片表、合同表共存于同一个库，表名统一 activity_ 前缀
 *
 * 设计原则（V2.1）：
 * - 不设活动类型枚举、不设资料清单模板：活动只有名称/日期是必填，类型是自由标签
 * - 素材自由上传，AI 处理结果记录在素材上，不产生"必传项"
 * - 生成物与素材分离：生成物一旦确认就固化，不受后续素材增删影响
 * - 报名是活动的一个"增强块"（M1.5）：开关打开才建表单，字段完全自定义
 */

async function hasColumn(pool, table, column) {
  const [rows] = await pool.query(
    'SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?',
    [table, column]
  );
  return rows.length > 0;
}

async function hasIndex(pool, table, indexName) {
  const [rows] = await pool.query(
    'SELECT INDEX_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ? LIMIT 1',
    [table, indexName]
  );
  return rows.length > 0;
}

export async function ensureActivitySchema(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS activities (
      id INT AUTO_INCREMENT PRIMARY KEY,
      title VARCHAR(200) NOT NULL,
      activity_date DATE NOT NULL,
      end_date DATE NULL,
      tags VARCHAR(255) NOT NULL DEFAULT '',
      ai_brief TEXT NULL,
      location VARCHAR(200) NULL,
      organizer VARCHAR(200) NULL,
      cover_asset_id INT NULL,
      status ENUM('ongoing','ended','archived') NOT NULL DEFAULT 'ongoing',
      is_backfill TINYINT(1) NOT NULL DEFAULT 0,
      owner_user_id INT NOT NULL,
      created_by INT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      deleted_at DATETIME NULL,
      INDEX idx_act_date (activity_date),
      INDEX idx_act_owner (owner_user_id),
      INDEX idx_act_status (status),
      CONSTRAINT fk_act_owner FOREIGN KEY (owner_user_id) REFERENCES users(id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS activity_days (
      id INT AUTO_INCREMENT PRIMARY KEY,
      activity_id INT NOT NULL,
      day_index INT NOT NULL,
      label VARCHAR(50) NOT NULL,
      day_date DATE NULL,
      highlight TEXT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uk_act_day (activity_id, day_index),
      CONSTRAINT fk_act_day FOREIGN KEY (activity_id) REFERENCES activities(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  if (!(await hasColumn(pool, 'activity_days', 'highlight'))) {
    await pool.query('ALTER TABLE activity_days ADD COLUMN highlight TEXT NULL AFTER day_date');
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS activity_members (
      id INT AUTO_INCREMENT PRIMARY KEY,
      activity_id INT NOT NULL,
      user_id INT NOT NULL,
      role ENUM('owner','editor','viewer') NOT NULL DEFAULT 'editor',
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uk_act_member (activity_id, user_id),
      CONSTRAINT fk_act_member_act FOREIGN KEY (activity_id) REFERENCES activities(id) ON DELETE CASCADE,
      CONSTRAINT fk_act_member_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS activity_assets (
      id INT AUTO_INCREMENT PRIMARY KEY,
      activity_id INT NOT NULL,
      day_id INT NULL,
      kind ENUM('image','audio','video','doc','note','link') NOT NULL,
      original_name VARCHAR(255) NOT NULL,
      stored_name VARCHAR(255) NOT NULL,
      mime VARCHAR(120) NULL,
      size BIGINT UNSIGNED NOT NULL DEFAULT 0,
      sha256 CHAR(64) NULL,
      duration DECIMAL(10,2) NULL,
      width INT NULL,
      height INT NULL,
      captured_at DATETIME NULL,
      thumb_name VARCHAR(255) NULL,
      playback_name VARCHAR(255) NULL,
      status ENUM('uploaded','processing','ready','failed') NOT NULL DEFAULT 'uploaded',
      status_note VARCHAR(255) NULL,
      ai_text MEDIUMTEXT NULL,
      ai_json JSON NULL,
      note VARCHAR(500) NULL,
      uploaded_by INT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_asset_act (activity_id, id),
      INDEX idx_asset_status (status),
      INDEX idx_asset_sha (sha256),
      CONSTRAINT fk_asset_act FOREIGN KEY (activity_id) REFERENCES activities(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS asset_transcripts (
      id INT AUTO_INCREMENT PRIMARY KEY,
      asset_id INT NOT NULL,
      text LONGTEXT NOT NULL,
      segments JSON NULL,
      language VARCHAR(20) NULL,
      engine VARCHAR(60) NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uk_transcript_asset (asset_id),
      CONSTRAINT fk_tr_asset FOREIGN KEY (asset_id) REFERENCES activity_assets(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS asset_segments (
      id INT AUTO_INCREMENT PRIMARY KEY,
      asset_id INT NOT NULL,
      ts DECIMAL(10,2) NOT NULL,
      thumb_name VARCHAR(255) NULL,
      title VARCHAR(200) NULL,
      description VARCHAR(500) NULL,
      score DECIMAL(5,2) NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_seg_asset (asset_id, ts),
      CONSTRAINT fk_seg_asset FOREIGN KEY (asset_id) REFERENCES activity_assets(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS activity_artifacts (
      id INT AUTO_INCREMENT PRIMARY KEY,
      activity_id INT NOT NULL,
      day_id INT NULL,
      kind ENUM('daily_summary','overview') NOT NULL DEFAULT 'daily_summary',
      title VARCHAR(200) NOT NULL,
      content_json JSON NULL,
      html MEDIUMTEXT NULL,
      status ENUM('draft','published') NOT NULL DEFAULT 'draft',
      prompt TEXT NULL,
      version INT NOT NULL DEFAULT 1,
      model VARCHAR(100) NULL,
      created_by INT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_art_act (activity_id, id),
      CONSTRAINT fk_art_act FOREIGN KEY (activity_id) REFERENCES activities(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS activity_jobs (
      id INT AUTO_INCREMENT PRIMARY KEY,
      activity_id INT NULL,
      asset_id INT NULL,
      kind VARCHAR(40) NOT NULL,
      status ENUM('queued','running','done','failed') NOT NULL DEFAULT 'queued',
      attempts INT NOT NULL DEFAULT 0,
      error VARCHAR(500) NULL,
      payload JSON NULL,
      result JSON NULL,
      model VARCHAR(100) NULL,
      tokens INT NULL,
      cost DECIMAL(10,4) NULL,
      started_at DATETIME NULL,
      finished_at DATETIME NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_job_status (status, id),
      INDEX idx_job_act (activity_id, id),
      INDEX idx_job_asset (asset_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS upload_sessions (
      id CHAR(32) NOT NULL PRIMARY KEY,
      activity_id INT NOT NULL,
      fingerprint VARCHAR(160) NOT NULL,
      filename VARCHAR(255) NOT NULL,
      size BIGINT UNSIGNED NOT NULL,
      mime VARCHAR(120) NULL,
      chunk_size INT NOT NULL,
      total_chunks INT NOT NULL,
      received TEXT NULL,
      created_by INT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      expires_at DATETIME NOT NULL,
      INDEX idx_up_fp (fingerprint, activity_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS activity_logs (
      id INT AUTO_INCREMENT PRIMARY KEY,
      activity_id INT NOT NULL,
      user_id INT NULL,
      action VARCHAR(40) NOT NULL,
      detail TEXT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_act_log (activity_id, id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  // ---------- 报名（M1.5）：活动级开关 + 一张自定义表单 + 报名记录 ----------
  if (!(await hasColumn(pool, 'activities', 'need_signup'))) {
    await pool.query('ALTER TABLE activities ADD COLUMN need_signup TINYINT(1) NOT NULL DEFAULT 0 AFTER is_backfill');
  }
  if (!(await hasColumn(pool, 'activities', 'signup_token'))) {
    await pool.query('ALTER TABLE activities ADD COLUMN signup_token CHAR(16) NULL AFTER need_signup');
  }
  // 策划分工用的人员名单：直接写姓名（顿号分隔），不要求建系统账号
  if (!(await hasColumn(pool, 'activities', 'staff_names'))) {
    await pool.query('ALTER TABLE activities ADD COLUMN staff_names TEXT NULL AFTER organizer');
  }
  // 花销台账（M1.7）：预算存活动上（总额 + 分类别 JSON），实际花销逐笔记账
  if (!(await hasColumn(pool, 'activities', 'budget_total'))) {
    await pool.query('ALTER TABLE activities ADD COLUMN budget_total DECIMAL(12,2) NULL AFTER staff_names');
  }
  if (!(await hasColumn(pool, 'activities', 'budget_items'))) {
    await pool.query('ALTER TABLE activities ADD COLUMN budget_items TEXT NULL AFTER budget_total');
  }
  // NULL 还没人在台账里定过预算；1 跟策划方案走；0 管理员在台账里保存过，方案再改不再覆盖
  if (!(await hasColumn(pool, 'activities', 'budget_from_plan'))) {
    await pool.query('ALTER TABLE activities ADD COLUMN budget_from_plan TINYINT(1) NULL AFTER budget_items');
  }
  if (!(await hasIndex(pool, 'activities', 'uk_act_signup_token'))) {
    await pool.query('ALTER TABLE activities ADD UNIQUE KEY uk_act_signup_token (signup_token)');
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS activity_signup_forms (
      id INT AUTO_INCREMENT PRIMARY KEY,
      activity_id INT NOT NULL,
      intro TEXT NULL,
      fields JSON NULL,
      capacity INT NULL,
      need_review TINYINT(1) NOT NULL DEFAULT 0,
      group_enabled TINYINT(1) NOT NULL DEFAULT 0,
      group_max TINYINT NOT NULL DEFAULT 5,
      open_at DATETIME NULL,
      close_at DATETIME NULL,
      status ENUM('draft','open','closed') NOT NULL DEFAULT 'draft',
      success_note VARCHAR(200) NULL,
      created_by INT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uk_signup_form_act (activity_id),
      CONSTRAINT fk_signup_form_act FOREIGN KEY (activity_id) REFERENCES activities(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  // 手机号可为空：MySQL 唯一索引允许多个 NULL，正好实现"填了才去重"
  await pool.query(`
    CREATE TABLE IF NOT EXISTS activity_signup_entries (
      id INT AUTO_INCREMENT PRIMARY KEY,
      activity_id INT NOT NULL,
      form_id INT NOT NULL,
      name VARCHAR(50) NOT NULL DEFAULT '',
      phone VARCHAR(20) NULL,
      unit VARCHAR(100) NULL,
      data JSON NULL,
      headcount TINYINT NOT NULL DEFAULT 1,
      code VARCHAR(12) NOT NULL,
      status ENUM('pending','approved','rejected','checked_in','cancelled') NOT NULL DEFAULT 'approved',
      note VARCHAR(200) NULL,
      ip VARCHAR(45) NULL,
      ua VARCHAR(200) NULL,
      batch_code VARCHAR(16) NULL,
      checked_in_at DATETIME NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      deleted_at DATETIME NULL,
      UNIQUE KEY uk_entry_code (code),
      UNIQUE KEY uk_entry_phone (activity_id, phone),
      INDEX idx_entry_act (activity_id, id),
      INDEX idx_entry_status (activity_id, status),
      CONSTRAINT fk_entry_act FOREIGN KEY (activity_id) REFERENCES activities(id) ON DELETE CASCADE,
      CONSTRAINT fk_entry_form FOREIGN KEY (form_id) REFERENCES activity_signup_forms(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  // 代报（一次提交多人）批次号：老库补列
  if (!(await hasColumn(pool, 'activity_signup_entries', 'batch_code'))) {
    await pool.query('ALTER TABLE activity_signup_entries ADD COLUMN batch_code VARCHAR(16) NULL AFTER ua');
  }
  if (!(await hasIndex(pool, 'activity_signup_entries', 'idx_entry_batch'))) {
    await pool.query('ALTER TABLE activity_signup_entries ADD INDEX idx_entry_batch (batch_code)');
  }

  // ---------- 策划（M1.6）：一场活动可有多版方案，最新一版为当前版本 ----------
  // sections / digest / promos / sources 都是 JSON：结构由 plan.js 归一化，库层不设枚举，
  // 免得以后加一段"宣传节奏"就要改表。
  await pool.query(`
    CREATE TABLE IF NOT EXISTS activity_plans (
      id INT AUTO_INCREMENT PRIMARY KEY,
      activity_id INT NOT NULL,
      version INT NOT NULL DEFAULT 1,
      title VARCHAR(200) NOT NULL DEFAULT '',
      sections JSON NULL,
      digest JSON NULL,
      promos JSON NULL,
      sources JSON NULL,
      status ENUM('draft','final') NOT NULL DEFAULT 'draft',
      model VARCHAR(100) NULL,
      created_by INT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uk_plan_ver (activity_id, version),
      INDEX idx_plan_act (activity_id, version),
      CONSTRAINT fk_plan_act FOREIGN KEY (activity_id) REFERENCES activities(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  // ---------- 花销台账（M1.7）：一笔一行，分类别汇总做预算比对与审计 ----------
  await pool.query(`
    CREATE TABLE IF NOT EXISTS activity_expenses (
      id INT AUTO_INCREMENT PRIMARY KEY,
      activity_id INT NOT NULL,
      day_id INT NULL,
      category VARCHAR(20) NOT NULL,
      item VARCHAR(200) NULL,
      amount DECIMAL(12,2) NOT NULL,
      paid_at DATE NULL,
      payer VARCHAR(50) NULL,
      created_by INT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_exp_act (activity_id, id),
      CONSTRAINT fk_exp_act FOREIGN KEY (activity_id) REFERENCES activities(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  // 花销凭证（发票/收据照片、PDF）：挂在具体某笔花销上，随花销级联删除
  await pool.query(`
    CREATE TABLE IF NOT EXISTS activity_expense_files (
      id INT AUTO_INCREMENT PRIMARY KEY,
      expense_id INT NOT NULL,
      activity_id INT NOT NULL,
      original_name VARCHAR(255) NOT NULL,
      stored_name VARCHAR(255) NOT NULL,
      mime VARCHAR(120) NULL,
      size BIGINT UNSIGNED NOT NULL DEFAULT 0,
      created_by INT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_expfile_exp (expense_id, id),
      CONSTRAINT fk_expfile_exp FOREIGN KEY (expense_id) REFERENCES activity_expenses(id) ON DELETE CASCADE,
      CONSTRAINT fk_expfile_act FOREIGN KEY (activity_id) REFERENCES activities(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  // ---------- 生成物类型扩展（M1.8）：时间轴宣传页 / 政府汇报（正式总结+财务台账）/ 媒体宣发文案 ----------
  // 老库 kind 枚举只有 daily_summary/overview，这里幂等扩列
  {
    const [kcols] = await pool.query("SHOW COLUMNS FROM activity_artifacts LIKE 'kind'");
    const typeStr = String(kcols[0]?.Type || '');
    if (!typeStr.includes('timeline_page')) {
      await pool.query(
        "ALTER TABLE activity_artifacts MODIFY COLUMN kind ENUM('daily_summary','overview','timeline_page','gov_report','media_summary') NOT NULL DEFAULT 'daily_summary'"
      );
    }
  }

  // ---------- 生成物公开分享（M1.9）：public_token 列，发布后可通过免登录链接查看 ----------
  {
    const [pcols] = await pool.query("SHOW COLUMNS FROM activity_artifacts LIKE 'public_token'");
    if (!pcols.length) {
      await pool.query(
        `ALTER TABLE activity_artifacts
           ADD COLUMN public_token CHAR(43) NULL AFTER model,
           ADD UNIQUE INDEX idx_art_ptoken (public_token)`
      );
    }
  }

  // ---------- 活动公开主页（M1.10）：活动级 public_token，发布后免登录聚合展示 ----------
  // pub_enabled 与 token 分离：下架只关开关，token 固定不变，重新发布链接即恢复
  if (!(await hasColumn(pool, 'activities', 'public_token'))) {
    await pool.query('ALTER TABLE activities ADD COLUMN public_token CHAR(43) NULL AFTER signup_token');
  }
  if (!(await hasColumn(pool, 'activities', 'pub_enabled'))) {
    await pool.query('ALTER TABLE activities ADD COLUMN pub_enabled TINYINT(1) NOT NULL DEFAULT 0 AFTER public_token');
  }
  if (!(await hasIndex(pool, 'activities', 'uk_act_ptoken'))) {
    await pool.query('ALTER TABLE activities ADD UNIQUE INDEX uk_act_ptoken (public_token)');
  }

  // 对外简介和 AI 上下文分开：公开页只读 public_intro，ai_brief 留在后台
  if (!(await hasColumn(pool, 'activities', 'public_intro'))) {
    await pool.query('ALTER TABLE activities ADD COLUMN public_intro VARCHAR(500) NULL AFTER ai_brief');
  }
  // 照片默认不进公开页，需在素材里勾选
  if (!(await hasColumn(pool, 'activity_assets', 'pub_visible'))) {
    await pool.query(
      'ALTER TABLE activity_assets ADD COLUMN pub_visible TINYINT(1) NOT NULL DEFAULT 0 AFTER note'
    );
  }
}
