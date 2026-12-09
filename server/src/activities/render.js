/**
 * 生成物 HTML 渲染
 *
 * 关键取舍：AI 只产出结构化 JSON，HTML 由本文件渲染。
 * 好处：样式稳定、移动端可控、天然规避 XSS（所有文本都转义）。
 * 图片地址里的 __TOKEN__ 在预览/发布时替换为对应 token，避免把凭证写进落库的 HTML。
 */
import { sanitizeDesignCss } from './design.js';
import { dateOnly, escapeHtml, fmtDuration, safeJson } from './util.js';

const e = escapeHtml;

function imageSrc(assetId, variant = 'thumb') {
  return `/api/activity/assets/${assetId}/${variant === 'thumb' ? 'thumb' : 'display'}?token=__TOKEN__`;
}

function photoOf(asset) {
  return {
    id: asset.id,
    thumb: imageSrc(asset.id, 'thumb'),
    full: imageSrc(asset.id, 'display'),
    caption: String(asset.note || asset.ai_text || '').slice(0, 80),
  };
}

export function renderArticleHtml({ activity, dayLabel, content, assetsById, mode = 'preview' }) {
  const c = safeJson(content, {}) || {};
  const sections = Array.isArray(c.sections) ? c.sections : [];
  const quotes = Array.isArray(c.quotes) ? c.quotes : [];
  const photoIds = (Array.isArray(c.photo_ids) ? c.photo_ids : []).filter((id) => assetsById?.[id]);
  const cover = photoIds[0] ? assetsById[photoIds[0]] : null;
  const gallery = photoIds.slice(1, 9).map((id) => assetsById[id]).filter(Boolean);

  const metaBits = [c.subtitle, activity?.organizer, activity?.location].filter(Boolean);

  const body = sections
    .map(
      (s) => `
      <section class="sec">
        ${s.heading ? `<h2>${e(s.heading)}</h2>` : ''}
        <ul>${(s.bullets || []).map((b) => `<li>${e(b)}</li>`).join('')}</ul>
      </section>`
    )
    .join('');

  const quoteHtml = quotes.length
    ? `<section class="sec"><h2>值得记住的几句话</h2>${quotes
        .map(
          (q) => `<blockquote>${e(q.text)}${q.ts ? `<cite>${e(q.ts)}</cite>` : ''}</blockquote>`
        )
        .join('')}</section>`
    : '';

  const galleryHtml = gallery.length
    ? `<section class="sec"><h2>现场</h2><div class="grid">${gallery
        .map(
          (a) =>
            `<figure><img src="${imageSrc(a.id, 'display')}" alt="${e(
              a.ai_text || a.original_name || ''
            )}" loading="lazy" /></figure>`
        )
        .join('')}</div></section>`
    : '';

  const audioMinutes = Object.values(assetsById || {})
    .filter((a) => a.kind === 'audio' || a.kind === 'video')
    .reduce((sum, a) => sum + (Number(a.duration) || 0), 0);

  const footMeta = [
    audioMinutes ? `音视频 ${fmtDuration(audioMinutes)}` : '',
    Object.keys(assetsById || {}).length ? `素材 ${Object.keys(assetsById).length} 件` : '',
  ]
    .filter(Boolean)
    .join(' · ');
  const designCss = sanitizeDesignCss(c.design_css);

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="robots" content="noindex" />
<title>${e(c.title || activity?.title || '活动记录')}</title>
<style>
  * { box-sizing:border-box; }
  body { margin:0; background:#fff; color:#222; font-family:"PingFang SC","Microsoft YaHei",sans-serif; line-height:1.75; }
  .page { max-width:720px; margin:0 auto; background:#fff; }
  .cover { width:100%; aspect-ratio:16/9; object-fit:cover; display:block; }
  .head, .sec, .foot, .empty { padding:22px; }
  h1 { font-size:26px; line-height:1.35; margin:8px 0; font-weight:600; }
  h2 { font-size:16px; margin:0 0 10px; font-weight:600; }
  .meta, .foot, .empty { color:#555; font-size:13px; }
  .lead { margin:0 22px 8px; font-size:15px; }
  ul { margin:0; padding-left:1.2em; }
  li { margin:6px 0; }
  blockquote { margin:8px 0; padding:0 0 0 12px; }
  blockquote cite { display:block; margin-top:4px; font-style:normal; font-size:12px; color:#666; }
  .grid { display:grid; grid-template-columns:repeat(2,1fr); gap:8px; }
  @media (min-width:560px){ .grid { grid-template-columns:repeat(3,1fr); } }
  figure { margin:0; }
  figure img { width:100%; height:100%; object-fit:cover; display:block; aspect-ratio:4/3; }
  .foot strong { display:block; margin-bottom:4px; font-size:13px; font-weight:500; }
  ${designCss}
</style>
</head>
<body>
<div class="page">
  ${cover ? `<img class="cover" src="${imageSrc(cover.id, 'display')}" alt="" />` : ''}
  <div class="head">
    ${dayLabel ? `<div class="kicker">${e(dayLabel)}</div>` : ''}
    <h1>${e(c.title || activity?.title || '活动记录')}</h1>
    ${metaBits.length ? `<div class="meta">${e(metaBits.join(' · '))}</div>` : ''}
  </div>
  ${c.lead ? `<div class="lead">${e(c.lead)}</div>` : ''}
  ${body || quoteHtml || galleryHtml ? `${body}${quoteHtml}${galleryHtml}` : '<div class="empty">这一天还没有可展示的内容。</div>'}
  ${c.closing ? `<div class="sec"><p>${e(c.closing)}</p></div>` : ''}
  <div class="foot">
    <strong>${e(activity?.organizer || '中聚人力')}</strong>
    ${footMeta ? `${e(footMeta)}<br/>` : ''}
    ${mode === 'preview' ? '预览稿 · 尚未对外发布' : ''}
  </div>
</div>
</body>
</html>`;
}

