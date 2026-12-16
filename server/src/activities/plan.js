/**
 * 活动策划（M1.6）：纯函数层
 *
 * 设计取舍：
 * - 方案是一整篇正文。生成时由 AI 判断这场活动该写什么，用不上的内容不出现。
 * - AI 只产出结构化 JSON，HTML/Word 由本文件渲染，样式稳定且天然防 XSS。
 * - 没配 AI key 时走 fallbackPlan：给出带提示语的空骨架，让人能直接手写，
 *   而不是白屏或"生成失败"。
 */
import { dateOnly, escapeHtml } from './util.js';

export const PLAN_SECTIONS = Object.freeze([
  { key: 'background', label: '背景与依据', hint: '为什么办这场活动，依据哪份文件的哪一条' },
  { key: 'goals', label: '目标与指标', hint: '到场多少家、现场签约几家、满意度目标' },
  { key: 'audience', label: '对象与规模', hint: '面向哪类单位或人群、预计多少人、怎么筛' },
  { key: 'agenda', label: '流程议程', hint: '按时间点排：签到、开场、主讲、互动、答疑' },
  { key: 'staffing', label: '分工与物料', hint: '每项工作写到具体人名，格式"张三：签到、引导"；再列需要哪些物料' },
  { key: 'budget', label: '预算', hint: '场地、物料、餐饮、讲师费，尽量给数字和合计' },
  { key: 'risk', label: '风险预案', hint: '人不够、天气、设备故障、合规口径出问题怎么办' },
]);

export const SECTION_MAX = 4000;
export const ARTICLE_MAX = 20000;
// 旧稿最多七段，每段之间两个换行。旧稿读取、导出及再次编辑均保留完整内容。
export const LEGACY_ARTICLE_MAX = PLAN_SECTIONS.length * (SECTION_MAX + 2) - 2;
export const PLAN_TITLE_MAX = 200;

/** 人员名单 → 给模型的名单文本。直接写姓名即可，不要求有系统账号 */
export function buildStaffRoster({ names = [] } = {}) {
  const seen = new Set();
  const lines = [];
  for (const n of names) {
    const name = String(n || '').trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    lines.push(`· ${name}`);
  }
  return lines.join('\n');
}

export const PROMO_KINDS = Object.freeze([
  { key: 'moment', label: '朋友圈话术', hint: '100 字内，口语，带时间地点和报名方式', max: 600 },
  { key: 'article', label: '公众号摘要', hint: '200 字内，一句标题加一段摘要', max: 600 },
  { key: 'article_full', label: '公众号文案', hint: '正式发布用：一句标题加 400-600 字正文，可直接排版发出', max: 2000 },
  { key: 'signup', label: '报名页介绍', hint: '150 字内，说清谁该来、来了能拿到什么', max: 600 },
]);

const SECTION_KEYS = PLAN_SECTIONS.map((s) => s.key);
const PROMO_KEYS = PROMO_KINDS.map((p) => p.key);

const str = (v, n) => String(v ?? '').trim().slice(0, n);

/** 空骨架：仅在需要列出全部可选板块时使用，生成结果不会自动补齐 */
export function emptySections() {
  return PLAN_SECTIONS.map((s) => ({ key: s.key, label: s.label, content: '' }));
}

/** 整段只是在说「这场用不上」，不能当成写过的正文 */
export function isDeclinedSection(content) {
  const text = String(content || '')
    .replace(/\s+/g, '')
    .replace(/[。．.！!？?]/g, '');
  return /^(不需要|无需|不适用|不涉及|本活动不涉及[^，,]{0,20}|没有预算|无预算|无开支|不涉及预算|不涉及费用|不涉及风险|暂无|无|待报价|略|不写|本活动无此项)$/.test(text);
}

/**
 * 段落归一化：只保留白名单里、并且真有正文的板块。
 * 没交给它的板块不会被补成空段，所以预算、风险预案可以不出现。
 */
