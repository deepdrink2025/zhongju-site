import RPC from '@alicloud/pop-core';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { cloudCredentials, cloudKey, oss, objectHead, queueRemove } from '../storage.js';
import { safeJson } from './util.js';
import { withTransaction } from './access.js';
import { aiConfig, transcribeFile } from './ai.js';

const media = (key) => ({ Type: 'OSS', Media: 'oss://' + process.env.OSS_BUCKET + '/' + key });
const token = (value) => createHash('sha256').update(value).digest('hex');
export async function callIMS(action, params) {
  const region = process.env.OSS_REGION;
  const client = new RPC({
    ...(await cloudCredentials()),
    endpoint: process.env.IMS_ENDPOINT || 'https://ice.' + region + '.aliyuncs.com',
    apiVersion: '2020-11-09',
  });
  return client.request(action, params, { method: 'POST', timeout: 60000 });
}

export function conversionConfig(source, destination, template, clip) {
  const output = { TemplateId: template, OutputFileName: path.posix.basename(destination) };
  if (clip)
    output.Features = JSON.stringify({
      Clip: { TimeSpan: { Seek: String(clip.start), Duration: String(clip.duration) } },
    });
  return {
    Inputs: [{ InputFile: media(source) }],
    OutputGroups: [
      {
        GroupConfig: { Type: 'File', OutputFileBase: media(path.posix.dirname(destination) + '/') },
        Outputs: [output],
      },
    ],
  };
}

async function probe(key) {
  const { MediaInfoJob } = await callIMS('SubmitSyncMediaInfoJob', { Input: JSON.stringify(media(key)) });
  const info = MediaInfoJob?.MediaInfoProperty;
  const basic = info?.FileBasicInfo || {};
  const audio = info?.AudioStreamInfoList || [],
    video = info?.VideoStreamInfoList || [];
  const duration = Number(basic.Duration);
  if (!(duration > 0 && Number.isFinite(duration))) throw new Error('IMS 未返回有效时长');
  return {
    duration,
    format: basic.FormatName || '',
    width: Number(basic.Width) || null,
    height: Number(basic.Height) || null,
    audio: audio.map((x) => x.CodecName || x.Codec_name),
    video: video.map((x) => x.CodecName || x.Codec_name),
    pixFmt: video[0]?.PixFmt || video[0]?.Pix_fmt,
  };
}

export function canPlayOriginal(key, info, kind) {
  if (kind === 'audio') return info.format === 'mp3' && info.audio[0] === 'mp3' && !info.video.length;
  return (
    key.endsWith('.mp4') &&
    info.format.split(',').includes('mp4') &&
    info.video[0] === 'h264' &&
    ['yuv420p', 'yuvj420p'].includes(info.pixFmt) &&
    info.width > 0 &&
    info.height > 0 &&
    Math.min(info.width, info.height) <= 720 &&
    info.audio.every((codec) => codec === 'aac')
  );
}

// 同一源、步骤和模板共用幂等键。预算预留也可在进程崩溃后重放。
async function reserve(db, key, duration) {
  const minutes = Math.ceil(duration / 60);
  await withTransaction(db, async (conn) => {
    await conn.query('INSERT IGNORE INTO ims_daily (day_key) VALUES (UTC_DATE())');
    const [[day]] = await conn.query('SELECT minutes FROM ims_daily WHERE day_key=UTC_DATE() FOR UPDATE');
    const [[seen]] = await conn.query('SELECT token FROM ims_reservations WHERE token=?', [key]);
    if (seen) return;
    if (Number(day.minutes) + minutes > Number(process.env.IMS_DAILY_MINUTES || 300)) {
      throw new Error('已达每日云转码分钟上限');
    }
    await conn.query('INSERT INTO ims_reservations (token) VALUES (?)', [key]);
    await conn.query('UPDATE ims_daily SET minutes=minutes+? WHERE day_key=UTC_DATE()', [minutes]);
  });
}