/* ==================================================================
 * M1.8：三类新生成物
 * - renderTimelineHtml   活动时间轴宣传页（按素材时间排文字和图片，页面内 JS 渲染）
 * - renderGovReportHtml  政府汇报：正式总结 + 财务台账（公文风、真实花销数据）
 * - renderMediaSummaryHtml 媒体宣发总结文案（总体/朋友圈/短讯三块）
 * ================================================================== */

/** 把对象嵌进 <script> 时防止 </script> 提前闭合 */
function jsonForScript(data) {
  return JSON.stringify(data).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

function fmtCNDate(d) {
  // mysql2 的 DATE 列会返回 Date 对象，先归一成 YYYY-MM-DD 再格式化
  const iso = dateOnly(d);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  return m ? `${Number(m[2])}月${Number(m[3])}日` : String(d || '');
}

const TIMELINE_SOURCE = {
  image: '图片',
  audio: '录音转写',
  video: '录像转写',
  doc: '文件摘录',
  note: '现场速记',
};

function parseWhen(value) {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

function clockText(value) {
  const d = parseWhen(value);
  if (!d) return '';
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function fmtOffset(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(ss)}` : `${pad(m)}:${pad(ss)}`;
}

/** 图片、音视频的用户说明优先保留。文档正文不前置说明，避免打乱流程里的时间行 */
function withUserNote(asset, body) {
  const note = String(asset?.note || '').trim();
  const text = String(body || '').trim();
  if (!note || asset?.kind === 'doc' || text.includes(note)) return text;
  return `用户说明：${note}${text ? `\n${text}` : ''}`;
}

function transcriptSegments(raw) {
  const parsed = safeJson(raw, []);
  return (Array.isArray(parsed) ? parsed : [])
    .map((s) => ({ start: Number(s?.start) || 0, text: String(s?.text || '').replace(/\s+/g, ' ').trim() }))
    .filter((s) => s.text.length >= 8);
}

/** 给模型看的抽出文字：比页面上的摘录更长，仍截断，避免整段转写进提示词 */
function timelineSourceText(asset) {
  const segments = transcriptSegments(asset?.segments);
  if (segments.length >= 3) {
    const step = Math.max(1, Math.floor(segments.length / 12));
    const picks = [];
    for (let i = 0; i < segments.length && picks.length < 12; i += step) picks.push(segments[i]);
    const last = segments[segments.length - 1];
    if (picks[picks.length - 1] !== last) picks.push(last);
    return withUserNote(asset, picks.map((s) => `${fmtOffset(s.start)} ${s.text.slice(0, 120)}`).join('\n')).slice(0, 1500);
  }
  const raw = withUserNote(asset, String(asset?.transcript || asset?.ai_text || (asset?.kind === 'doc' ? asset?.note : '') || '')).replace(/[ \t]+/g, ' ').trim();
  if (raw.length <= 1500) return raw;
  return `${raw.slice(0, 700)}\n…\n${raw.slice(-500)}`;
}

/** 没能调用 AI 时，页面上先放一段短摘录，不把长转写整段铺开 */
function timelineExcerpt(asset) {
  const segments = transcriptSegments(asset?.segments);
  if (segments.length >= 3) {
    const picks = [segments[0], segments[Math.floor(segments.length / 2)], segments[segments.length - 1]];
    const seen = new Set();
    return picks
      .filter((s) => {
        if (seen.has(s.text)) return false;
        seen.add(s.text);
        return true;
      })
      .map((s) => `${fmtOffset(s.start)} ${s.text.slice(0, 80)}`)
      .join('\n');
  }
  const raw = withUserNote(asset, asset?.transcript || asset?.ai_text || '').replace(/\s+/g, ' ').trim();
  if (!raw) return '';
  const parts = raw.split(/(?<=[。！？!?])\s*/).map((s) => s.trim()).filter((s) => s.length >= 8);
  if (parts.length <= 1) return raw.slice(0, 220);
  const mid = parts[Math.floor(parts.length / 2)];
  const joined = parts[0] === mid ? parts[0] : `${parts[0]}${mid}`;
  return joined.length > 280 ? `${joined.slice(0, 280)}…` : joined;
}

/**
 * 流程类文件往往一行一个时间点。至少两行带钟点时拆成多条，
 * 让时间轴按文件里的流程走，而不是把整份文件收成一条。
 */
function splitScheduleLines(text) {
  const lines = String(text || '')
    .split(/\n+/)
    .map((s) => s.replace(/^[·•\-\s]+/, '').trim())
    .filter((s) => s && !/^[·•\s]+$/.test(s));
  const timed = [];
  for (const line of lines) {
    const m = line.match(/(\d{1,2})[:：](\d{2})/);
    if (!m) continue;
    const clock = `${String(m[1]).padStart(2, '0')}:${m[2]}`;
    const pieces = line.split(/[|｜]/);
    const body = (pieces.length > 1 ? pieces.slice(1).join('｜') : line).replace(/\s+/g, ' ').trim();
    if (!body) continue;
    timed.push({
      clock,
      title: body.slice(0, 18),
      body,
      raw: line,
    });
  }
  return timed.length >= 2 ? timed : null;
}

function atOnDay(day, clock) {
  const iso = dateOnly(day?.day_date) || '1970-01-01';
  const d = new Date(`${iso}T${clock}:00`);
  return Number.isNaN(d.getTime()) ? 0 : d.getTime();
}

function timelineTitle(asset, excerpt) {
  const note = String(asset?.note || '').trim();
  if (note && note.length <= 30 && note !== excerpt) return note;
  const line = String(excerpt || '').split('\n')[0].replace(/^\d{1,2}:\d{2}(?::\d{2})?\s*/, '').trim();
  if (line) return line.slice(0, 24);
  return String(asset?.original_name || '现场记录').replace(/\.[^.]+$/, '').slice(0, 24);
}

function assetSortMs(asset, day) {
  const captured = parseWhen(asset?.captured_at);
  if (captured) return captured.getTime();
  const created = parseWhen(asset?.created_at);
  const dayStart = parseWhen(day?.day_date ? `${dateOnly(day.day_date)}T00:00:00` : null);
  if (dayStart && created) {
    return dayStart.getTime() + ((created.getHours() * 60 + created.getMinutes()) * 60 + created.getSeconds()) * 1000;
  }
  if (created) return created.getTime();
  return dayStart ? dayStart.getTime() : Number(asset?.id) || 0;
}

function dayForAsset(asset, days) {
  const list = days || [];
  if (asset?.day_id) {
    const hit = list.find((d) => d.id === asset.day_id);
    if (hit) return hit;
  }
  const captured = parseWhen(asset?.captured_at);
  if (captured) {
    const iso = dateOnly(captured);
    const hit = list.find((d) => dateOnly(d.day_date) === iso);
    if (hit) return hit;
  }
  return null;
}

/**
 * 时间轴宣传页的事件骨架。时间、顺序和照片由代码排定；
 * source_text 是抽出的原文，交给 AI 归纳成 title/text。AI 不可用时页面先显示短摘录。
 * 拍摄时间相距 20 分钟以内的照片，挂到最近的一条文字记录上。
 */
export function buildTimelinePageData({ activity, days, assets, headline } = {}) {
  const dayList = days || [];
  const drafts = [];
  for (const asset of assets || []) {
    const day = dayForAsset(asset, dayList);
    const excerpt = timelineExcerpt(asset);
    const sourceText = timelineSourceText(asset);
    const at = assetSortMs(asset, day);
    if (asset.kind === 'image') {
      drafts.push({
        role: 'photo',
        at,
        captured: Boolean(parseWhen(asset.captured_at)),
        dayId: day?.id || 0,
        title: timelineTitle(asset, excerpt),
        text: excerpt && excerpt !== String(asset.note || '').trim() ? excerpt : '',
        sourceText,
        source: TIMELINE_SOURCE.image,
        photos: [photoOf(asset)],
      });
      continue;
    }
    if (!excerpt && !sourceText) continue;
    if (!['audio', 'video', 'doc', 'note'].includes(asset.kind)) continue;
    const schedule = asset.kind === 'doc' || asset.kind === 'note' ? splitScheduleLines(sourceText || excerpt) : null;
    if (schedule) {
      const hostDay = day || (dayList.length === 1 ? dayList[0] : null);
      for (const piece of schedule) {
        drafts.push({
          role: 'text',
          at: atOnDay(hostDay, piece.clock),
          captured: true,
          timeOverride: piece.clock,
          dayId: hostDay?.id || 0,
          title: piece.title,
          text: piece.body,
          sourceText: piece.raw,
          source: TIMELINE_SOURCE[asset.kind] || '现场记录',
          photos: [],
        });
      }
      continue;
    }
    const hostDay = day || ((asset.kind === 'doc' || asset.kind === 'note') && dayList.length === 1 ? dayList[0] : null);
    drafts.push({
      role: 'text',
      at,
      captured: Boolean(parseWhen(asset.captured_at)),
      dayId: hostDay?.id || 0,
      title: timelineTitle(asset, excerpt),
      text: excerpt,
      sourceText,
      source: TIMELINE_SOURCE[asset.kind] || '现场记录',
      photos: [],
    });
  }

  const texts = drafts.filter((d) => d.role === 'text');
  const kept = [];
  for (const draft of drafts) {
    if (draft.role !== 'photo' || !draft.captured) {
      kept.push(draft);
      continue;
    }
    let host = null;
    let best = 20 * 60 * 1000 + 1;
    for (const text of texts) {
      if (!text.captured || text.dayId !== draft.dayId) continue;
      const gap = Math.abs(text.at - draft.at);
      if (gap <= 20 * 60 * 1000 && gap < best) {
        host = text;
        best = gap;
      }
    }
    if (host) host.photos.push(...draft.photos);
    else kept.push(draft);
  }

  const byDay = new Map(dayList.map((d) => [d.id, []]));
  const loose = [];
  for (const ev of kept.sort((a, b) => a.at - b.at || a.title.localeCompare(b.title, 'zh'))) {
    const item = {
      time: ev.timeOverride || (ev.captured ? clockText(ev.at) : ''),
      title: ev.title,
      text: ev.text && ev.text !== ev.title ? ev.text : '',
      source: ev.source,
      source_text: String(ev.sourceText || ev.text || ev.photos?.[0]?.caption || '').trim(),
      photos: ev.photos,
    };
    if (ev.dayId && byDay.has(ev.dayId)) byDay.get(ev.dayId).push(item);
    else loose.push(item);
  }

  return {
    headline: headline || activity?.title || '活动回顾',
    meta: [fmtCNDate(activity?.activity_date), activity?.location, activity?.organizer].filter(Boolean).join(' · '),
    intro: '',
    days: dayList.map((d) => ({
      id: d.id,
      label: d.label,
      date: fmtCNDate(d.day_date),
      events: byDay.get(d.id) || [],
    })),
    looseEvents: loose,
  };
}

const KIND_LABEL = { image: '图片', audio: '录音', video: '录像', doc: '文件', note: '速记' };

/** 全部上传资料的简表，交给模型通盘判断哪些是重点 */
export function timelineMaterialBriefs(assets) {
  return (assets || []).map((asset) => ({
    id: Number(asset.id),
    kind: KIND_LABEL[asset.kind] || asset.kind || '资料',
    name: String(asset.original_name || '').slice(0, 80),
    text: withUserNote(asset, asset.kind === 'doc' ? (asset.ai_text || asset.note || '') : (asset.transcript || asset.ai_text || '')).replace(/[ \t]+/g, ' ').trim().slice(0, 1500),
  }));
}

function clocksInAssets(assets) {
  const clocks = new Set();
  for (const asset of assets || []) {
    const blob = `${asset.transcript || ''}\n${asset.ai_text || ''}\n${asset.note || ''}`;
    for (const m of blob.matchAll(/(\d{1,2})[:：](\d{2})/g)) {
      clocks.add(`${String(m[1]).padStart(2, '0')}:${m[2]}`);
    }
  }
  return clocks;
}

/**
 * 用模型通盘整理的结果替换骨架。
 * 每条重点只能挂已上传的资料；没被点到的图片和文件仍留在时间轴末尾，不丢掉。
 * 钟点必须在资料原文里出现过。
 */
export function applyTimelinePlan(page, plan, assets) {
  const list = assets || [];
  const byId = new Map(list.map((asset) => [Number(asset.id), asset]));
  const clocks = clocksInAssets(list);
  const used = new Set();
  const events = [];
  for (const row of plan || []) {
    const ids = [...new Set((row.asset_ids || []).map(Number).filter((id) => byId.has(id)))];
    const title = String(row.title || '').trim().slice(0, 40);
    const text = String(row.text || '').trim().slice(0, 320);
    if (!ids.length || (!title && !text)) continue;
    ids.forEach((id) => used.add(id));
    let time = String(row.time || '').trim();
    const tm = time.match(/^(\d{1,2}):(\d{2})$/);
    time = tm ? `${String(tm[1]).padStart(2, '0')}:${tm[2]}` : '';
    if (time && !clocks.has(time)) time = '';
    events.push({
      time,
      title: title || '现场',
      text: text && text !== title ? text : '',
      source: '综合素材',
      highlight: Boolean(row.highlight),
      photos: ids.filter((id) => byId.get(id).kind === 'image').map((id) => photoOf(byId.get(id))),
    });
  }
  if (!events.length) return false;

  const restImages = list.filter((asset) => asset.kind === 'image' && !used.has(Number(asset.id)));
  if (restImages.length) {
    events.push({
      time: '',
      title: '其他现场照片',
      text: '',
      source: '图片',
      highlight: false,
      photos: restImages.map(photoOf),
    });
  }
  for (const asset of list) {
    if (asset.kind === 'image' || used.has(Number(asset.id))) continue;
    const raw = String(asset.transcript || asset.ai_text || asset.note || '').replace(/\s+/g, ' ').trim();
    events.push({
      time: '',
      title: String(asset.original_name || '现场资料').replace(/\.[^.]+$/, '').slice(0, 24),
      text: raw ? raw.slice(0, 280) : (asset.kind === 'audio' || asset.kind === 'video' ? '已上传，尚未转出文字。' : '已上传，没有抽出可用文字。'),
      source: KIND_LABEL[asset.kind] || '资料',
      highlight: false,
      photos: [],
    });
  }

  const host = (page.days || [])[0];
  if (host) {
    for (const day of page.days) day.events = day === host ? events : [];
    page.looseEvents = [];
  } else {
    page.looseEvents = events;
  }
  page.summarized = true;
  page.intro = '';
  return true;
}

/** 手写的当日重点放在对应那天最前，并标为重点。已有同文时不重复插入 */
export function prependDayHighlights(page, days) {
  for (const day of days || []) {
    const text = String(day.highlight || '').trim();
    if (!text) continue;
    const bucket = (page?.days || []).find((item) => item.id === day.id) || (page?.days || [])[0];
    if (!bucket) continue;
    if ((bucket.events || []).some((ev) => ev.source === '手写重点' && ev.text === text)) continue;
    bucket.events = bucket.events || [];
    bucket.events.unshift({
      time: '',
      title: '当日重点',
      text: text.slice(0, 2000),
      source: '手写重点',
      highlight: true,
      photos: [],
    });
  }
  return page;
}

/** AI 没能通盘整理时，流程文件上的条目仍作为重点 */
export function markTimelineHighlights(page) {
  for (const ev of timelineEventsInOrder(page)) {
    ev.highlight = ev.source === '文件摘录' || String(ev.text || '').length >= 40;
  }
  return page;
}

function timelineEventsInOrder(page) {
  return [
    ...(page?.days || []).flatMap((d) => d.events || []),
    ...(page?.looseEvents || []),
  ];
}

/** 按页面上的事件顺序编号，供模型逐条归纳。source_text 不进最终网页 */
export function timelineEventRows(page) {
  const rows = [];
  const push = (ev, day) => {
    rows.push({
      index: rows.length,
      day: day?.label || '',
      date: day?.date || '',
      time: ev.time || '',
      source: ev.source || '',
      text: String(ev.source_text || ev.text || '').trim(),
      captions: (ev.photos || []).map((p) => p.caption).filter(Boolean),
    });
  };
  for (const day of page?.days || []) for (const ev of day.events || []) push(ev, day);
  for (const ev of page?.looseEvents || []) push(ev, null);
  return rows;
}

/** 只替换对应序号的标题和正文。时间、来源、照片和条数保持不变 */
export function applyTimelineSummaries(page, summaries) {
  const events = timelineEventsInOrder(page);
  const byIndex = new Map();
  for (const row of summaries || []) {
    const index = Number(row?.index);
    if (!Number.isInteger(index) || index < 0 || index >= events.length || byIndex.has(index)) continue;
    const title = String(row.title || '').trim().slice(0, 40);
    const text = String(row.text || '').trim().slice(0, 320);
    if (!title && !text) continue;
    byIndex.set(index, { title, text });
  }
  events.forEach((ev, index) => {
    const hit = byIndex.get(index);
    if (!hit) return;
    if (hit.title) ev.title = hit.title;
    if (hit.text) ev.text = hit.text;
  });
  page.intro = '';
  page.summarized = byIndex.size > 0;
  return page;
}

function timelineEmbedData(data) {
  const strip = (ev) => ({
    time: ev.time || '',
    title: ev.title || '',
    text: ev.text || '',
    source: ev.source || '',
    highlight: Boolean(ev.highlight),
    photos: ev.photos || [],
  });
  return {
    headline: data.headline,
    meta: data.meta,
    intro: data.intro,
    days: (data.days || []).map((d) => ({ label: d.label, date: d.date, events: (d.events || []).map(strip) })),
    looseEvents: (data.looseEvents || []).map(strip),
  };
}

/**
 * 活动时间轴宣传页：文字和图片按素材时间嵌在页面里，由浏览器端 JS 渲染。
 * 传入 page 时用已经归纳好的事件；否则现排一份骨架。
 * 素材照片地址带 __TOKEN__，预览/发布时替换。
 */
export function renderTimelineHtml({ activity, days, assets, headline, page, mode = 'preview' } = {}) {
  const data = timelineEmbedData(page || buildTimelinePageData({ activity, days, assets, headline }));
  const designCss = sanitizeDesignCss(page?.design_css);

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="robots" content="noindex" />
<title>${e(data.headline)} · 活动时间轴</title>
<style>
  * { box-sizing:border-box; }
  body { margin:0; background:#fff; color:#222; font-family:"PingFang SC","Microsoft YaHei",sans-serif; line-height:1.7; }
  .hero { padding:36px 24px 28px; }
  .hero-in { max-width:760px; margin:0 auto; }
  .hero .tag { display:inline-block; font-size:13px; }
  .hero h1 { font-size:26px; margin:10px 0 6px; font-weight:600; line-height:1.4; }
  .hero .meta { font-size:14px; color:#555; }
  .intro { max-width:760px; margin:0 auto; padding:0 24px; }
  .intro p { margin:0; font-size:15px; }
  .wrap { max-width:760px; margin:0 auto; padding:24px 24px 48px; }
  .tabs { display:flex; flex-wrap:wrap; gap:8px; margin-bottom:18px; }
  .tabs button { border:1px solid #ccc; background:#fff; color:#333; padding:4px 12px; font-size:13px; cursor:pointer; }
  .tl { position:relative; padding-left:22px; }
  .tl::before { content:""; position:absolute; left:6px; top:6px; bottom:6px; width:1px; background:#ccc; }
  .day { position:relative; padding-bottom:28px; }
  .day::before { content:""; position:absolute; left:-20px; top:8px; width:8px; height:8px; background:#222; }
  .day h2 { margin:0 0 2px; font-size:17px; font-weight:600; }
  .day .d-date { color:#666; font-size:13px; margin-bottom:10px; }
  .ev { padding:8px 0 12px; margin:0 0 8px; }
  .ev-key { display:inline-block; font-size:12px; margin-bottom:4px; }
  .ev-time { font-size:13px; font-weight:600; font-variant-numeric:tabular-nums; }
  .ev h3 { margin:2px 0 4px; font-size:15px; font-weight:600; line-height:1.45; }
  .ev-src { color:#666; font-size:12px; margin-bottom:4px; }
  .ev p { margin:0 0 8px; font-size:14px; white-space:pre-wrap; }
  .grid { display:grid; grid-template-columns:repeat(2,1fr); gap:8px; }
  @media (min-width:600px){ .grid { grid-template-columns:repeat(3,1fr); } }
  .ph { margin:0; position:relative; background:#eee; aspect-ratio:4/3; cursor:zoom-in; overflow:hidden; }
  .ph img { width:100%; height:100%; object-fit:cover; display:block; }
  .ph figcaption { position:absolute; left:0; right:0; bottom:0; padding:16px 8px 6px; font-size:12px; color:#fff; background:rgba(0,0,0,.45); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .lb { position:fixed; inset:0; background:rgba(0,0,0,.88); display:none; align-items:center; justify-content:center; z-index:9; cursor:zoom-out; flex-direction:column; gap:12px; padding:24px; }
  .lb.on { display:flex; }
  .lb img { max-width:92vw; max-height:80vh; }
  .lb p { color:#eee; font-size:13px; margin:0; text-align:center; max-width:80vw; }
  .empty { color:#666; font-size:14px; padding:18px 0; }
  .foot { text-align:center; color:#666; font-size:12px; padding:0 0 36px; }
  ${designCss}
</style>
</head>
<body>
  <div class="hero"><div class="hero-in">
    <span class="tag">活动回顾</span>
    <h1 id="h1"></h1>
    <div class="meta" id="meta"></div>
  </div></div>
  ${data.intro ? '<div class="intro"><p id="intro"></p></div>' : ''}
  <div class="wrap">
    <div class="tabs" id="tabs"></div>
    <div class="tl" id="tl"></div>
    <div class="foot">${e(activity?.organizer || '')}${mode === 'preview' ? ' · 预览稿' : ''}</div>
  </div>
  <div class="lb" id="lb"><img id="lb-img" alt="" /><p id="lb-cap"></p></div>
<script>
var DATA = ${jsonForScript(data)};
document.getElementById('h1').textContent = DATA.headline;
document.getElementById('meta').textContent = DATA.meta;
var introEl = document.getElementById('intro');
if (introEl) introEl.textContent = DATA.intro;
var tabsEl = document.getElementById('tabs');
var tlEl = document.getElementById('tl');
var lb = document.getElementById('lb');
var lbImg = document.getElementById('lb-img');
var lbCap = document.getElementById('lb-cap');
var allDays = DATA.days.filter(function(d){ return d.events && d.events.length; });
if (DATA.looseEvents && DATA.looseEvents.length) allDays.push({ label: '未归到日程', date: '', events: DATA.looseEvents });
function addPhotos(parent, photos) {
  if (!photos || !photos.length) return;
  var grid = document.createElement('div'); grid.className = 'grid';
  photos.forEach(function(p) {
    var fig = document.createElement('figure'); fig.className = 'ph';
    var img = document.createElement('img'); img.src = p.thumb; img.loading = 'lazy'; img.alt = p.caption || '';
    img.onclick = function() { lbImg.src = p.full; lbCap.textContent = p.caption || ''; lb.classList.add('on'); };
    fig.appendChild(img);
    if (p.caption) { var cap = document.createElement('figcaption'); cap.textContent = p.caption; fig.appendChild(cap); }
    grid.appendChild(fig);
  });
  parent.appendChild(grid);
}
function renderDay(d) {
  var sec = document.createElement('section');
  sec.className = 'day';
  var h = document.createElement('h2'); h.textContent = d.label || '现场';
  var dd = document.createElement('div'); dd.className = 'd-date'; dd.textContent = d.date || '';
  sec.appendChild(h); if (d.date) sec.appendChild(dd);
  (d.events || []).forEach(function(ev) {
    var box = document.createElement('article'); box.className = ev.highlight ? 'ev key' : 'ev';
    if (ev.highlight) { var badge = document.createElement('div'); badge.className = 'ev-key'; badge.textContent = '重点'; box.appendChild(badge); }
    if (ev.time) { var tm = document.createElement('div'); tm.className = 'ev-time'; tm.textContent = ev.time; box.appendChild(tm); }
    var h3 = document.createElement('h3'); h3.textContent = ev.title || '';
    box.appendChild(h3);
    if (ev.source) { var src = document.createElement('div'); src.className = 'ev-src'; src.textContent = ev.source; box.appendChild(src); }
    if (ev.text) { var p = document.createElement('p'); p.textContent = ev.text; box.appendChild(p); }
    addPhotos(box, ev.photos);
    sec.appendChild(box);
  });
  return sec;
}
function showAll() {
  tabsEl.querySelectorAll('button').forEach(function(b){ b.classList.remove('on'); });
  tlEl.innerHTML = '';
  allDays.forEach(function(d){ tlEl.appendChild(renderDay(d)); });
}
function showDay(idx, btn) {
  tabsEl.querySelectorAll('button').forEach(function(b){ b.classList.remove('on'); });
  btn.classList.add('on');
  tlEl.innerHTML = '';
  tlEl.appendChild(renderDay(allDays[idx]));
}
if (allDays.length === 0) {
  tlEl.innerHTML = '<div class="empty">还没有可排列的记录。上传图片，或等录音、录像、文件抽出文字后再生成。</div>';
} else {
  var total = allDays.reduce(function(s,d){ return s + d.events.length; }, 0);
  var btnAll = document.createElement('button');
  btnAll.textContent = '全部 ' + total + ' 条';
  btnAll.onclick = showAll; tabsEl.appendChild(btnAll);
  allDays.forEach(function(d, i) {
    var b = document.createElement('button');
    b.textContent = (d.label || '现场') + ' ' + d.events.length + ' 条';
    b.onclick = function(){ showDay(i, b); };
    tabsEl.appendChild(b);
  });
  showAll();
}
lb.onclick = function(){ lb.classList.remove('on'); };
document.addEventListener('keydown', function(e){ if (e.key === 'Escape') lb.classList.remove('on'); });
</script>
</body>
</html>`;
}

/** 公文体小节（正式总结用）：heading + paragraphs */
function govSectionsHtml(sections) {
  return (sections || [])
    .map((s) => {
      const paras = (s.paragraphs || []).map((p) => `<p>${e(p)}</p>`).join('');
      const bullets = (s.bullets || []).length
        ? `<ul>${s.bullets.map((b) => `<li>${e(b)}</li>`).join('')}</ul>`
        : '';
      return `<section><h2>${e(s.heading || '')}</h2>${paras}${bullets}</section>`;
    })
    .join('');
}

/**
 * 政府汇报：正式总结 + 财务台账。花销/预算用真实库表数据渲染，AI 只写叙述部分。
 */
export function renderGovReportHtml({ activity, content, expense, mode = 'preview' }) {
  const c = safeJson(content, {}) || {};
  const rows = (expense.categories || []).map(
    (cat) => `
      <tr>
        <td>${e(cat.category)}</td>
        <td class="num">${cat.budget != null ? cat.budget.toFixed(2) : '—'}</td>
        <td class="num">${cat.actual.toFixed(2)}</td>
        <td class="num">${cat.budget != null ? (cat.budget - cat.actual).toFixed(2) : '—'}</td>
      </tr>`
  );
  const table = expense.total > 0 || expense.budgetTotal != null
    ? `<div class="ledger"><h3>财务台账</h3>
      <table>
        <thead><tr><th>类别</th><th>预算（元）</th><th>实际支出（元）</th><th>差额（元）</th></tr></thead>
        <tbody>
          ${rows.length ? rows.join('') : '<tr><td colspan="4" class="none">本活动暂无支出记录</td></tr>'}
        </tbody>
        <tfoot>
          <tr>
            <td>合计</td>
            <td class="num">${expense.budgetTotal != null ? expense.budgetTotal.toFixed(2) : '—'}</td>
            <td class="num">${expense.total.toFixed(2)}</td>
            <td class="num">${expense.budgetTotal != null ? (expense.budgetTotal - expense.total).toFixed(2) : '—'}</td>
          </tr>
        </tfoot>
      </table>
      <p class="ledger-note">共 ${expense.count} 笔支出${
        expense.range ? `（${e(expense.range)}）` : ''
      }；数据取自花销台账实际记录，与凭证一致。</p>
    </div>`
    : '';

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="robots" content="noindex" />
<title>${e(c.title || activity?.title || '活动总结')} · 汇报材料</title>
<style>
  * { box-sizing:border-box; }
  body { margin:0; background:#eef0ee; color:#1f2328;
    font-family:"FangSong","STFangsong","FangSong_GB2312","SimSun","Noto Serif CJK SC","Source Han Serif SC",serif; line-height:2; }
  .doc { max-width:780px; margin:24px auto; background:#fff; padding:56px 64px 48px;
    box-shadow:0 2px 10px rgba(0,0,0,.07); }
  @media (max-width:700px){ .doc { padding:32px 22px; margin:0; } }
  h1 { text-align:center; font-family:"SimHei","Heiti SC","Microsoft YaHei","Noto Sans CJK SC","Source Han Sans SC",sans-serif;
    font-size:24px; font-weight:600; margin:0 0 10px; }
  .subtitle { text-align:center; color:#4b5563; font-size:15px; margin:0 0 6px; }
  .meta-line { text-align:center; color:#6b7280; font-size:13px; margin:0 0 30px; }
  h2 { font-family:"SimHei","Heiti SC","Microsoft YaHei","Noto Sans CJK SC","Source Han Sans SC",sans-serif; font-size:17px;
    font-weight:600; margin:26px 0 10px; }
  p { margin:0 0 10px; font-size:15.5px; text-indent:2em; text-align:justify; }
  ul { margin:0 0 10px; padding-left:2em; font-size:15.5px; }
  li { margin:4px 0; }
  .ledger { margin-top:30px; border-top:2px solid #1f2328; padding-top:18px; }
  .ledger h3 { font-family:"SimHei","Heiti SC","Microsoft YaHei","Noto Sans CJK SC","Source Han Sans SC",sans-serif; font-size:16px; margin:0 0 12px; }
  table { width:100%; border-collapse:collapse; font-size:14px; }
  th, td { border:1px solid #9ca3af; padding:7px 10px; text-align:center; }
  th { background:#f3f4f6; font-family:"SimHei","Heiti SC","Microsoft YaHei","Noto Sans CJK SC","Source Han Sans SC",sans-serif; font-weight:600; }
  td.num { font-family:"Times New Roman","SimSun",serif; }
  td.none { color:#6b7280; }
  tfoot td { font-weight:600; background:#f9fafb; }
  .ledger-note { font-size:12.5px; color:#6b7280; text-indent:0; margin-top:8px; }
  .sign { margin-top:44px; text-align:right; color:#374151; font-size:15px; }
  .sign .org { font-family:"SimHei","Heiti SC","Microsoft YaHei","Noto Sans CJK SC","Source Han Sans SC",sans-serif; }
  .doc-tag { text-align:center; color:#9ca3af; font-size:12px; margin-top:26px; }
</style>
</head>
<body>
<div class="doc">
  <h1>${e(c.title || activity?.title || '活动总结')}</h1>
  ${c.subtitle ? `<p class="subtitle">${e(c.subtitle)}</p>` : ''}
  <div class="meta-line">${e(
    [activity?.organizer, fmtCNDate(activity?.activity_date), activity?.location].filter(Boolean).join(' · ')
  )}</div>
  ${govSectionsHtml(c.sections) || '<p>（暂无正文内容）</p>'}
  ${table}
  ${c.closing ? `<p style="margin-top:24px">${e(c.closing)}</p>` : ''}
  <div class="sign">
    <div class="org">${e(activity?.organizer || '')}</div>
    <div>${e(fmtCNDate(new Date().toISOString()))}</div>
  </div>
  ${mode === 'preview' ? '<div class="doc-tag">预览稿 · 尚未对外发布</div>' : ''}
</div>
</body>
</html>`;
}

/** 媒体宣发总结文案：总体通稿 + 朋友圈短版 + 短讯版，三块可直接复制取用 */
export function renderMediaSummaryHtml({ activity, content, mode = 'preview' }) {
  const c = safeJson(content, {}) || {};
  const block = (label, text, tip) =>
    text
      ? `<div class="blk"><div class="blk-head"><span class="lbl">${e(label)}</span>${
          tip ? `<span class="tip">${e(tip)}</span>` : ''
        }</div><p class="txt">${e(text)}</p></div>`
      : '';
  const designCss = sanitizeDesignCss(c.design_css);
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="robots" content="noindex" />
<title>${e(c.title || activity?.title || '宣传总结文案')}</title>
<style>
  * { box-sizing:border-box; }
  body { margin:0; background:#fff; color:#222; font-family:"PingFang SC","Microsoft YaHei",sans-serif; line-height:1.8; }
  .page { max-width:720px; margin:0 auto; padding:32px 22px 48px; }
  h1 { font-size:22px; margin:0 0 4px; font-weight:600; }
  .meta { color:#666; font-size:13px; margin-bottom:20px; }
  .blk { padding:8px 0 16px; margin-bottom:8px; }
  .blk-head { display:flex; align-items:baseline; gap:10px; margin-bottom:8px; }
  .lbl { font-size:13px; font-weight:600; }
  .tip { color:#666; font-size:12px; }
  .txt { margin:0; white-space:pre-wrap; font-size:15px; }
  .foot { color:#666; font-size:12px; margin-top:24px; }
  ${designCss}
</style>
</head>
<body>
<div class="page">
  <h1>${e(c.title || activity?.title || '宣传总结文案')}</h1>
  <div class="meta">${e(
    [activity?.organizer, fmtCNDate(activity?.activity_date)].filter(Boolean).join(' · ')
  )} · 按渠道取用，可直接复制</div>
  ${block('总体通稿', c.overall, '适合公众号正文、新闻通稿、官网报道')}
  ${block('朋友圈短版', c.moments, '适合朋友圈、社群转发')}
  ${block('微博 / 短讯版', c.weibo, '适合微博、短信通知、快讯')}
  ${!c.overall && !c.moments && !c.weibo ? '<div class="blk"><p class="txt">（暂无文案内容）</p></div>' : ''}
  <div class="foot">${e(activity?.organizer || '')}${mode === 'preview' ? ' · 预览稿' : ''}</div>
</div>
</body>
</html>`;
}