const LEGACY_HEADINGS = [...PLAN_SECTIONS.map((s) => s.label), '目标', '对象'].sort((a, b) => b.length - a.length);

/** 旧稿段首写过「目标与指标：」「对象：」这类板块名，拼成整篇时拿掉，正文留下。 */
function stripLegacyHeading(text) {
  let rest = String(text || '').trim();
  const first = rest.split('\n')[0].trim().replace(/[：:]\s*$/, '');
  if (LEGACY_HEADINGS.includes(first)) rest = rest.split('\n').slice(1).join('\n').trim();
  for (const label of LEGACY_HEADINGS) {
    const marked = `${label}：`;
    const markedEn = `${label}:`;
    if (rest.startsWith(marked)) return rest.slice(marked.length).trim();
    if (rest.startsWith(markedEn)) return rest.slice(markedEn.length).trim();
  }
  return rest;
}

/** 整篇正文。已有「正文」就用它；旧数据仍按段落存时，拼成一篇，不再带板块标题。 */
export function planBody(sections) {
  const rows = Array.isArray(sections) ? sections : [];
  const article = rows.find((row) => String(row?.key || '') === 'article' && realLength(row?.content));
  if (article) return String(article.content).trim();
  return str(
    rows
      .map((row) => stripLegacyHeading(str(row?.content, SECTION_MAX)))
      .filter((text) => realLength(text) && !isDeclinedSection(text))
      .join('\n\n'),
    LEGACY_ARTICLE_MAX
  );
}

export function articleSections(text) {
  const content = String(text ?? '').trim();
  if (!realLength(content) || isDeclinedSection(content)) return [];
  return [{ key: 'article', label: '正文', content }];
}

export function normalizeSections(input) {
  const rows = Array.isArray(input) ? input : [];
  const byKey = new Map();
  for (const row of rows) {
    const key = String(row?.key || '').trim();
    if (key === 'article') {
      const content = String(row?.content ?? '').trim();
      if (realLength(content) && !isDeclinedSection(content)) byKey.set('article', content);
      continue;
    }
    if (!SECTION_KEYS.includes(key) || byKey.has(key)) continue;
    const content = str(row?.content, SECTION_MAX);
    if (!realLength(content) || isDeclinedSection(content)) continue;
    byKey.set(key, content);
  }
  if (byKey.has('article')) return articleSections(byKey.get('article'));
  return PLAN_SECTIONS.filter((s) => byKey.has(s.key)).map((s) => ({
    key: s.key,
    label: s.label,
    content: byKey.get(s.key),
  }));
}

/**
 * 只剩"（待填写：…）"占位提示的内容不算填过。
 * 不加这层判断会出现"7/7 段已填"但一个字都没写的情况——降级骨架曾经就是这样。
 */
export function realLength(content) {
  const rest = String(content || '')
    .replace(/（待填写：[^）]*）/g, '')
    .replace(/待填写/g, '')
    .trim();
  return rest.length;
}

/** 完成度：只统计这次方案里实际写入的板块，不再拿固定七段当分母 */
export function planStats(sections) {
  const list = normalizeSections(sections);
  return {
    total: list.length,
    filled: list.length,
    chars: list.reduce((n, s) => n + s.content.length, 0),
    missing: [],
  };
}

/** 政策要点：模型可能返回字符串数组或对象数组，统一成 {text, source} */
export function normalizePointList(input, { max = 12 } = {}) {
  const rows = Array.isArray(input) ? input : Array.isArray(input?.points) ? input.points : [];
  const out = [];
  const seen = new Set();
  for (const row of rows) {
    const text = str(typeof row === 'string' ? row : row?.text ?? row?.point, 300);
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push({ text, source: str(typeof row === 'string' ? '' : row?.source, 80) });
    if (out.length >= max) break;
  }
  return out;
}