async function defer(db, job, state, seconds = 15) {
  await db.query(
    `UPDATE activity_jobs SET payload=?,status='queued',attempts=GREATEST(0,attempts-1),
    started_at=DATE_ADD(NOW(),INTERVAL ? SECOND) WHERE id=?`,
    [JSON.stringify(state), seconds, job.id]
  );
  return { deferred: true };
}

async function waitForOutput(db, job, s, key, template, clip) {
  const poster = job.kind === 'ims_poster';
  if (!s.cloudId) {
    const [[pending]] = await db.query(
      "SELECT COUNT(*) AS n FROM activity_jobs WHERE status IN ('queued','running') AND JSON_EXTRACT(payload,'$.cloudId') IS NOT NULL"
    );
    if (Number(pending.n) >= Number(process.env.IMS_MAX_CONCURRENT || 2)) return defer(db, job, s, 30);
    let id;
    if (poster) {
      if (!process.env.IMS_SNAPSHOT_TEMPLATE)
        throw Object.assign(new Error('请设置 IMS 视频封面截图模板'), { noRetry: true });
      const r = await callIMS('SubmitSnapshotJob', {
        Input: JSON.stringify(media(s.source)),
        Output: JSON.stringify(media(key)),
        TemplateConfig: JSON.stringify({
          TemplateId: process.env.IMS_SNAPSHOT_TEMPLATE,
          OverwriteParams: { Time: 0, Count: 1, Width: 480 },
        }),
      });
      id = r.JobId;
    } else {
      if (!template) throw new Error('请设置 IMS 播放和音频转码模板');
      const config = conversionConfig(s.source, key, template, clip);
      const idempotency = token(JSON.stringify(config));
      await reserve(db, idempotency, clip?.duration || s.info.duration);
      const r = await callIMS('SubmitMediaConvertJob', {
        ClientToken: idempotency,
        Config: JSON.stringify(config),
      });
      id = r.Job?.JobId;
    }
    if (!id) throw new Error('IMS 未返回任务 ID');
    s.cloudId = id;
    s.submitted = Date.now();
    return defer(db, job, s);
  }
  const r = await callIMS(poster ? 'GetSnapshotJob' : 'GetMediaConvertJob', { JobId: s.cloudId });
  const state = r.Job?.State || r.SnapshotJob?.Status;
  if (['Fail', 'Failed', 'Error', 'Canceled', 'Cancelled'].includes(state))
    throw Object.assign(new Error('IMS 处理失败：' + (r.Job?.Code || state)), { noRetry: true });
  if (!['Success', 'Complete', 'Finished'].includes(state)) {
    if (Date.now() - s.submitted > 24 * 3600000) throw new Error('IMS 任务超时，请检查云端状态');
    return defer(db, job, s, Math.min(120, 15 + Math.floor((Date.now() - s.submitted) / 30000) * 5));
  }
  const head = await objectHead(await oss(), key);
  if (!head || !(Number(head['content-length']) > 0)) throw new Error('IMS 输出文件缺失');
  return null;
}

