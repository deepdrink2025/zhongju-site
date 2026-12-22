/** 共域客户管理建表（幂等）。表名统一 crm_ 前缀。 */

export async function ensureCrmSchema(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS crm_rules (
      id TINYINT NOT NULL PRIMARY KEY,
      daily_limit INT NOT NULL DEFAULT 8,
      first_contact_hours INT NOT NULL DEFAULT 4,
      cooldown_days INT NOT NULL DEFAULT 7,
      overdue_release_days INT NOT NULL DEFAULT 2,
      work_start CHAR(5) NOT NULL DEFAULT '09:00',
      work_end CHAR(5) NOT NULL DEFAULT '18:00',
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  await pool.query(`
    INSERT IGNORE INTO crm_rules (id, daily_limit, first_contact_hours, cooldown_days, overdue_release_days, work_start, work_end)
    VALUES (1, 8, 4, 7, 2, '09:00', '18:00')
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS crm_profiles (
      id INT AUTO_INCREMENT PRIMARY KEY,
      name VARCHAR(80) NOT NULL,
      keywords VARCHAR(500) NOT NULL DEFAULT '',
      region VARCHAR(120) NOT NULL DEFAULT '',
      demand_types VARCHAR(200) NOT NULL DEFAULT '',
      sources_json TEXT NOT NULL,
      run_time CHAR(5) NOT NULL DEFAULT '07:30',
      confidence_threshold DECIMAL(4,2) NOT NULL DEFAULT 0.70,
      enabled TINYINT NOT NULL DEFAULT 1,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS crm_fetch_runs (
      id INT AUTO_INCREMENT PRIMARY KEY,
      profile_id INT NOT NULL,
      trigger_type ENUM('schedule','manual') NOT NULL DEFAULT 'manual',
      status ENUM('queued','running','done','failed') NOT NULL DEFAULT 'queued',
      fetched INT NOT NULL DEFAULT 0,
      inserted INT NOT NULL DEFAULT 0,
      review_count INT NOT NULL DEFAULT 0,
      skipped INT NOT NULL DEFAULT 0,
      error VARCHAR(500) NULL,
      started_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      finished_at DATETIME NULL,
      hidden_at DATETIME NULL,
      INDEX idx_profile_started (profile_id, started_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS crm_leads (
      id INT AUTO_INCREMENT PRIMARY KEY,
      company VARCHAR(200) NOT NULL,
      company_key VARCHAR(200) NOT NULL,
      summary VARCHAR(1000) NOT NULL,
      region VARCHAR(120) NOT NULL DEFAULT '',
      demand_type VARCHAR(80) NOT NULL DEFAULT '',
      contact_name VARCHAR(80) NOT NULL DEFAULT '',
      phone VARCHAR(40) NOT NULL DEFAULT '',
      phone_key VARCHAR(40) NOT NULL DEFAULT '',
      wechat VARCHAR(80) NOT NULL DEFAULT '',
      source_type ENUM('ai','manual','admin') NOT NULL,
      source_name VARCHAR(120) NOT NULL DEFAULT '',
      source_url VARCHAR(500) NOT NULL DEFAULT '',
      source_url_key VARCHAR(500) NOT NULL DEFAULT '',
      excerpt VARCHAR(1000) NOT NULL DEFAULT '',
      confidence DECIMAL(4,2) NULL,
      published_at DATE NULL,
      status VARCHAR(20) NOT NULL,
      owner_user_id INT NULL,
      claimed_at DATETIME NULL,
      first_contact_due_at DATETIME NULL,
      first_contacted_at DATETIME NULL,
      next_follow_at DATETIME NULL,
      last_follow_at DATETIME NULL,
      last_result VARCHAR(20) NOT NULL DEFAULT '',
      seen_count INT NOT NULL DEFAULT 1,
      last_seen_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      created_by INT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_status (status, created_at),
      INDEX idx_owner (owner_user_id, status),
      INDEX idx_company (company_key),
      INDEX idx_url (source_url_key),
      INDEX idx_phone (phone_key)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS crm_followups (
      id INT AUTO_INCREMENT PRIMARY KEY,
      lead_id INT NOT NULL,
      user_id INT NOT NULL,
      result VARCHAR(20) NOT NULL,
      note VARCHAR(1000) NOT NULL DEFAULT '',
      reason VARCHAR(200) NOT NULL DEFAULT '',
      next_follow_at DATETIME NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_lead (lead_id, created_at),
      INDEX idx_user_day (user_id, created_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS crm_claim_logs (
      id INT AUTO_INCREMENT PRIMARY KEY,
      lead_id INT NOT NULL,
      user_id INT NOT NULL,
      action VARCHAR(30) NOT NULL,
      detail VARCHAR(300) NOT NULL DEFAULT '',
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_lead (lead_id, created_at),
      INDEX idx_user_day (user_id, created_at),
      INDEX idx_action (action, created_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  // 手工及历史线索不推断类别，避免把旧广告伪装成经核验的需求。
  await addColumn(pool, 'crm_leads', 'opportunity_group', "opportunity_group ENUM('A','B') NULL");
  await addColumn(pool, 'crm_leads', 'review_json', 'review_json JSON NULL');
  await addColumn(pool, 'crm_leads', 'merged_into_id', 'merged_into_id INT NULL');
  await addColumn(pool, 'crm_leads', 'priority_json', 'priority_json JSON NULL');
  await addColumn(pool, 'crm_fetch_runs', 'review_cache', 'review_cache JSON NULL');
  await addColumn(pool, 'crm_leads', 'intermediary', 'intermediary TINYINT(1) NOT NULL DEFAULT 0');
  await addColumn(pool, 'crm_profiles', 'retrieve_prompt', 'retrieve_prompt TEXT NULL');
  await addColumn(pool, 'crm_profiles', 'request_text', 'request_text TEXT NULL');
  await addColumn(pool, 'crm_fetch_runs', 'briefing', 'briefing TEXT NULL');
  await addColumn(pool, 'crm_fetch_runs', 'candidate_details', 'candidate_details JSON NULL');
  const [[status]] = await pool.query("SHOW COLUMNS FROM crm_fetch_runs LIKE 'status'");
  if (!status.Type.includes("'queued'")) {
    await pool.query("ALTER TABLE crm_fetch_runs MODIFY status ENUM('queued','running','done','failed') NOT NULL DEFAULT 'queued'");
  }
  await addColumn(pool, 'crm_fetch_runs', 'heartbeat_at', 'heartbeat_at DATETIME NULL');
  await addColumn(pool, 'crm_fetch_runs', 'attempted', 'attempted INT NOT NULL DEFAULT 0');
  await addColumn(pool, 'crm_fetch_runs', 'tokens', 'tokens BIGINT NOT NULL DEFAULT 0');
  await addColumn(pool, 'crm_fetch_runs', 'cost', 'cost DECIMAL(14,6) NULL');
  await addColumn(pool, 'crm_fetch_runs', 'prompt_input', 'prompt_input JSON NULL');
  await addColumn(pool, 'crm_fetch_runs', 'requested_by', 'requested_by INT NULL');
  await addColumn(pool, 'crm_fetch_runs', 'hidden_at', 'hidden_at DATETIME NULL');
  await pool.query(`CREATE TABLE IF NOT EXISTS crm_companies (
    company_key VARCHAR(200) PRIMARY KEY
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  await pool.query(`CREATE TABLE IF NOT EXISTS crm_lead_sources (
    lead_id INT NOT NULL, source_url_key VARCHAR(500) NOT NULL,
    last_seen_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (lead_id, source_url_key)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  await addColumn(pool, 'crm_lead_sources', 'source_note', "source_note VARCHAR(200) NOT NULL DEFAULT ''");
  await addColumn(pool, 'crm_lead_sources', 'site_name', "site_name VARCHAR(80) NOT NULL DEFAULT ''");
  await addColumn(pool, 'crm_claim_logs', 'first_due_at', 'first_due_at DATETIME NULL');
  await addColumn(pool, 'crm_claim_logs', 'contacted_at', 'contacted_at DATETIME NULL');
  // 历史数据仅在仍持有同一次认领且时间可核实时补录，不能把前任的业绩转给现任。
  await pool.query(`UPDATE crm_claim_logs c JOIN crm_leads l ON c.lead_id=l.id AND c.user_id=l.owner_user_id
    LEFT JOIN crm_claim_logs later ON later.lead_id=c.lead_id AND later.action='claim' AND later.id>c.id
    SET c.first_due_at=l.first_contact_due_at,
        c.contacted_at=IF(l.status <> 'claimed' AND l.first_contacted_at >= c.created_at, l.first_contacted_at, NULL)
    WHERE c.action='claim' AND c.first_due_at IS NULL AND l.first_contact_due_at IS NOT NULL
      AND c.created_at=l.claimed_at AND later.id IS NULL`);
  for (const [table, name, columns] of [
    ['crm_leads', 'idx_first_due', 'status, first_contact_due_at'],
    ['crm_leads', 'idx_next_follow', 'next_follow_at, status'],
    ['crm_leads', 'idx_created', 'created_at'],
    ['crm_followups', 'idx_created', 'created_at'],
    ['crm_fetch_runs', 'idx_queue', 'status, id'],
    ['crm_fetch_runs', 'idx_started', 'started_at'],
  ]) {
    const [rows] = await pool.query(`SHOW INDEX FROM \`${table}\` WHERE Key_name = ?`, [name]);
    if (!rows.length) await pool.query(`ALTER TABLE \`${table}\` ADD INDEX ${name} (${columns})`);
  }
}

async function addColumn(pool, table, column, ddl) {
  const [rows] = await pool.query(`SHOW COLUMNS FROM \`${table}\` LIKE ?`, [column]);
  if (!rows.length) await pool.query(`ALTER TABLE \`${table}\` ADD COLUMN ${ddl}`);
}
