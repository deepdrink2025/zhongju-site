import { mediaMime, validDocument } from './fileTypes.js';
import express from 'express';
import { createHash, randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { oss, objectHead, postGrant, problem, queueRemove } from './storage.js';
import { authRequired } from './auth.js';
import { withTransaction, createAccess } from './activities/access.js';
import { ALLOWED_MIME, MAX_FILE_SIZE, hasRole } from './contracts/util.js';
import {
  CHUNK_SIZE as PART,
  SIZE_LIMITS,
  detectKind,
  extOf,
  safeJson,
  parseExifDate,
} from './activities/util.js';
import { aiConfig } from './activities/ai.js';
import { WindowLimiter } from './security.js';

const MiB = 1024 * 1024;
const SMALL = 16 * MiB;
const rasterTypes = {
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  heif: 'image/heif',
  bmp: 'image/bmp',
};
const check = (ok, msg, status = 400) => {
  if (!ok) throw problem(status, msg);
};
const isAdmin = (user) => hasRole(user, 'admin');
const positive = (n) => Number.isSafeInteger(n) && n > 0;

export async function ensureUploadSchema(db) {
  await db.query(`CREATE TABLE IF NOT EXISTS oss_uploads (
    id CHAR(36) PRIMARY KEY, user_id INT NOT NULL, spec JSON NOT NULL, object_key VARCHAR(255) NOT NULL,
    size BIGINT UNSIGNED NOT NULL, multipart_id VARCHAR(256), result JSON, consumed BOOLEAN DEFAULT FALSE,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP, expires_at DATETIME NOT NULL,
    INDEX (user_id, created_at), INDEX (expires_at)
  ) ENGINE=InnoDB`);
  await db.query(`CREATE TABLE IF NOT EXISTS oss_daily_uploads (
    user_id INT NOT NULL, day_key DATE NOT NULL, bytes BIGINT UNSIGNED DEFAULT 0, sessions INT DEFAULT 0,
    PRIMARY KEY (user_id,day_key)
  ) ENGINE=InnoDB`);
  await db.query(`CREATE TABLE IF NOT EXISTS ims_daily (
    day_key DATE PRIMARY KEY, minutes INT UNSIGNED NOT NULL DEFAULT 0
  ) ENGINE=InnoDB`);
  await db.query(`CREATE TABLE IF NOT EXISTS ims_reservations (
    token CHAR(64) PRIMARY KEY, created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  ) ENGINE=InnoDB`);
  await db.query(`CREATE TABLE IF NOT EXISTS oss_deletions (
    object_key VARCHAR(255) PRIMARY KEY, created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  ) ENGINE=InnoDB`);
}

export function uploadSpec(body) {
  const { purpose, target, activity, day, mime = '', name, size } = body;
  check(
    typeof name === 'string' &&
      name.isWellFormed() &&
      name.length > 0 &&
      name.length <= 255 &&
      !/[\x00-\x1f\\/]/.test(name),
    '文件名不正确'
  );
  check(positive(size) && typeof mime === 'string' && mime.length < 120, '文件大小或类型不正确');
  const spec = {
    purpose,
    target,
    activity: activity ?? null,
    day: day ?? null,
    name,
    mime,
    size,
    note: String(body.note ?? '')
      .trim()
      .slice(0, 500),
  };
  let limit = 0;
  if (purpose === 'contract') {
    check(positive(target) && Object.hasOwn(ALLOWED_MIME, mime), '合同附件仅支持 PDF、JPG、PNG');
    limit = MAX_FILE_SIZE;
  } else if (purpose === 'expense') {
    check(
      positive(target) &&
        positive(activity) &&
        /^(application\/pdf|image\/(jpeg|png|webp|gif|heic|heif))$/.test(mime),
      '凭证仅支持图片或 PDF'
    );
    limit = 20 * MiB;
  } else if (purpose === 'asset') {
    spec.kind = detectKind(mime, name);
    check(positive(target) && (day == null || positive(day)) && spec.kind, '活动素材参数不正确');
    check(spec.kind === 'doc' || spec.note, '请填写素材说明');
    limit = SIZE_LIMITS[spec.kind];
  } else if (purpose === 'avatar') {
    check(
      (target === '' || /^[a-hj-km-np-z2-9]{8}$/.test(target)) && ['image/jpeg', 'image/png'].includes(mime),
      '名片头像参数不正确'
    );
    limit = 256 * 1024;
  } else throw problem(400, '未知上传用途');
  check(size <= limit, '文件超过该业务的大小上限', 413);
  return spec;
}

async function permit(db, user, s) {
  if (s.purpose === 'contract') {
    check(isAdmin(user) || hasRole(user, 'contract_admin'), '没有合同管理权限', 403);
    const [[row]] = await db.query('SELECT id FROM contracts WHERE id=? AND deleted_at IS NULL', [s.target]);
    check(row, '合同不存在', 404);
  } else if (s.purpose === 'avatar') {
    check(isAdmin(user), '没有名片管理权限', 403);
    if (s.target) {
      const [[card]] = await db.query('SELECT id FROM cards WHERE short_code=?', [s.target]);
      check(card, '名片不存在', 404);
    }
  } else {
    const activity = s.purpose === 'expense' ? s.activity : s.target;
    await createAccess(db).loadActivity(activity, user, 'edit');
    if (s.purpose === 'expense' || s.day) {
      const table = s.purpose === 'expense' ? 'activity_expenses' : 'activity_days';
      const [[row]] = await db.query(`SELECT id FROM ${table} WHERE id=? AND activity_id=?`, [
        s.purpose === 'expense' ? s.target : s.day,
        activity,
      ]);
      check(row, '记录不属于该活动', 404);
    }
  }
}

async function listParts(client, key, uploadId) {
  let marker = 0;
  const parts = [];
  do {
    const page = await client.listParts(key, uploadId, { 'part-number-marker': marker });
    for (const p of [].concat(page.parts))
      parts.push({ number: Number(p.PartNumber), etag: p.ETag, size: Number(p.Size) });
    marker = String(page.isTruncated) === 'true' ? Number(page.nextPartNumberMarker) : 0;
  } while (marker);
  return parts.sort((a, b) => a.number - b.number);
}

export function validParts(parts, size) {
  return (
    parts.length === Math.ceil(size / PART) &&
    parts.every(
      (p, i) => p.number === i + 1 && p.size === Math.min(PART, size - i * PART) && typeof p.etag === 'string'
    )
  );
}

async function sealObject(client, row) {
  const key = row.object_key;
  let head = await objectHead(client, key);
  if (!head) {
    if (row.multipart_id) {
      const parts = await listParts(client, key, row.multipart_id);
      check(validParts(parts, Number(row.size)), '分片不完整或大小不匹配');
      await client.completeMultipartUpload(key, row.multipart_id, parts);
    } else {
      // 浏览器只可写 inbox。先做云端快照，再校验这份客户端不可修改的对象。
      await client.copy(key, 'inbox/' + row.id, { meta: {} });
    }
    head = await objectHead(client, key);
  }
  check(Number(head?.['content-length']) === Number(row.size), '对象大小不匹配');
}

async function register(db, client, row, s) {
  const key = row.object_key;
  const image = s.kind === 'image' || (s.mime.startsWith('image/') && s.purpose !== 'asset');
  let mime = 'application/octet-stream',
    info,
    bytes;
  if (image || ['contract', 'expense'].includes(s.purpose)) {
    bytes = (await client.get(key)).content;
    if (image) {
      info = await sharp(bytes, {
        limitInputPixels: s.purpose === 'avatar' ? 1024 ** 2 : 40e6,
        failOn: 'warning',
      })
        .metadata()
        .catch(() => null);
      mime = rasterTypes[info?.format];
      check(
        mime &&
          (s.purpose === 'asset' || mime === s.mime || (s.mime === 'image/heic' && mime === 'image/heif')),
        '无法验证图片格式'
      );
    } else {
      check(/^%PDF-[12]\.\d/.test(bytes.subarray(0, 8).toString('ascii')), 'PDF 文件头无效');
      mime = 'application/pdf';
    }
  }
  if (s.purpose === 'asset' && !image) {
    const { content } = await client.get(key, { headers: { Range: 'bytes=0-4095' } });
    if (s.kind === 'doc') check(validDocument(extOf(s.name), content), '文档内容与文件类型不符');
    else {
      mime = mediaMime(content, s.kind);
      check(mime, '无法识别音视频容器');
    }
  }
  if (s.purpose === 'contract' || s.purpose === 'expense' || (s.kind === 'image' && image)) {
    await client.copy(key, key, { headers: { 'Content-Type': mime } });
  }
  if (s.purpose === 'contract') {
    const sha = createHash('sha256').update(bytes).digest('hex');
    const [r] = await db.query(
      'INSERT INTO contract_files (contract_id,original_name,stored_name,size,sha256,uploaded_by) VALUES (?,?,?,?,?,?)',
      [s.target, s.name, key, s.size, sha, row.user_id]
    );
    await db.query(
      "INSERT INTO contract_logs (contract_id,user_id,action,detail) VALUES (?,?,'file_upload',?)",
      [s.target, row.user_id, JSON.stringify({ file: s.name })]
    );
    return { file: { id: r.insertId, original_name: s.name, size: s.size } };
  }
  if (s.purpose === 'expense') {
    const [r] = await db.query(
      'INSERT INTO activity_expense_files (expense_id,activity_id,original_name,stored_name,mime,size,created_by) VALUES (?,?,?,?,?,?,?)',
      [s.target, s.activity, s.name, key, mime, s.size, row.user_id]
    );
    await createAccess(db).addLog(s.activity, row.user_id, 'expense_file', {
      expense_id: s.target,
      file_id: r.insertId,
    });
    return { id: r.insertId };
  }
  if (s.purpose === 'avatar') {
    check((info.pages || 1) === 1, '头像须为单帧图片');
    const avatar = key + '.jpg';
    await client.put(
      avatar,
      await sharp(bytes).rotate().resize(180, 180, { fit: 'cover' }).jpeg({ quality: 75 }).toBuffer(),
      { mime: 'image/jpeg' }
    );
    await queueRemove(db, [key]);
    return { avatarUpload: row.id };
  }
  let thumb = null,
    display = null;
  if (image) {
    const input = sharp(bytes, { limitInputPixels: 40e6 }).rotate();
    thumb = key + '.thumb.jpg';
    display = key + '.display.jpg';
    for (const [dest, width] of [
      [thumb, 480],
      [display, 1600],
    ]) {
      await client.put(
        dest,
        await input.clone().resize({ width, withoutEnlargement: true }).jpeg({ quality: 82 }).toBuffer(),
        { mime: 'image/jpeg' }
      );
    }
  }
  const job = {
    image: aiConfig().vision ? 'image_describe' : null,
    video: 'video_prepare',
    audio: 'audio_transcribe',
    doc: 'doc_extract',
  }[s.kind];
  const [r] = await db.query(
    `INSERT INTO activity_assets
    (activity_id,day_id,kind,original_name,stored_name,mime,size,note,uploaded_by,thumb_name,playback_name,width,height,captured_at,status)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [
      s.target,
      s.day,
      s.kind,
      s.name,
      key,
      s.kind === 'doc' ? s.mime || mime : mime,
      s.size,
      s.note,
      row.user_id,
      thumb,
      display,
      info?.width || null,
      info?.height || null,
      bytes ? parseExifDate(bytes) : null,
      job ? 'uploaded' : 'ready',
    ]
  );
  if (job)
    await db.query('INSERT INTO activity_jobs (activity_id,asset_id,kind) VALUES (?,?,?)', [
      s.target,
      r.insertId,
      job,
    ]);
  await createAccess(db).addLog(s.target, row.user_id, 'asset_upload', { name: s.name, size: s.size });
  return {
    asset: {
      id: r.insertId,
      kind: s.kind,
      original_name: s.name,
      size: s.size,
      status: job ? 'uploaded' : 'ready',
    },
  };
}

export function uploadRouter(pool) {
  const router = express.Router();
  const limiter = new WindowLimiter(1200, 600000);
  let completions = Promise.resolve();
  let waiting = 0;
  router.use(authRequired(pool));
  router.use((req, res, next) =>
    limiter.consume(req.user.id) ? next() : res.status(429).json({ error: '签发过于频繁' })
  );
  const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
  async function session(db, req, lock = false) {
    const [[row]] = await db.query(
      'SELECT * FROM oss_uploads WHERE id=? AND user_id=? AND expires_at>NOW()' + (lock ? ' FOR UPDATE' : ''),
      [req.params.id, req.user.id]
    );
    check(row, '上传会话已失效', 404);
    row.spec = safeJson(row.spec, {});
    await permit(db, req.user, row.spec);
    return row;
  }
  router.post(
    '/',
    wrap(async (req, res) => {
      const spec = uploadSpec(req.body);
      await permit(pool, req.user, spec);
      const client = await oss();
      const id = randomUUID();
      const extension = spec.purpose === 'contract' ? ALLOWED_MIME[spec.mime] : extOf(spec.name);
      const prefix = ['audio', 'video'].includes(spec.kind) ? 'source-media' : spec.purpose;
      const key = 'objects/' + prefix + '/' + id + extension;
      await withTransaction(pool, async (db) => {
        await db.query('SELECT id FROM users WHERE id=? FOR UPDATE', [req.user.id]);
        const [[pending]] = await db.query(
          'SELECT COUNT(*) AS active FROM oss_uploads WHERE user_id=? AND result IS NULL AND expires_at>NOW()',
          [req.user.id]
        );
        await db.query('INSERT IGNORE INTO oss_daily_uploads (user_id,day_key) VALUES (?,UTC_DATE())', [
          req.user.id,
        ]);
        const [[usage]] = await db.query(
          'SELECT bytes,sessions FROM oss_daily_uploads WHERE user_id=? AND day_key=UTC_DATE() FOR UPDATE',
          [req.user.id]
        );
        check(
          Number(pending.active) < 8 &&
            Number(usage.sessions) < 500 &&
            Number(usage.bytes) + spec.size <= Number(process.env.UPLOAD_DAILY_GIB || 8) * 1024 ** 3,
          '今日上传额度或并发数已达上限',
          429
        );
        await db.query(
          'UPDATE oss_daily_uploads SET sessions=sessions+1, bytes=bytes+? WHERE user_id=? AND day_key=UTC_DATE()',
          [spec.size, req.user.id]
        );
        const multi =
          spec.size >= SMALL
            ? (await client.initMultipartUpload(key, { mime: 'application/octet-stream' })).uploadId
            : null;
        await db.query(
          'INSERT INTO oss_uploads (id,user_id,spec,object_key,size,multipart_id,expires_at) VALUES (?,?,?,?,?,?,NOW()+INTERVAL 1 DAY)',
          [id, req.user.id, JSON.stringify(spec), key, spec.size, multi]
        );
      });
      res.json({ id });
    })
  );
  router.get(
    '/:id',
    wrap(async (req, res) => {
      const row = await session(pool, req);
      if (row.result) return res.json({ result: safeJson(row.result, {}) });
      if (!row.multipart_id) return res.json({ form: await postGrant('inbox/' + row.id, Number(row.size)) });
      const client = await oss();
      const sealed = await objectHead(client, row.object_key);
      const parts = sealed ? [] : await listParts(client, row.object_key, row.multipart_id);
      res.json({
        sealed: Boolean(sealed),
        partSize: PART,
        received: parts
          .filter((p) => p.size === Math.min(PART, Number(row.size) - (p.number - 1) * PART))
          .map((p) => p.number),
      });
    })
  );
  router.post(
    '/:id/parts',
    wrap(async (req, res) => {
      const row = await session(pool, req);
      const numbers = req.body.numbers;
      check(
        !row.result &&
          row.multipart_id &&
          Array.isArray(numbers) &&
          numbers.length > 0 &&
          numbers.length <= 3,
        '分片参数错误'
      );
      const client = await oss(true);
      const urls = {};
      for (const n of numbers) {
        check(positive(n) && n <= Math.ceil(row.size / PART), '分片编号无效');
        const bytes = Math.min(PART, row.size - (n - 1) * PART);
        urls[n] = await client.signatureUrlV4(
          'PUT',
          300,
          {
            queries: { uploadId: row.multipart_id, partNumber: n },
            headers: { 'Content-Length': String(bytes), 'Content-Type': 'application/octet-stream' },
          },
          row.object_key,
          ['content-length']
        );
      }
      res.json({ urls });
    })
  );
  router.post(
    '/:id/complete',
    wrap(async (req, res) => {
      if (waiting >= 8)
        return res.set('Retry-After', '2').status(429).json({ error: '文件正在排队校验，请稍后重试' });
      waiting++;
      // 避免多张大图同时解码，等待期间也不占用数据库连接。
      const result = completions.then(() =>
        withTransaction(pool, async (db) => {
          const row = await session(db, req, true);
          if (row.result) return safeJson(row.result, {});
          const client = await oss();
          await sealObject(client, row);
          const result = await register(db, client, row, row.spec);
          await db.query('UPDATE oss_uploads SET result=? WHERE id=?', [JSON.stringify(result), row.id]);
          return result;
        })
      );
      completions = result.catch(() => {});
      try {
        res.json(await result);
      } finally {
        waiting--;
      }
    })
  );
  router.delete(
    '/:id',
    wrap(async (req, res) => {
      await withTransaction(pool, async (db) => {
        const row = await session(db, req, true);
        if (!row.result) await db.query('UPDATE oss_uploads SET expires_at=NOW() WHERE id=?', [row.id]);
      });
      res.sendStatus(204);
    })
  );
  router.use((e, _req, res, _next) => {
    if (e.code || !e.status) {
      console.error('[upload]', e.code || e.name);
      return res.status(503).json({ error: '云存储暂不可用，请重试或联系管理员' });
    }
    res.status(e.status).json({ error: e.message });
  });
  return router;
}

export async function claimAvatar(db, upload, userId, target) {
  check(typeof upload === 'string' && /^[0-9a-f-]{36}$/.test(upload), '头像会话无效');
  const [[row]] = await db.query(
    'SELECT * FROM oss_uploads WHERE id=? AND user_id=? AND expires_at>NOW() FOR UPDATE',
    [upload, userId]
  );
  const s = safeJson(row?.spec, {});
  check(
    row?.result && !row.consumed && s.purpose === 'avatar' && s.target === target,
    '头像授权已失效或不属于此名片',
    403
  );
  await db.query('UPDATE oss_uploads SET consumed=TRUE WHERE id=?', [upload]);
  return row.object_key + '.jpg';
}

export async function cleanUploads(pool) {
  const client = await oss();
  const [expired] = await pool.query(
    'SELECT id FROM oss_uploads WHERE expires_at<=NOW() ORDER BY expires_at LIMIT 100'
  );
  for (const { id } of expired)
    await withTransaction(pool, async (db) => {
      const [[row]] = await db.query(
        'SELECT * FROM oss_uploads WHERE id=? AND expires_at<=NOW() FOR UPDATE',
        [id]
      );
      if (!row) return;
      if (!row.result && row.multipart_id)
        await client.abortMultipartUpload(row.object_key, row.multipart_id).catch((e) => {
          if (e.status !== 404) throw e;
        });
      if (!row.multipart_id) await client.delete('inbox/' + id);
      if (!row.result)
        await queueRemove(db, [
          row.object_key,
          row.object_key + '.thumb.jpg',
          row.object_key + '.display.jpg',
        ]);
      if (!row.consumed && safeJson(row.spec, {}).purpose === 'avatar')
        await queueRemove(db, [row.object_key + '.jpg']);
      await db.query('DELETE FROM oss_uploads WHERE id=?', [id]);
    });
  const [keys] = await pool.query('SELECT object_key FROM oss_deletions ORDER BY created_at LIMIT 200');
  for (const { object_key } of keys) {
    await client.delete(object_key);
    await pool.query('DELETE FROM oss_deletions WHERE object_key=?', [object_key]);
  }
}