/** 模型给的文案值可能是字符串、嵌套对象或数组，都抠出纯文本，杜绝 [object Object] */
function promoText(v) {  if (v == null) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number') return String(v);
  if (Array.isArray(v)) return v.map(promoText).filter(Boolean).join('\n');
  if (typeof v === 'object') {
    const found = [];
    for (const k of ['title', '标题', 'text', 'content', '正文', '文案']) {
      if (typeof v[k] === 'string' && v[k].trim()) found.push(v[k]);
    }
    if (found.length) return found.join('\n');
    return Object.values(v).map(promoText).filter(Boolean).join('\n');
  }
  return String(v);
}

export const ARTICLE_FULL_MAX_PARAS = 8;

/**
 * 公众号正式文案：结构化为 {title, paragraphs[]}，让正文有版式。
 * 模型可能给纯文本（按空行拆段，第一行像标题就提出来）或对象，都收。
 */
export function normalizeArticleFull(input) {
  const empty = { title: '', paragraphs: [] };
  if (input == null || input === '') return empty;
  if (typeof input === 'object' && !Array.isArray(input) && (input.title || input.paragraphs || input.正文 || input.标题)) {
    const paras = Array.isArray(input.paragraphs) ? input.paragraphs : Array.isArray(input.正文) ? input.正文 : [];
    return {
      title: str(input.title || input.标题, 100),
      // 只收字符串段落，模型塞进来的杂项对象直接丢掉
      paragraphs: paras.map((p) => (typeof p === 'string' ? str(p, 800) : '')).filter(Boolean).slice(0, ARTICLE_FULL_MAX_PARAS),
    };
  }
  // 纯文本/数组：按空行拆段
  const text = promoText(input);
  if (!text.trim()) return empty;
  const blocks = text.split(/\n\s*\n/).map((s) => s.trim()).filter(Boolean);
  const title = blocks.length >= 2 && blocks[0].length <= 40 ? str(blocks[0], 100) : '';
  const paragraphs = (title ? blocks.slice(1) : blocks).map((p) => str(p, 800)).filter(Boolean).slice(0, ARTICLE_FULL_MAX_PARAS);
  return { title, paragraphs };
}

/** 结构化文案 → 纯文本（预览列表/导出用），段落间空一行 */
export function articleFullText(v) {
  const a = normalizeArticleFull(v);
  return [a.title, ...a.paragraphs].filter(Boolean).join('\n\n');
}

/** 按 key 猜是哪一种文案：模型输出的 key 五花八门（中文/英文/带序号），模糊匹配 */
function matchPromoKind(key) {
  const k = String(key || '').toLowerCase();
  // 先判"正式全文"，再判摘要，避免"公众号文案"被归到摘要里
  const rules = [
    ['moment', ['moment', '朋友圈']],
    ['article_full', ['article_full', 'articlefull', '公众号文案', '正式', '全文', '完整文案']],
    ['article', ['article', '公众号', '文章', '摘要']],
    ['signup', ['signup', '报名']],
  ];
  for (const [kind, words] of rules) if (words.some((w) => k.includes(w))) return kind;
  return null;
}

/** 对外文案归一化：四种固定形态；兼容任意 key 与嵌套对象，缺的留空字符串。
 * article_full 例外：存结构化 {title, paragraphs}，保持正文版式。 */
export function normalizePromos(input) {
  const src = input && typeof input === 'object' ? input : {};
  const out = {};
  for (const p of PROMO_KINDS) out[p.key] = '';
  for (const [k, v] of Object.entries(src)) {
    const kind = PROMO_KINDS.some((p) => p.key === k) ? k : matchPromoKind(k);
    if (!kind) continue;
    if (kind === 'article_full') {
      const a = normalizeArticleFull(v);
      if (a.title || a.paragraphs.length) out[kind] = a;
      continue;
    }
    const t = promoText(v).trim();
    const cap = PROMO_KINDS.find((p) => p.key === kind)?.max || 1200;
    if (t && !out[kind]) out[kind] = str(t, cap);
  }
  return out;
}

export function emptyPromos() {
  return normalizePromos({});
}