export async function cloudMediaJob(db, job, asset) {
  const s = safeJson(job.payload, {});
  if (!asset && !s.cloudId) return { removed: true };
  if (!s.source && asset) s.source = asset.stored_name;
  if (!cloudKey(s.source)) throw new Error('请先迁移此历史素材到 OSS，再重试媒体处理');
  const dir = 'objects/media/' + token(s.source).slice(0, 32) + '/';
  const poster = job.kind === 'ims_poster',
    speech = job.kind === 'ims_speech';
  if (speech && !s.cloudId && !aiConfig().asr) return { skipped: true };
  if (!s.info) s.info = await probe(s.source);
  const video = (asset?.kind || s.kind) === 'video';
  s.kind = video ? 'video' : 'audio';
  if ((video && !s.info.video.length) || (!video && !s.info.audio.length))
    throw new Error('媒体流与上传类型不匹配');
  const offset = s.offset || 0;
  const clip = speech ? { start: offset, duration: Math.min(600, s.info.duration - offset) } : null;
  const playable = !poster && !speech && canPlayOriginal(s.source, s.info, s.kind);
  const key = playable
    ? s.source
    : poster
      ? dir + 'cover.jpg'
      : speech
        ? 'work/asr/' + job.id + '/' + offset + '.mp3'
        : dir + (video ? 'play.mp4' : 'play.mp3');
  if (!playable) {
    const deferred = await waitForOutput(
      db,
      job,
      s,
      key,
      video && !speech ? process.env.IMS_VIDEO_TEMPLATE : process.env.IMS_AUDIO_TEMPLATE,
      clip
    );
    if (deferred) return deferred;
  }
  if (!asset || asset.stored_name !== s.source) {
    if (!playable && !speech) await queueRemove(db, [key]);
    return { removed: true };
  }
  if (speech) {
    const client = await oss();
    const head = await objectHead(client, key);
    if (Number(head?.['content-length']) > 16 * 1024 ** 2) throw new Error('转写音频片段超出限制');
    if (!aiConfig().asr) return { skipped: true };
    const { content } = await client.get(key);
    const transcript = await transcribeFile(content);
    s.text = [s.text, transcript.text].filter(Boolean).join('\n');
    s.segments = [
      ...(s.segments || []),
      ...(transcript.segments || []).map((p) => ({ ...p, start: p.start + offset, end: p.end + offset })),
    ];
    if (offset + 600 < s.info.duration) {
      s.offset = offset + 600;
      delete s.cloudId;
      return defer(db, job, s, 0);
    }
    await withTransaction(db, async (conn) => {
      const [[owner]] = await conn.query(
        'SELECT id FROM activity_assets WHERE id=? AND stored_name=? FOR UPDATE',
        [asset.id, s.source]
      );
      if (!owner) return;
      await conn.query(
        `INSERT INTO asset_transcripts (asset_id,text,segments,engine) VALUES (?,?,?,?)
        ON DUPLICATE KEY UPDATE text=VALUES(text),segments=VALUES(segments),engine=VALUES(engine)`,
        [asset.id, s.text, JSON.stringify(s.segments), transcript.engine]
      );
      await conn.query('UPDATE activity_assets SET ai_text=? WHERE id=?', [s.text.slice(0, 20000), asset.id]);
    });
  } else {
    if (!poster && !playable) {
      const out = await probe(key);
      if (
        Math.abs(out.duration - s.info.duration) > Math.min(1, s.info.duration * 0.1) + 0.1 ||
        (video && (!out.video.length || Boolean(out.audio.length) !== Boolean(s.info.audio.length))) ||
        (!video && !out.audio.length)
      )
        throw new Error('IMS 输出的媒体流或时长不匹配');
    }
    await withTransaction(db, async (conn) => {
      const [[row]] = await conn.query(
        'SELECT playback_name,stored_name FROM activity_assets WHERE id=? FOR UPDATE',
        [asset.id]
      );
      if (row?.stored_name !== s.source) {
        if (!playable) await queueRemove(conn, [key]);
        return;
      }
      if (poster) return conn.query('UPDATE activity_assets SET thumb_name=? WHERE id=?', [key, asset.id]);
      await conn.query(
        "UPDATE activity_assets SET playback_name=?,duration=?,width=?,height=?,status='ready',status_note=NULL WHERE id=?",
        [key, s.info.duration, s.info.width, s.info.height, asset.id]
      );
      if (row.playback_name !== key)
        for (const kind of [
          video && 'ims_poster',
          aiConfig().asr && s.info.audio.length && 'ims_speech',
        ].filter(Boolean)) {
          await conn.query('INSERT INTO activity_jobs (activity_id,asset_id,kind,payload) VALUES (?,?,?,?)', [
            asset.activity_id,
            asset.id,
            kind,
            JSON.stringify({ source: s.source, info: s.info, kind: s.kind }),
          ]);
        }
    });
  }
  return { jobId: s.cloudId, duration: s.info.duration };
}
