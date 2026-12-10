/** 默认盘点，--apply 在 OSS 校验后切换单条记录。旧卷始终只读。 */
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { pool } from './db.js';
import { cloudKey, oss, objectHead } from './storage.js';
import { isPdf, rasterMime, localMediaMime } from './activities/media.js';
import { withTransaction } from './activities/access.js';
import { extOf } from './activities/util.js';
import { ALLOWED_MIME } from './contracts/util.js';

const root = process.env.FILES_DIR || '/data/files';
const apply = process.argv.includes('--apply');
const supported = ['activity_assets', 'contract_files', 'activity_expense_files', 'asset_segments', 'cards'];
const only = process.argv
  .slice(2)
  .find((arg) => arg.startsWith('--table='))
  ?.slice(8);
if (only && !supported.includes(only)) throw new Error('未知迁移表');
const tables = only ? [only] : supported;
let failures = 0;
async function digest(stream) {
  const hash = createHash('sha256');
  for await (const chunk of stream) hash.update(chunk);
  return hash.digest('hex');
}
async function verifiedCopy(client, purpose, id, input, ext, mime = 'application/octet-stream') {
  const stream = () => (Buffer.isBuffer(input) ? Readable.from([input]) : createReadStream(input));
  const sha = await digest(stream());
  const key = `objects/${purpose}/legacy-${id}/${sha}${ext}`;
  if (!(await objectHead(client, key))) {
    if (Buffer.isBuffer(input)) await client.put(key, input, { mime });
    else
      await client.multipartUpload(key, input, {
        parallel: 1,
        partSize: 8 * 1024 ** 2,
        mime,
      });
  }
  const remote = (await client.getStream(key)).stream;
  if ((await digest(remote)) !== sha) throw new Error('OSS 回读校验失败');
  return { key, sha };
}

async function migrate(table, row) {
  const card = table === 'cards',
    segment = table === 'asset_segments',
    asset = table === 'activity_assets';
  const contract = table === 'contract_files';
  const keys = card
    ? ['avatar']
    : segment
      ? ['thumb_name']
      : asset
        ? ['stored_name', 'thumb_name', 'playback_name']
        : ['stored_name'];
  const old = keys.filter((k) => row[k] && !cloudKey(row[k]));
  if (!old.length) return;
  const updates = {};
  const client = apply ? await oss() : null;
  const dir = contract ? root : path.join(root, 'activities', String(row.activity_id));
  let bytes = 0;
  const seen = new Map();
  for (const field of old) {
    const value = row[field];
    let input,
      ext = extOf(value),
      mime;
    if (card) {
      const match = /^data:image\/(?:png|jpeg);base64,([A-Za-z0-9+/=]+)$/.exec(value);
      if (!match) throw new Error('未知历史头像格式');
      input = Buffer.from(match[1], 'base64');
      if ((await rasterMime(input)) !== 'image/jpeg') {
        const { default: sharp } = await import('sharp');
        input = await sharp(input, { limitInputPixels: 1024 ** 2 })
          .rotate()
          .resize(180, 180)
          .jpeg()
          .toBuffer();
      }
      ext = '.jpg';
      mime = 'image/jpeg';
      bytes += input.length;
    } else {
      if (path.basename(value) !== value) throw new Error('未知历史文件路径');
      input = path.join(dir, value);
      const stat = await fs.lstat(input);
      if (!stat.isFile()) throw new Error('历史路径不是普通文件');
      bytes += stat.size;
      if (contract || table === 'activity_expense_files' || row.kind === 'image' || field === 'thumb_name') {
        mime = (await rasterMime(input)) || ((await isPdf(input)) ? 'application/pdf' : null);
        if (
          !mime ||
          ((field === 'thumb_name' || (row.kind === 'image' && field === 'playback_name')) &&
            mime !== 'image/jpeg')
        )
          throw new Error('图片或附件内容与用途不符');
        if (contract && !ALLOWED_MIME[mime]) throw new Error('未知合同格式');
        if (field === 'stored_name' && !contract) updates.mime = mime;
        ext = ALLOWED_MIME[mime] || ext;
      }
      if (
        row.kind === 'video' &&
        field === 'playback_name' &&
        (await localMediaMime(input, 'video')) !== 'video/mp4'
      )
        throw new Error('播放版格式不符');
    }
    if (seen.has(value)) {
      updates[field] = seen.get(value);
      continue;
    }
    if (apply) {
      const purpose = card
        ? 'avatar'
        : contract
          ? 'contract'
          : table === 'activity_expense_files'
            ? 'expense'
            : ['audio', 'video'].includes(row.kind)
              ? 'source-media'
              : 'asset';
      const { key, sha } = await verifiedCopy(client, purpose, table + '-' + row.id, input, ext, mime || (field === 'playback_name' && row.kind === 'video' ? 'video/mp4' : undefined));
      if (contract && row.sha256 && sha !== row.sha256) throw new Error('合同原件与数据库校验值不符');
      updates[field] = key;
      if (field === 'stored_name' && asset) updates.sha256 = sha;
      seen.set(value, key);
    }
  }
  if (apply)
    await withTransaction(pool, async (db) => {
      const [[live]] = await db.query(`SELECT * FROM ${table} WHERE id=? FOR UPDATE`, [row.id]);
      if (!live || keys.some((k) => live[k] !== row[k])) throw new Error('迁移期间记录已改变，请重新盘点');
      await db.query(`UPDATE ${table} SET ? WHERE id=?`, [updates, row.id]);
      if (asset && ['audio', 'video'].includes(row.kind) && !row.playback_name) {
        const kind = row.kind === 'video' ? 'video_prepare' : 'audio_transcribe';
        const [[job]] = await db.query(
          "SELECT id FROM activity_jobs WHERE asset_id=? AND kind=? AND status IN ('running','queued')",
          [row.id, kind]
        );
        if (!job)
          await db.query('INSERT INTO activity_jobs (activity_id,asset_id,kind) VALUES (?,?,?)', [
            row.activity_id,
            row.id,
            kind,
          ]);
      }
    });
  console.log(
    JSON.stringify({
      table,
      id: row.id,
      bytes,
      files: old.length,
      applied: apply,
      objects: apply
        ? old.map((field) => ({ field, old: card ? 'avatar' : row[field], key: updates[field] }))
        : undefined,
    })
  );
}

try {
  for (const table of tables) {
    let cursor = table === 'cards' ? '' : 0;
    for (;;) {
      const sql =
        table === 'asset_segments'
          ? 'SELECT s.*,a.activity_id FROM asset_segments s JOIN activity_assets a ON a.id=s.asset_id WHERE s.id>? ORDER BY s.id LIMIT 40'
          : `SELECT * FROM ${table} WHERE id>? ORDER BY id LIMIT 40`;
      const [rows] = await pool.query(sql, [cursor]);
      if (!rows.length) break;
      for (const row of rows) {
        cursor = row.id;
        try {
          await migrate(table, row);
        } catch (e) {
          failures++;
          console.error(JSON.stringify({ table, id: row.id, error: e.code || e.message }));
        }
      }
    }
  }
} finally {
  await pool.end();
}
if (failures) process.exitCode = 1;