/**
 * 模型输出的方案 → 可用结构。
 * 模型可能给 {sections:{background:"..."}} 也可能给 [{key,content}]，两种都收。
 */
export function normalizePlan(raw, activity = {}, maxLength = ARTICLE_MAX) {
  const src = raw && typeof raw === 'object' ? raw : {};
  let sections = [];
  if (Array.isArray(src.sections)) {
    sections = normalizeSections(src.sections);
  } else if (src.sections && typeof src.sections === 'object') {
    sections = normalizeSections(
      Object.entries(src.sections).map(([key, content]) => ({
        key,
        content: typeof content === 'string' ? content : Array.isArray(content) ? content.join('\n') : '',
      }))
    );
  } else {
    sections = [];
  }
  let body = typeof src.body === 'string' ? src.body.trim() : '';
  if (!body) body = planBody(sections);
  if (articleSections(body).length && Array.isArray(src.assignments)) {
    // 人名由服务端校验，名单外或空缺的岗位交给活动负责人确认。
    const roster = new Set(String(activity.staff_names || '').split(/[、,，;；/\s]+/).filter(Boolean));
    const lines = [];
    for (const assignment of src.assignments) {
      const job = String(assignment?.job || '').trim();
      const person = String(assignment?.person || '').trim();
      if (job) lines.push((roster.has(person) ? person : '待确认') + '：' + job);
    }
    if (lines.length) body += '\n\n' + lines.join('\n');
  }
  if (body.length > maxLength) throw Object.assign(new Error('生成正文超长，请缩短方案'), { noRetry: true });
  sections = articleSections(body);
  const title = str(src.title, PLAN_TITLE_MAX) || `${str(activity.title, 80) || '活动'}策划方案`;
  return { title, sections };
}

/**
 * 无 AI 时的降级骨架。
 * 把已知信息（日期、地点、主办、政策口径）先填进对应段落，其余留空——
 * 空段落在界面上会显示提示语，但提示不写进正文，避免"看起来写过了"。
 */
export function fallbackPlan(activity = {}, digest = null, staff = '') {
  const points = normalizePointList(digest);
  const start = dateOnly(activity.activity_date);
  const end = dateOnly(activity.end_date);
  const dateText = end && end !== start ? `${start} 至 ${end}` : start;

  const prefill = {
    background: points.length
      ? `依据以下政策口径：\n${points.map((p) => `· ${p.text}${p.source ? `（${p.source}）` : ''}`).join('\n')}`
      : '',
    goals: '',
    audience: '',
    agenda: '',
    staffing: staff
      ? `可安排人员（分工待确认）：\n${staff}`
      : '',
    budget: '',
    risk: '',
  };

  const meta = [
    activity.location ? `地点：${activity.location}` : '',
    activity.organizer ? `主办：${activity.organizer}` : '',
    dateText ? `时间：${dateText}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  const known = [
    meta,
    prefill.background,
    prefill.staffing,
  ].filter(Boolean).join('\n\n');
  const sections = articleSections(known);

  return {
    title: `${str(activity.title, 80) || '活动'}策划方案`,
    sections,
    fallback: true,
  };
}

/** 政策文件在方案里的展示名（去掉过长的扩展名干扰） */
export function sourceLabel(name) {
  const s = str(name, 120);
  return s.length > 60 ? `${s.slice(0, 58)}…` : s;
}

const e = escapeHtml;

/** 纯文本段落 → HTML（保留换行，不解释 markdown，避免半吊子渲染） */
function textToHtml(text) {
  return e(text).replace(/\r\n/g, '\n').split('\n').map((line) => (line.trim() ? `<p>${line}</p>` : '<p class="blank"></p>')).join('');
}

/**
 * 渲染方案 HTML。
 * mode='preview'：带屏幕样式，直接塞进 iframe；
 * mode='export'：带 Word 能识别的 @page 与字号，作为 .doc 下载。
 */
export function renderPlanHtml({ activity = {}, plan = {}, sources = [], mode = 'preview' } = {}) {
  const article = planBody(plan.sections);
  const points = normalizePointList(plan.digest);
  const title = str(plan.title, PLAN_TITLE_MAX) || `${str(activity.title, 80) || '活动'}策划方案`;
  const startDate = dateOnly(activity.activity_date);
  const endDate = dateOnly(activity.end_date);
  const meta = [
    startDate,
    endDate && endDate !== startDate ? `至 ${endDate}` : '',
    activity.location || '',
    activity.organizer || '',
  ]
    .filter(Boolean)
    .join(' · ');

  const sourceHtml = Array.isArray(sources) && sources.length
    ? `<p class="sources">依据材料：${sources.map((s) => e(sourceLabel(s.name || ''))).join('、')}</p>`
    : '';

  const pointHtml = points.length
    ? `<section class="points"><h2>政策口径</h2><ul>${points
        .map((p) => `<li>${e(p.text)}${p.source ? `<span class="src">（${e(p.source)}）</span>` : ''}</li>`)
        .join('')}</ul></section>`
    : '';

  const body = article ? textToHtml(article) : '';

  const footer = `<p class="foot">${e(str(activity.organizer, 60) || '中聚人力')} · 方案生成于 ${new Date().toLocaleDateString('zh-CN')}</p>`;

  const css =
    mode === 'export'
      ? `
    @page { size: A4; margin: 2.2cm 2cm; }
    body { font-family: "Microsoft YaHei", "PingFang SC", serif; font-size: 11pt; color: #000; line-height: 1.75; }
    h1 { font-size: 18pt; text-align: center; margin: 0 0 6pt; }
    h2 { font-size: 12pt; margin: 16pt 0 6pt; border-left: 3pt solid #0e7c66; padding-left: 6pt; }
    p { margin: 0 0 6pt; text-indent: 0; }
    p.blank { margin: 0; height: 6pt; }
    ul { margin: 0 0 6pt 18pt; padding: 0; }
    li { margin: 0 0 4pt; }
    .meta, .sources, .foot, .src { color: #444; font-size: 9.5pt; }
    .meta { text-align: center; margin: 0 0 12pt; }
    .foot { margin-top: 24pt; text-align: right; }`
      : `
    :root { color-scheme: light; }
    body { margin: 0; padding: 28px 24px 40px; font-family: "PingFang SC", "Microsoft YaHei", system-ui, sans-serif;
           font-size: 14px; line-height: 1.8; color: #1f2937; background: #fff; }
    h1 { font-size: 20px; margin: 0 0 6px; }
    h2 { font-size: 15px; margin: 22px 0 8px; padding-left: 8px; border-left: 3px solid #0e7c66; }
    p { margin: 0 0 8px; }
    p.blank { margin: 0; height: 4px; }
    ul { margin: 0 0 10px; padding-left: 20px; }
    li { margin: 0 0 5px; }
    .meta, .sources, .foot, .src { color: #6b7280; font-size: 12px; }
    .meta { margin: 0 0 16px; }
    .foot { margin-top: 28px; text-align: right; }`;

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${e(title)}</title>
<style>${css}</style>
</head>
<body>
<h1>${e(title)}</h1>
${meta ? `<p class="meta">${e(meta)}</p>` : ''}
${sourceHtml}
${pointHtml}
${body}
${footer}
</body>
</html>`;
}

/** 对外文案在后台的预览渲染（纯文本，保留换行；公众号正式文案带标题与分段） */
export function renderPromoText(promos) {
  const p = normalizePromos(promos);
  return PROMO_KINDS.map((k) => ({
    ...k,
    content: k.key === 'article_full' && p.article_full && typeof p.article_full === 'object'
      ? articleFullText(p.article_full)
      : String(p[k.key] || ''),
  }));
}

export const PLAN_SECTION_KEYS = SECTION_KEYS;
export const PROMO_KEY_LIST = PROMO_KEYS;
