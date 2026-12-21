/**
 * AI 能力接入（OpenAI 兼容协议）
 *
 * - 文本生成：AI_BASE_URL + AI_API_KEY + AI_MODEL
 * - 公开网页搜索：AI_SEARCH_URL + AI_SEARCH_FORMAT，钥匙默认同文本，可用 AI_SEARCH_KEY 分开
 * - 图像理解：默认同文本接口；可用 AI_VISION_BASE_URL / AI_VISION_KEY / AI_VISION_MODEL 分开
 * - 语音转写：ASR_PROVIDER=cloud。地址和文本接口不同时必须单独填 ASR_KEY，不会借用文本钥匙
 * - ASR_FORMAT=text 只提交 file 与 model（硅基流动 SenseVoice）；verbose 才带时间片段（Whisper）
 *
 * 换更强的模型只改变量，不用改代码。未配置 key 时不报错，调用方降级为仅保存素材。
 */
import fsp from 'node:fs/promises';
import { DESIGN_CSS_RULE, sanitizeDesignCss } from './design.js';
import { dateOnly, tagsFromText } from './util.js';
import { planBody } from './plan.js';

const trimBase = (v) => String(v || '').trim().replace(/\/+$/, '');
/** worker 里的活动行 tags 是逗号串，路由层是数组；这里统一成数组 */
export const tagsOf = (a) => (Array.isArray(a?.tags) ? a.tags : tagsFromText(a?.tags));

/**
 * 仅相同模型端点可共用凭证。视觉与语音端点单独配置时使用各自的密钥。
 */
export function resolveModelAuth({ base, key, endpoint, endpointKey } = {}) {
  const textBase = trimBase(base);
  const textKey = String(key || '').trim();
  const explicitBase = trimBase(endpoint);
  const explicitKey = String(endpointKey || '').trim();
  const resolvedBase = explicitBase || textBase;
  const sameEndpoint = !explicitBase || explicitBase === textBase;
  const resolvedKey = explicitKey || (sameEndpoint ? textKey : '');
  return { base: resolvedBase, key: resolvedKey, separate: Boolean(explicitBase) && !sameEndpoint };
}

/**
 * text：只传 file、model，结果是整段文字（SenseVoice、智谱 GLM-ASR）。
 * verbose：额外传 language 与 response_format=verbose_json，结果带时间片段（Whisper）。
 * 未写 ASR_FORMAT 时按模型名判断。
 */
export function asrRequestMode(model, format) {
  const explicit = String(format || '').trim().toLowerCase();
  if (explicit === 'text' || explicit === 'plain') return 'text';
  if (explicit === 'verbose' || explicit === 'verbose_json') return 'verbose';
  const name = String(model || '').toLowerCase();
  if (/sensevoice|telespeech|glm-asr|paraformer/.test(name)) return 'text';
  return 'verbose';
}

export function asrFormFields(model, { format, language = 'zh' } = {}) {
  const mode = asrRequestMode(model, format);
  const fields = { model: String(model || '') };
  if (mode === 'verbose') {
    fields.language = language || 'zh';
    fields.response_format = 'verbose_json';
  }
  return { mode, fields };
}

/** SenseVoice 常在正文前夹语言和情绪标记，不能写进总结。 */
export function cleanAsrText(text) {
  return String(text || '')
    .replace(/<\|[^|>]{0,40}\|>/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function aiConfig() {
  const base = trimBase(process.env.AI_BASE_URL);
  const key = String(process.env.AI_API_KEY || '').trim();
  const vision = resolveModelAuth({ base, key, endpoint: process.env.AI_VISION_BASE_URL, endpointKey: process.env.AI_VISION_KEY });
  const asr = resolveModelAuth({ base, key, endpoint: process.env.ASR_BASE_URL, endpointKey: process.env.ASR_KEY });
  const asrProvider = String(process.env.ASR_PROVIDER || 'off').toLowerCase();
  const thinking = String(process.env.AI_THINKING || '').trim().toLowerCase();
  return {
    text: Boolean(base && key),
    vision: Boolean(vision.base && vision.key && (process.env.AI_VISION_MODEL || process.env.AI_MODEL)),
    asr: asrProvider === 'cloud' && Boolean(asr.base && asr.key),
    asrProvider,
    base,
    model: String(process.env.AI_MODEL || 'glm-4-flash'),
    visionBase: vision.base,
    visionKey: vision.key,
    visionModel: String(process.env.AI_VISION_MODEL || process.env.AI_MODEL || ''),
    asrBase: asr.base,
    asrKey: asr.key,
    asrModel: String(process.env.ASR_MODEL || 'whisper-1'),
    asrFormat: String(process.env.ASR_FORMAT || '').trim(),
    thinking: thinking === 'enabled' || thinking === 'disabled' ? thinking : '',
    maxTokens: Number(process.env.AI_MAX_TOKENS || 4000),
    searchUrl: trimBase(process.env.AI_SEARCH_URL),
    searchKey: String(process.env.AI_SEARCH_KEY || '').trim(),
    searchFormat: String(process.env.AI_SEARCH_FORMAT || '').trim().toLowerCase(),
  };
}

/** 两种已接入的搜索请求体。地址本身来自 AI_SEARCH_URL，不在这里写死。 */
function searchProtocol(format) {
  if (format === 'deepseek') {
    return {
      queryLimit: 128,
      countLimit: 50,
      body: (query, count, { operators, intent }) => ({
        query: [query, operators].filter(Boolean).join(' '), count, need_content: true,
        ori_question: intent || undefined,
      }),
      rows: (data) => data?.results,
    };
  }
  if (format === 'zhipu') {
    return {
      queryLimit: 300,
      countLimit: 10,
      body: (query, count) => ({ search_engine: 'search_std', search_query: query, count }),
      rows: (data) => data?.search_result,
    };
  }
  return null;
}

export function aiCapabilities() {
  const cfg = aiConfig();
  return { text: cfg.text, vision: cfg.vision, asr: cfg.asr, model: cfg.text ? cfg.model : null, asr_model: cfg.asr ? cfg.asrModel : null };
}

async function request(url, options, timeoutMs = 180000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`AI 接口返回 ${res.status}：${text.slice(0, 300)}`);
    }
    return text ? JSON.parse(text) : {};
  } finally {
    clearTimeout(timer);
  }
}

/** 基础对话调用；json=true 时要求模型只输出 JSON 对象 */
export async function chat(messages, { model, json = false, temperature = 0.3, maxTokens, base, apiKey, webSearch = false, searchQuery = '' } = {}) {
  const cfg = aiConfig();
  const urlBase = trimBase(base) || cfg.base;
  const key = resolveModelAuth({ base: cfg.base, key: process.env.AI_API_KEY, endpoint: urlBase, endpointKey: apiKey }).key;
  if (!urlBase || !key) return { skipped: true, reason: '未配置 AI_API_KEY' };
  const body = {
    model: model || cfg.model,
    messages,
    temperature,
    max_tokens: maxTokens || cfg.maxTokens,
  };
  if (json && !webSearch) body.response_format = { type: 'json_object' };
  if (webSearch) {
    body.tools = [{
      type: 'web_search',
      web_search: {
        enable: true,
        search_result: true,
        search_intent: false,
        count: 5,
        ...(searchQuery ? { search_query: String(searchQuery).slice(0, 300) } : {}),
      },
    }];
  }
  // 新模型默认会先输出思考过程，JSON 生成物需要显式关掉。旧模型不认识该字段，所以没配置就不传。
  if (cfg.thinking) body.thinking = { type: cfg.thinking };
  const data = await request(`${urlBase}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
  });
  const content = data?.choices?.[0]?.message?.content ?? '';
  const usage = data?.usage || {};
  return {
    content,
    webSearch: Array.isArray(data?.web_search) ? data.web_search : [],
    model: body.model,
    tokens: Number(usage.total_tokens || 0) || null,
    cost: estimateCost(usage),
  };
}

function asPublicSearchResult(row, format) {
  const url = String(row?.url || row?.link || '');
  const snippet = String(row?.snippet || '');
  const pageText = format === 'deepseek' && typeof row?.content === 'string' ? row.content.trim().slice(0, 18000) : '';
  const summary = String(row?.summary || snippet || row?.content || '');
  const published = String(row?.publish_date || row?.date || row?.published_at || '');
  return {
    title: String(row?.title || ''),
    url,
    link: url,
    snippet,
    content: summary,
    pageText,
    rerank_score: row?.rerank_score,
    authority: row?.authority,
    media: String(row?.media || row?.site_name || ''),
    publish_date: published,
    published_at: published,
  };
}

function searchFailureReason(error) {
  const message = String(error?.message || '');
  if (/余额不足|无可用资源包|Insufficient Balance|AI 接口返回 402\b/i.test(message)) {
    return '联网搜索不可用：余额不足或无可用资源包';
  }
  return '联网搜索失败';
}

/**
 * 公开网页搜索。完整地址、协议和钥匙都来自配置，文本模型换服务商时不必改这里。
 * 只返回搜索结果里的链接，不采用模型自己写出的网址。
 */
export async function searchPublicWeb(query, count = 5, options = {}) {
  const cfg = aiConfig();
  const key = cfg.searchKey || String(process.env.AI_API_KEY || '').trim();
  if (!cfg.searchUrl) return { skipped: true, reason: '未配置搜索接口', results: [] };
  if (!key) return { skipped: true, reason: '未配置搜索钥匙', results: [] };
  const protocol = searchProtocol(cfg.searchFormat);
  if (!protocol) return { skipped: true, reason: '搜索协议只支持 deepseek 或 zhipu', results: [] };
  const searchQuery = String(query || '').replace(/\s+/g, ' ').trim().slice(0, protocol.queryLimit);
  if (!searchQuery) return { results: [] };
  const limit = Math.max(1, Math.min(protocol.countLimit, Number(count) || 5));
  try {
    const data = await request(cfg.searchUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify(protocol.body(searchQuery, limit, options)),
    });
    const rows = protocol.rows(data);
    const results = (Array.isArray(rows) ? rows : []).map(row => asPublicSearchResult(row, cfg.searchFormat)).filter(row => row.url);
    return { results };
  } catch (e) {
    return { skipped: true, reason: searchFailureReason(e), results: [] };
  }
}

function normalizeToolCalls(message) {
  const calls = Array.isArray(message?.tool_calls) ? message.tool_calls : [];
  return calls.map((call, index) => {
    const fn = call?.function || {};
    let args = fn.arguments;
    if (typeof args === 'string') {
      try {
        args = JSON.parse(args);
      } catch {
        args = {};
      }
    }
    if (!args || typeof args !== 'object') args = {};
    return {
      id: String(call?.id || `call_${index + 1}`),
      name: String(fn.name || call?.name || ''),
      arguments: args,
    };
  }).filter((call) => call.name);
}

/** 带工具的对话。返回模型正文和它要求调用的工具。 */
export async function chatWithTools(messages, { tools = [], toolChoice = 'auto', temperature = 0.2, maxTokens = 2500 } = {}) {
  const cfg = aiConfig();
  const urlBase = cfg.base;
  const key = String(process.env.AI_API_KEY || '').trim();
  if (!urlBase || !key) return { skipped: true, reason: '未配置 AI_API_KEY', content: '', toolCalls: [] };
  const body = {
    model: cfg.model,
    messages,
    temperature,
    max_tokens: maxTokens,
    tools,
    tool_choice: toolChoice,
  };
  if (cfg.thinking) body.thinking = { type: cfg.thinking };
  // 商机检索的工具轮也使用非思考模式。保留显式配置，不改变其他供应商或普通对话请求。
  else if (new URL(urlBase).hostname === 'api.siliconflow.cn') body.enable_thinking = false;
  if (toolChoice === 'none') body.response_format = { type: 'json_object' };
  const data = await request(`${urlBase}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
  });
  const message = data?.choices?.[0]?.message || {};
  return {
    skipped: false,
    content: message.content || '',
    toolCalls: normalizeToolCalls(message),
    tokens: Number(data?.usage?.total_tokens || 0),
    cost: estimateCost(data?.usage || {}),
  };
}

/** 可选：按 env 里的单价估算费用（元/千 token），未配置则返回 null */
function estimateCost(usage) {
  const inPrice = Number(process.env.AI_PRICE_IN || 0);
  const outPrice = Number(process.env.AI_PRICE_OUT || 0);
  if (!inPrice && !outPrice) return null;
  const p = Number(usage.prompt_tokens || 0) / 1000 * inPrice + Number(usage.completion_tokens || 0) / 1000 * outPrice;
  return Math.round(p * 10000) / 10000;
}

/** 图片描述：给一张图一句客观描述 + 是否适合对外（模糊/逆光/重复） */
export async function describeImage(filePath, mime) {
  const cfg = aiConfig();
  if (!cfg.vision) return { skipped: true, reason: '未配置视觉模型' };
  const buf = await fsp.readFile(filePath);
  if (buf.length > 8 * 1024 * 1024) return { skipped: true, reason: '图片过大，跳过理解' };
  const dataUrl = `data:${mime || 'image/jpeg'};base64,${buf.toString('base64')}`;
  const result = await chat(
    [
      {
        role: 'system',
        content:
          '你是活动素材整理助手。只描述图片中客观可见的内容，不臆测人物身份与情绪。' +
          '输出 JSON：{"caption":"一句话描述","tags":["场景标签"],"has_text":true/false,"quality":"good|ok|poor","quality_reason":"简短原因"}',
      },
      { role: 'user', content: [{ type: 'text', text: '请描述这张活动素材照片。' }, { type: 'image_url', image_url: { url: dataUrl } }] },
    ],
    { model: cfg.visionModel, json: true, temperature: 0.2, maxTokens: 600, base: cfg.visionBase, apiKey: cfg.visionKey }
  );
  if (result.skipped) return result;
  const parsed = parseJson(result.content) || {};
  return { ...result, parsed };
}

/** 语音转写：返回 { text, segments:[{start,end,text}] } */
export async function transcribeFile(filePath, { language = 'zh' } = {}) {
  const cfg = aiConfig();
  if (!cfg.asr) return { skipped: true, reason: '未配置云端语音转写' };
  const buf = Buffer.isBuffer(filePath) ? filePath : await fsp.readFile(filePath);
  const { mode, fields } = asrFormFields(cfg.asrModel, { format: cfg.asrFormat, language });
  const form = new FormData();
  form.append('file', new Blob([buf], { type: 'audio/mpeg' }), 'audio.mp3');
  for (const [name, value] of Object.entries(fields)) form.append(name, value);
  const data = await request(
    `${cfg.asrBase}/audio/transcriptions`,
    { method: 'POST', headers: { Authorization: `Bearer ${cfg.asrKey}` }, body: form },
    30 * 60 * 1000
  );
  const text = cleanAsrText(data.text || data.result?.text || '');
  const rawSegments = data.segments || data.result?.segments || [];
  let segments = Array.isArray(rawSegments)
    ? rawSegments
        .map((s) => ({
          start: Number(s.start || 0),
          end: Number(s.end || 0),
          text: cleanAsrText(s.text || ''),
        }))
        .filter((s) => s.text)
    : [];
  // 纯文本接口没有时间轴。保留整段文字，起点由切片偏移回填。
  if (!segments.length && text && mode === 'text') segments = [{ start: 0, end: 0, text }];
  return { text, segments, engine: cfg.asrModel, model: cfg.asrModel };
}

/** 从模型输出里抠出 JSON（容忍 ```json 包裹、前后废话） */
export function parseJson(content) {
  const s = String(content || '');
  if (!s) return null;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(s);
  const candidate = fenced ? fenced[1] : s;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(candidate.slice(start, end + 1));
  } catch {
    return null;
  }
}

const clip = (s, n) => {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
};

const KIND_HEAD = { image: '图片', audio: '录音', video: '录像', doc: '文件', note: '速记', link: '链接' };

/** 一份素材交给模型看的正文：用户说明优先，再接已抽出的文字 */
export function materialBody(material) {
  const note = String(material?.note || '').replace(/\s+/g, ' ').trim();
  const extracted = String(material?.transcript || material?.ai_text || '').replace(/\s+/g, ' ').trim();
  const parts = [];
  if (note) parts.push(`用户说明：${note}`);
  if (extracted && extracted !== note) parts.push(extracted);
  return parts.join('\n');
}

/**
 * 预算不够时仍保留每一份资料，先各给一段开头，再把剩余字数轮流补上。
 * 不能因为排在后面就把文件整份丢掉。
 */
export function clipAll(bodies, budget = 28000) {
  const texts = (bodies || []).map((body) => String(body || ''));
  if (!texts.length) return [];
  const total = texts.reduce((n, text) => n + text.length, 0);
  if (total <= budget) return texts;
  const alloc = texts.map(() => 0);
  let left = Math.max(0, budget);
  const stub = Math.max(40, Math.min(180, Math.floor(budget / texts.length) || 40));
  for (let i = 0; i < texts.length && left > 0; i += 1) {
    const give = Math.min(texts[i].length, stub, left);
    alloc[i] = give;
    left -= give;
  }
  let guard = 0;
  while (left > 0 && guard < texts.length * 8) {
    let progressed = false;
    for (let i = 0; i < texts.length && left > 0; i += 1) {
      const room = texts[i].length - alloc[i];
      if (room <= 0) continue;
      const give = Math.min(room, left, 500);
      alloc[i] += give;
      left -= give;
      progressed = true;
    }
    if (!progressed) break;
    guard += 1;
  }
  return texts.map((text, i) => (text.length > alloc[i] ? `${text.slice(0, alloc[i])}…` : text));
}

/** 把全部上传资料整理成给模型的上下文。每份都会出现，长文按预算分摊而不是截掉后面的。 */
export function buildMaterialContext({ activity, materials, budget = 28000 }) {
  const list = Array.isArray(materials) ? materials : [];
  const photos = [];
  const bodies = [];
  for (const m of list) {
    const caption = clip(m.note || m.ai_text, 160);
    if (m.kind === 'image') photos.push({ id: m.id, caption, status: m.status });
    const day = m.day_label ? `（${m.day_label}）` : '（未分组）';
    const head = KIND_HEAD[m.kind] || '资料';
    const body = materialBody(m) || '（已上传，尚未抽出文字）';
    bodies.push(`【${head}】${m.original_name || '未命名'}${day}\n${body}`);
  }
  return {
    brief: activity?.ai_brief || '',
    title: activity?.title,
    date: dateOnly(activity?.activity_date),
    tags: tagsOf(activity),
    location: activity?.location || '',
    organizer: activity?.organizer || '',
    materialText: clipAll(bodies, budget).join('\n\n'),
    photos,
    count: list.length,
  };
}

function highlightBlock(highlights) {
  const lines = (highlights || [])
    .filter((item) => String(item?.text || '').trim())
    .map((item) => `${item.label || '当天'}：${String(item.text).trim()}`);
  return lines.length ? lines.join('\n') : '';
}

const SUMMARY_SCHEMA = `{
  "title": "页面标题",
  "subtitle": "时间 · 地点 · 参与情况（没有的字段省略，不得编造）",
  "lead": "两三句导语",
  "sections": [{"heading": "小标题", "bullets": ["要点，每条一句话"]}],
  "quotes": [{"text": "原话", "ts": "00:12:30"}],
  "photo_ids": [3, 7],
  "closing": "一句收尾",
  "design_css": "按这场活动内容写的 CSS"
}`;

/** 生成整场总览或单日总结（结构化 JSON，最终由模板渲染成 HTML） */
export async function generateDailySummary({ activity, dayLabel, materials, highlights = [] }) {
  const cfg = aiConfig();
  const ctx = buildMaterialContext({ activity, materials });
  if (!cfg.text) return { skipped: true, reason: '未配置 AI_API_KEY' };
  const written = highlightBlock(highlights);

  const system =
    '你是人力资源公司的活动纪实编辑。下面列出的是这场活动上传的全部资料，你必须逐条看过再写，不能只根据其中几份。' +
    '用户说明和手写的当日重点优先级最高，人物照片按说明里的身份和场合来用。' +
    '没有抽出文字的图片、录音、录像也在清单里，不要假装它们没上传。' +
    '只能写资料里有的事实，没有的人名、职务、数字、引语一律不写。' +
    '语气平实、具体，避免"圆满成功""意义重大"这类空话。' +
    DESIGN_CSS_RULE +
    '只输出 JSON 对象，不要任何解释文字。';

  const scope = dayLabel
    ? `本次要写的是「${dayLabel}」的总结。正文写这一天；没归到任何一天的资料也要看，内容对得上就写进去。明确属于其他天的事不要写成这一天发生的。`
    : '本次要写的是整场总览，覆盖全部资料里这场活动实际发生的内容，不要漏掉某一天或某一份文件。';

  const user = `活动名称：${ctx.title}
活动日期：${ctx.date}${dayLabel ? `（${dayLabel}）` : ''}
类型标签：${Array.isArray(ctx.tags) ? ctx.tags.join('、') || '未标注' : ctx.tags || '未标注'}
地点：${ctx.location || '未提供'}
主办：${ctx.organizer || '未提供'}
活动说明（用户填写，优先级高）：${ctx.brief || '未提供'}
${written ? `手写当日重点（优先采纳）：\n${written}\n` : ''}
${scope}
资料共 ${ctx.count} 份，下面是全部内容（转写可能有错字，请按常识纠正明显同音错字，但不要改变事实）：

${ctx.materialText || '（还没有上传资料）'}

可用图片清单（photo_ids 从这里选，最多 8 张，优先选说明里写了人物或场合、画面清晰的）：
${ctx.photos.map((p) => `id=${p.id} ${p.caption || ''}`).join('\n') || '（无图片）'}

请输出符合下列结构的 JSON：
${SUMMARY_SCHEMA}`;

  const result = await chat(
    [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
    { json: true, temperature: 0.4 }
  );
  if (result.skipped) return result;
  const parsed = parseJson(result.content);
  if (!parsed || typeof parsed !== 'object') throw new Error('模型未返回可解析的 JSON');
  return { ...result, content: normalizeSummary(parsed, ctx) };
}

/** 规整模型输出，防止字段缺失/类型漂移把渲染搞崩 */
export function normalizeSummary(raw, ctx = {}) {
  const arr = (v) => (Array.isArray(v) ? v : []);
  const sections = arr(raw.sections)
    .map((s) => ({
      heading: String(s?.heading || '').slice(0, 60),
      bullets: arr(s?.bullets).map((b) => String(b || '').slice(0, 300)).filter(Boolean).slice(0, 8),
    }))
    .filter((s) => s.heading || s.bullets.length)
    .slice(0, 8);
  const quotes = arr(raw.quotes)
    .map((q) => ({ text: String(q?.text || '').slice(0, 200), ts: String(q?.ts || '').slice(0, 12) }))
    .filter((q) => q.text)
    .slice(0, 5);
  const photoIds = arr(raw.photo_ids)
    .map((n) => Number(n))
    .filter((n) => Number.isInteger(n) && n > 0)
    .slice(0, 8);
  return {
    title: String(raw.title || ctx.title || '活动记录').slice(0, 120),
    subtitle: String(raw.subtitle || '').slice(0, 160),
    lead: String(raw.lead || '').slice(0, 400),
    sections,
    quotes,
    photo_ids: photoIds.length ? photoIds : arr(ctx.photos).slice(0, 6).map((p) => p.id),
    closing: String(raw.closing || '').slice(0, 200),
    design_css: sanitizeDesignCss(raw.design_css),
  };
}

// ---------- 策划（M1.6） ----------

/** 政策文件正文的上下文：总量有上限，避免一份长文件吃掉整个 prompt */
export function buildPolicyContext(docs, budget = 20000) {
  const parts = [];
  let used = 0;
  for (const d of docs) {
    const body = String(d.text || '').replace(/\n{3,}/g, '\n\n').trim();
    if (!body) continue;
    const room = budget - used;
    if (room <= 400) break;
    const piece = body.length > room ? `${body.slice(0, room)}…` : body;
    used += piece.length;
    parts.push(`【文件】${d.name || '未命名'}\n${piece}`);
  }
  return parts.join('\n\n');
}

/** 从政策文件里提炼"与本场相关的硬性口径"——不是总结全文，只留能约束方案的条款 */
export async function extractPolicyPoints({ activity, docs }) {
  const cfg = aiConfig();
  if (!cfg.text) return { skipped: true, reason: '未配置 AI_API_KEY' };
  const ctx = buildPolicyContext(docs);

  const system =
    '你是人力资源服务机构的政策研究员。你的任务不是总结文件，而是挑出会直接影响一场活动怎么办的硬性要求。' +
    '只提取文件里写明的，不推测、不补充常识、不编造条款号。' +
    '拿不准是否相关的宁可不写。只输出 JSON 对象。';

  const user = `本场活动：${activity?.title || '未命名'}
时间：${dateOnly(activity?.activity_date)}${dateOnly(activity?.end_date) ? ` 至 ${dateOnly(activity?.end_date)}` : ''}
地点：${activity?.location || '未提供'}
主办：${activity?.organizer || '未提供'}
标签：${tagsOf(activity).join('、') || '未标注'}

政策文件正文：
${ctx || '（无）'}

请输出 JSON：
{"points":[{"text":"一条硬性要求，一句话说清（不超过 60 字）","source":"出自哪份文件的哪一条，没有条款号就写文件名"}]}

要求：最多 8 条；只写能落到"参会对象、人数上限、时间节点、材料清单、补贴口径、合规红线"这六类的要求；
文件里没有的一律不写。`;

  const result = await chat(
    [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
    { json: true, temperature: 0.2, maxTokens: 1500 }
  );
  if (result.skipped) return result;
  const parsed = parseJson(result.content) || {};
  return { ...result, points: parsed.points };
}

/** 整篇方案生成：政策口径 + 口述思路 + 活动基本信息 + 人员名单 */
export async function generateActivityPlan({ activity, digest, dictate, brief, staff }) {
  const cfg = aiConfig();
  if (!cfg.text) return { skipped: true, reason: '未配置 AI_API_KEY' };

  const points = (digest?.points || []).map((p, i) => `${i + 1}. ${p.text}${p.source ? `（${p.source}）` : ''}`).join('\n');

  const system =
    '你是人力资源服务公司的活动策划，写的是一篇内部执行方案，不是宣传稿，也不要拆成固定板块。' +
    '先判断这场活动该怎么策划，再把需要的内容写成连贯正文。用不上的内容直接不写，不要写「不需要」「待报价」来占位。' +
    '只用给定信息与政策口径，不编造单位名、人名、金额、政策条款。信息不足就写「待确认」。' +
    '语气平实，句子短。需要议程时用「09:00 签到」这样的时间点；确实有开支时写出分项和金额；分工仅放入 assignments 数组，正文不重复列人名。person 只能用名单中的姓名，待定时留空，job 只写工作内容。没有分工时返回空数组。' +
    '只输出 JSON 对象。';

  const user = `活动名称：${activity?.title || ''}
时间：${dateOnly(activity?.activity_date)}${dateOnly(activity?.end_date) ? ` 至 ${dateOnly(activity?.end_date)}` : ''}
地点：${activity?.location || '未提供'}
主办：${activity?.organizer || '未提供'}
标签：${tagsOf(activity).join('、') || '未标注'}
活动说明：${brief || activity?.ai_brief || '未提供'}

政策口径（来自上传文件，优先遵守）：
${points || '（无）'}

可安排人员（分工必须写到这些具体名字）：
${staff || '（未提供名单，分工用岗位名并标注待确认）'}

策划人思路（口述或手写，优先级高于你的推断，矛盾时以这里为准）：
${String(dictate || '').trim() || '（无）'}

输出结构：
{"title":"方案标题","body":"一整篇正文，用空行分段，不要用板块标题","assignments":[{"person":"","job":""}]}

正文按这场活动需要的篇幅来写，通常 400-1200 字。`;

  const result = await chat(
    [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
    { json: true, temperature: 0.45, maxTokens: 4000 }
  );
  if (result.skipped) return result;
  const parsed = parseJson(result.content);
  if (!parsed || typeof parsed !== 'object') throw Object.assign(new Error('模型未返回可解析的方案 JSON'), { noRetry: true });
  return { ...result, raw: parsed };
}

/** 按用户对整篇的修改意见重写方案，不另起一篇无关的稿。 */
export async function reviseActivityPlan({ activity, digest, staff, title, body, sections, instruction }) {
  const cfg = aiConfig();
  if (!cfg.text) return { skipped: true, reason: '未配置 AI_API_KEY' };
  const points = (digest?.points || []).map((p, i) => `${i + 1}. ${p.text}${p.source ? `（${p.source}）` : ''}`).join('\n');
  const current = String(body || '').trim() || (Array.isArray(sections) ? sections : [])
    .map((s) => String(s.content || '').trim())
    .filter(Boolean)
    .join('\n\n');

  const system =
    '你是人力资源服务公司的活动策划，正在按修改意见改一篇已经写好的内部执行方案。' +
    '先通读整篇，再只改意见涉及的地方，没提到的事实、时间和人名保持原样。' +
    '仍然输出一整篇正文，不要拆成板块，也不要加板块标题。' +
    '不编造单位名、人名、金额和政策条款。将分工单独放入 assignments 数组，正文不重复列分工。person 只能来自给定名单，待定时留空，job 只写工作内容。没有分工时返回空数组。只输出 JSON 对象。';

  const user = `活动名称：${activity?.title || ''}
时间：${dateOnly(activity?.activity_date)}${dateOnly(activity?.end_date) ? ` 至 ${dateOnly(activity?.end_date)}` : ''}
地点：${activity?.location || '未提供'}
主办：${activity?.organizer || '未提供'}

政策口径：
${points || '（无）'}

可安排人员：
${staff || '（未提供名单，分工用岗位名并标注待确认）'}

当前方案标题：${title || '（无）'}

当前全文：
${current || '（空）'}

修改意见：
${String(instruction || '').trim()}

输出结构：{"title":"方案标题","body":"修改后的整篇正文","assignments":[{"person":"","job":""}]}`;

  const result = await chat(
    [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
    { json: true, temperature: 0.35, maxTokens: 4000 }
  );
  if (result.skipped) return result;
  const parsed = parseJson(result.content);
  if (!parsed || typeof parsed !== 'object') throw Object.assign(new Error('模型未返回可解析的方案 JSON'), { noRetry: true });
  return { ...result, raw: parsed };
}

/** 对外文案：朋友圈 / 公众号摘要 / 报名页介绍，三种口径一次出 */
export async function generatePromos({ activity, plan, digest }) {
  const cfg = aiConfig();
  if (!cfg.text) return { skipped: true, reason: '未配置 AI_API_KEY' };

  const body = planBody(plan?.sections);
  const points = (digest?.points || []).map((p) => `· ${p.text}`).join('\n');

  const system =
    '你是人力资源公司的市场文案。写的字要能直接发出去：不吹、不用"圆满成功""赋能"这类词，' +
    '不承诺政策里没有的补贴，不编造嘉宾与数据。三份文案口径要一致，只是详略和语气不同。' +
    '只输出 JSON 对象。';

  const user = `活动：${activity?.title || ''}
时间：${dateOnly(activity?.activity_date)}${dateOnly(activity?.end_date) ? ` 至 ${dateOnly(activity?.end_date)}` : ''}
地点：${activity?.location || '待定'}
主办：${activity?.organizer || '中聚人力'}
${points ? `政策口径：\n${points}\n` : ''}
方案正文：
${body || '（方案还没写，只能依据活动名称与基本信息写）'}

请输出：
{"moment":"朋友圈话术，100 字内，口语，含时间地点和'想来的私信我'这类行动指引",
 "article":"公众号摘要，先一句标题（不超过 20 字），换行后 150 字内摘要",
 "article_full":{"title":"正式标题，不超过 25 字","paragraphs":["第一段，80-150 字，开头点题说明活动是什么","第二段，80-150 字，面向谁、讲什么","第三段，80-150 字，参加能收获什么","第四段，80-150 字，报名方式与截止时间"]},
 "signup":"报名页介绍，150 字内，说清谁该来、来了能拿到什么"}

article_full 的 paragraphs 给 4-6 段、合计 400-600 字，段落就是公众号里的自然段（不带编号、不带 markdown 符号），语气正式但不打官腔，每段聚焦一件事。`;

  const result = await chat(
    [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
    { json: true, temperature: 0.6, maxTokens: 2500 }
  );
  if (result.skipped) return result;
  const parsed = parseJson(result.content) || {};
  return { ...result, promos: parsed };
}

/** 扫描件/图片里的文字：整段转录，不是一句话描述 */
export async function readImageText(filePath, mime) {
  return readImageBuffer(await fsp.readFile(filePath), mime);
}

export async function readImageBuffer(buf, mime) {
  const cfg = aiConfig();
  if (!cfg.vision) return { skipped: true, reason: '未配置视觉模型，扫描件无法识别' };
  const bytes = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  if (bytes.length > 8 * 1024 * 1024) return { skipped: true, reason: '图片过大，跳过识别' };
  const dataUrl = `data:${mime || 'image/jpeg'};base64,${bytes.toString('base64')}`;
  const result = await chat(
    [
      {
        role: 'system',
        content:
          '你是文字转录工具。把图片中的文字按原有段落顺序完整转录为纯文本。' +
          '不概括、不解释、不补充看不清的内容；确实看不清的字用□代替。只输出转录结果。',
      },
      { role: 'user', content: [{ type: 'text', text: '请转录这张文件图片里的全部文字。' }, { type: 'image_url', image_url: { url: dataUrl } }] },
    ],
    { model: cfg.visionModel, temperature: 0.1, maxTokens: 3000 }
  );
  if (result.skipped) return result;
  return { ...result, text: String(result.content || '').trim() };
}

/**
 * 无 AI 时的降级骨架：用素材元数据拼一页可读的结构，
 * 保证"没配 key 也能走完流程"，而不是白屏。
 */
export function fallbackSummary({ activity, dayLabel, materials }) {
  const counts = { image: 0, audio: 0, video: 0, doc: 0, note: 0, link: 0 };
  const bullets = [];
  for (const m of materials) {
    counts[m.kind] = (counts[m.kind] || 0) + 1;
    if (m.note) bullets.push(`【说明】${String(m.note).replace(/\s+/g, ' ').slice(0, 120)}`);
    const extracted = m.transcript || m.ai_text;
    if (extracted) bullets.push(`【摘录】${String(extracted).replace(/\s+/g, ' ').slice(0, 120)}`);
  }
  const photoIds = materials.filter((m) => m.kind === 'image').slice(0, 6).map((m) => m.id);
  return {
    title: `${activity.title}${dayLabel ? ` · ${dayLabel}` : ''}`,
    subtitle: [activity.activity_date, activity.location, activity.organizer].filter(Boolean).join(' · '),
    lead: activity.ai_brief || '（未配置 AI 模型，以下为素材清单自动汇总）',
    sections: [
      {
        heading: '本场素材',
        bullets: [
          `图片 ${counts.image} 张、音频 ${counts.audio} 段、视频 ${counts.video} 段、文档 ${counts.doc} 份`,
          ...bullets.slice(0, 8),
        ],
      },
    ],
    quotes: [],
    photo_ids: photoIds,
    closing: '',
  };
}

// ---------- 生成物扩展（M1.8）：政府汇报 / 媒体宣发文案 ----------

const GOV_SCHEMA = `{
  "title": "不超过25字的总结标题",
  "subtitle": "一句话概括（时间、地点、主题；没有的不要编）",
  "sections": [{"heading": "小节标题（如：一、活动基本情况）", "paragraphs": ["每段80-150字，正式书面语，每节2-4段"]}],
  "closing": "结束语，60字内"
}`;

const TIMELINE_SCHEMA = '{"events":[{"time":"09:00","title":"不超过20字","text":"一两句，不超过80字","highlight":true,"asset_ids":[1]}],"design_css":"按这场活动内容写的 CSS"}';

/** 模型返回的时间轴重点：只收已有序号，标题和正文限长，丢弃新增条目 */
export function normalizeTimelineSummaries(raw, count) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const arr = Array.isArray(src.events) ? src.events : Array.isArray(src) ? src : [];
  const out = [];
  const seen = new Set();
  const max = Number(count) || 0;
  for (const row of arr) {
    const index = Number(row?.index);
    if (!Number.isInteger(index) || index < 0 || index >= max || seen.has(index)) continue;
    const title = String(row?.title || '').trim().slice(0, 40);
    const text = String(row?.text || row?.summary || '').trim().slice(0, 320);
    if (!title && !text) continue;
    seen.add(index);
    out.push({ index, title, text });
  }
  return out;
}

/** 通盘整理结果：只保留引用了真实资料的条目 */
export function normalizeTimelinePlan(raw, validIds) {
  const allow = new Set((validIds || []).map(Number));
  const src = raw && typeof raw === 'object' ? raw : {};
  const arr = Array.isArray(src.events) ? src.events : [];
  const out = [];
  for (const row of arr) {
    const assetIds = [...new Set((Array.isArray(row?.asset_ids) ? row.asset_ids : []).map(Number).filter((id) => allow.has(id)))];
    const title = String(row?.title || '').trim().slice(0, 40);
    const text = String(row?.text || '').trim().slice(0, 320);
    if (!assetIds.length || (!title && !text)) continue;
    let time = String(row?.time || '').trim();
    const tm = time.match(/^(\d{1,2}):(\d{2})$/);
    time = tm ? `${String(tm[1]).padStart(2, '0')}:${tm[2]}` : '';
    out.push({ time, title, text, highlight: Boolean(row?.highlight), asset_ids: assetIds });
  }
  return out.slice(0, 24);
}

/**
 * 通盘阅读全部上传资料，整理时间轴并标出重点。
 * 不能编造资料里没有的事实，每条必须引用已有资料编号。
 */
export async function generateTimelineSummary({ activity, briefs, highlights = [] }) {
  const cfg = aiConfig();
  if (!cfg.text) return { skipped: true, reason: '未配置 AI_API_KEY' };
  const list = Array.isArray(briefs) ? briefs : [];
  if (!list.length) return { skipped: true, reason: '没有可归纳的素材记录' };
  const blocks = clipAll(list.map((r) => (
    `[${r.id}] ${r.kind || '资料'} ${r.name || ''}\n${r.text || '（没有抽出文字）'}`
  )), 28000).join('\n\n');

  const system =
    '你是活动纪实编辑。下面是这场活动上传的全部资料，请通盘看完后整理成对外时间轴。' +
    '只能写资料里有的事实，没有的人名、职务、数字、引语一律不写。' +
    '用户说明和手写的当日重点优先级最高，人物照片要按说明里的身份和场合来用。' +
    '挑出真正撑起活动的环节作为重点（highlight 为 true），例如流程节点、动员、课程、演练、考核；照片和未转写的录音如果能对上某个环节，放进该条的 asset_ids，不要单独当成重点。' +
    '手写当日重点会单独出现在页面上，不要再写一条重复的「当日重点」。' +
    '同一份资料可以出现在多条里。每条都必须引用至少一个资料 id。' +
    'time 只能填写资料原文里出现的钟点，没有就用空字符串。不要把所有条目标成重点。' +
    '标题不超过20字，正文一两句、不超过80字，避免"圆满成功"这类空话。' +
    DESIGN_CSS_RULE +
    `只输出 JSON：${TIMELINE_SCHEMA}`;

  const written = (highlights || [])
    .filter((item) => String(item?.text || '').trim())
    .map((item) => `${item.label || '当天'}：${String(item.text).trim()}`)
    .join('\n');
  const user = `活动：${activity?.title || ''}
地点：${activity?.location || '未提供'}
${written ? `手写当日重点（优先采纳）：\n${written}\n` : ''}全部资料：
${blocks}`;

  const result = await chat(
    [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
    { json: true, temperature: 0.2, maxTokens: Math.min(cfg.maxTokens || 4000, 4000) }
  );
  if (result.skipped) return result;
  const parsed = parseJson(result.content) || {};
  return {
    ...result,
    events: normalizeTimelinePlan(parsed, list.map((r) => r.id)),
    design_css: sanitizeDesignCss(parsed.design_css),
  };
}

/** 政府汇报：正式总结。财务数字一律以真实台账数据为准，模型只写叙述。 */
export async function generateGovReport({ activity, days, materials, expenseText, highlights = [] }) {
  const cfg = aiConfig();
  if (!cfg.text) return { skipped: true, reason: '未配置 AI_API_KEY' };
  const ctx = buildMaterialContext({ activity, materials });
  const written = highlightBlock(highlights);

  const system =
    '你是撰写政府汇报材料的助手。下面列出的是这场活动上传的全部资料，必须逐条看过再写，不能只根据其中几份。' +
    '用户说明和手写的当日重点优先级最高。只能写资料里有的事实，不编造人名、数字、成效；' +
    '财务数字只能引用给出的台账数据，绝不允许改数或估算。' +
    '语气正式、克制、有条理，用"一、二、三"式小节，不用感叹号，不堆砌空话。只输出 JSON 对象，不要解释。';

  const user = `活动名称：${ctx.title}
活动日期：${ctx.date}
地点：${ctx.location || '未提供'}
主办：${ctx.organizer || '未提供'}
活动说明：${ctx.brief || '未提供'}
日程安排：${(days || []).map((d) => `${d.label}${d.day_date ? `（${dateOnly(d.day_date) || d.day_date}）` : ''}${d.highlight ? `，当日重点：${String(d.highlight).trim()}` : ''}`).join('；') || '未提供'}
${written ? `手写当日重点（优先采纳）：\n${written}\n` : ''}
财务台账（真实数据，写进"经费使用"小节时只能照抄）：
${expenseText || '（暂无支出记录）'}

全部上传资料共 ${ctx.count} 份（转写可能有错字，请纠正明显同音错字，但不要改变事实）：
${ctx.materialText || '（还没有上传资料）'}

请输出符合下列结构的 JSON：
${GOV_SCHEMA}`;

  const result = await chat(
    [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
    { json: true, temperature: 0.3 }
  );
  if (result.skipped) return result;
  const parsed = parseJson(result.content);
  if (!parsed || typeof parsed !== 'object') throw new Error('模型未返回可解析的 JSON');
  return { ...result, content: normalizeGovReport(parsed, activity) };
}

/** 规整政府汇报输出 */
export function normalizeGovReport(raw, activity = {}) {
  const sections = (Array.isArray(raw.sections) ? raw.sections : [])
    .map((s) => ({
      heading: String(s?.heading || '').slice(0, 60),
      paragraphs: (Array.isArray(s?.paragraphs) ? s.paragraphs : [])
        .map((p) => String(p || '').slice(0, 500))
        .filter(Boolean)
        .slice(0, 6),
    }))
    .filter((s) => s.heading || s.paragraphs.length)
    .slice(0, 6);
  return {
    title: String(raw.title || activity.title || '活动总结').slice(0, 120),
    subtitle: String(raw.subtitle || '').slice(0, 160),
    sections,
    closing: String(raw.closing || '特此报告。').slice(0, 200),
  };
}

/** 无 AI 时的政府汇报兜底：素材与台账数据直接拼正式骨架 */
export function fallbackGovReport({ activity, days, materials, expenseText, expense }) {
  const counts = { image: 0, audio: 0, video: 0, doc: 0, note: 0, link: 0 };
  for (const m of materials || []) counts[m.kind] = (counts[m.kind] || 0) + 1;
  const materialLine = `共收集现场素材 ${Object.values(counts).reduce((a, b) => a + b, 0)} 件，其中图片 ${counts.image} 张、音频 ${counts.audio} 段、视频 ${counts.video} 段、文档 ${counts.doc} 份。`;
  const dayLine = (days || []).length
    ? `活动按日程分 ${(days || []).length} 个阶段进行：${days.map((d) => d.label).join('、')}。`
    : '';
  return {
    title: `${activity.title}活动总结`,
    subtitle: [activity.activity_date, activity.location].filter(Boolean).join(' · '),
    sections: [
      {
        heading: '一、活动基本情况',
        paragraphs: [
          `${activity.title}于${dateOnly(activity.activity_date) || '　'}日举行${
            activity.location ? `，地点位于${activity.location}` : ''
          }，由${activity.organizer || '主办方'}组织实施。${dayLine}${materialLine}`,
          activity.ai_brief || '',
        ].filter(Boolean),
      },
      {
        heading: '二、经费使用情况',
        paragraphs: [
          expenseText ||
            '本次活动暂无支出记录。',
        ],
      },
    ],
    closing: '特此报告。',
  };
}

const MEDIA_SCHEMA = `{
  "title": "不超过20字的文案标题",
  "overall": "总体宣传总结文案，300-450字，正式但有传播力，适合公众号正文与新闻通稿",
  "moments": "朋友圈短版，80字内，口语化、有温度",
  "weibo": "微博/短讯版，100字内，可带话题标签",
  "design_css": "按这场活动内容写的 CSS"
}`;

/** 媒体宣发总结文案：总体通稿 + 朋友圈 + 短讯三块 */
export async function generateMediaSummary({ activity, materials, promos, highlights = [] }) {
  const cfg = aiConfig();
  if (!cfg.text) return { skipped: true, reason: '未配置 AI_API_KEY' };
  const ctx = buildMaterialContext({ activity, materials });
  const written = highlightBlock(highlights);
  const af = promos?.article_full && typeof promos.article_full === 'object' ? promos.article_full : null;
  const promoText = af?.paragraphs?.length
    ? `已定稿的对外文案正文（可引用其中事实）：\n${af.paragraphs.join('\n')}`
    : promos?.signup
      ? `报名页介绍（可引用其中事实）：\n${String(promos.signup).slice(0, 600)}`
      : '（无已定稿对外文案）';

  const system =
    '你是人力资源公司的媒体宣传文案编辑。下面列出的是这场活动上传的全部资料，必须逐条看过再写，不能只根据其中几份或已定稿文案。' +
    '用户说明和手写的当日重点优先级最高，人物照片按说明里的身份和场合来用。' +
    '只能写资料里有的事实，不编造人名、数字、引语；语气正式但有传播力，不堆砌"圆满成功"这类空话。' +
    DESIGN_CSS_RULE +
    '只输出 JSON 对象，不要解释。';

  const user = `活动名称：${ctx.title}
活动日期：${ctx.date}
地点：${ctx.location || '未提供'}
主办：${ctx.organizer || '未提供'}
活动说明：${ctx.brief || '未提供'}
${written ? `手写当日重点（优先采纳）：\n${written}\n` : ''}
${promoText}

全部上传资料共 ${ctx.count} 份（转写可能有错字，请纠正明显同音错字，但不要改变事实）：
${ctx.materialText || '（还没有上传资料）'}

请输出符合下列结构的 JSON：
${MEDIA_SCHEMA}`;

  const result = await chat(
    [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
    { json: true, temperature: 0.5 }
  );
  if (result.skipped) return result;
  const parsed = parseJson(result.content);
  if (!parsed || typeof parsed !== 'object') throw new Error('模型未返回可解析的 JSON');
  return { ...result, content: normalizeMediaSummary(parsed, activity) };
}

/** 规整媒体文案输出 */
export function normalizeMediaSummary(raw, activity = {}) {
  return {
    title: String(raw.title || activity.title || '活动宣传总结').slice(0, 120),
    overall: String(raw.overall || '').slice(0, 1200),
    moments: String(raw.moments || '').slice(0, 300),
    weibo: String(raw.weibo || '').slice(0, 300),
    design_css: sanitizeDesignCss(raw.design_css),
  };
}

/** 无 AI 时的媒体文案兜底：用已定稿对外文案直接拼 */
export function fallbackMediaSummary({ activity, promos }) {
  const af = promos?.article_full && typeof promos.article_full === 'object' ? promos.article_full : null;
  const overall = af?.paragraphs?.length
    ? af.paragraphs.join('\n\n')
    : String(promos?.signup || activity.ai_brief || '（未配置 AI 模型，且暂无已定稿对外文案，请先在「对外文案」生成。）');
  return {
    title: af?.title || `${activity.title} · 活动回顾`,
    overall,
    moments: String(promos?.moment || '').slice(0, 280),
    weibo: String(promos?.article || '').slice(0, 280),
  };
}

// ---------- 生成物 AI 调整（M1.11）：基于当前版本定向修改，替代"抽卡重生成" ----------

/** 各类型可调整的 schema 与规整函数；photo_ids 由前端/worker 保底回填，不让模型瞎编 */
const REVISE_KINDS = {
  daily_summary: { schema: SUMMARY_SCHEMA, normalize: normalizeSummary },
  overview: { schema: SUMMARY_SCHEMA, normalize: normalizeSummary },
  gov_report: { schema: GOV_SCHEMA, normalize: normalizeGovReport },
  media_summary: { schema: MEDIA_SCHEMA, normalize: normalizeMediaSummary },
};

/**
 * 基于已有产物内容按用户指令做定向调整。
 * 只传当前 JSON + 指令（几 KB），不重传素材转写，比重新生成省一个量级的 token；
 * prompt 明确约束"只改指令涉及的部分，其余原样保留"。
 */
export async function reviseArtifact({ kind, content, instruction, activity = {} }) {
  const cfg = aiConfig();
  const def = REVISE_KINDS[kind];
  if (!def) throw new Error(`该类型暂不支持 AI 调整：${kind}`);
  if (!cfg.text) return { skipped: true, reason: '未配置 AI_API_KEY' };

  const system =
    '你是活动文案编辑助手。给你一份已有的结构化内容（JSON）和一条修改指令。' +
    '只按指令调整需要改的部分，其余内容尽量原样保留：人名、职务、数字、事实一律不改，除非指令明确要求。' +
    '不新增素材里没有的事实，不编造数字与引语。' +
    '输出修改后的完整 JSON，结构与原 JSON 一致。只输出 JSON 对象，不要任何解释。';

  const user = `原始内容 JSON：
${JSON.stringify(content, null, 2)}

修改指令（用户提出）：
${instruction}

photo_ids 是素材图片的 id 列表：没有看到图片内容，除非指令明确要求增删配图，否则保持原值不动。

请输出修改后的完整 JSON，结构要求：
${def.schema}`;

  const call = (extra) =>
    chat(
      [
        { role: 'system', content: system },
        { role: 'user', content: extra || user },
      ],
      { json: true, temperature: 0.4 }
    );

  let result = await call();
  if (result.skipped) return result;
  let parsed = parseJson(result.content);
  if (!parsed) {
    // 第一次输出不可解析：带错误提示重试一次
    console.warn('[activity-ai] 调整输出不可解析，重试一次');
    result = await call(`${user}\n\n注意：上一次输出无法解析为 JSON，请严格只输出一个 JSON 对象。`);
    parsed = parseJson(result.content);
  }
  if (!parsed || typeof parsed !== 'object') throw new Error('模型未返回可解析的 JSON');

  // 模型不老实处理 photo_ids 时保底回填原值，防止配图丢失
  if (Array.isArray(content?.photo_ids) && content.photo_ids.length) {
    const keep = Array.isArray(parsed.photo_ids) ? parsed.photo_ids.filter((n) => Number.isInteger(Number(n)) && Number(n) > 0) : [];
    parsed.photo_ids = keep.length ? keep.slice(0, 8) : content.photo_ids;
  }
  const contentOut = def.normalize(parsed, activity);
  if (!contentOut.design_css && content?.design_css) contentOut.design_css = sanitizeDesignCss(content.design_css);
  return { ...result, content: contentOut };
}

/** 对外文案的四块（与 PromosDraft 对齐）；调整只动指定块，其余块前端合并时保留 */
export const PROMOS_BLOCKS = ['moment', 'article', 'article_full', 'signup'];
const PROMOS_BLOCK_LABELS = { moment: '朋友圈话术', article: '公众号摘要', article_full: '公众号正式文案', signup: '报名页介绍' };

/**
 * 对外文案单块 AI 调整：传入前端当前草稿（base）+ 指令，只改指定块。
 * 短文案块输出纯文本；article_full 输出 {title, paragraphs} JSON。
 */
export async function revisePromos({ block, base, instruction, activity = {} }) {
  const cfg = aiConfig();
  if (!cfg.text) return { skipped: true, reason: '未配置 AI_API_KEY' };
  if (!PROMOS_BLOCKS.includes(block)) throw new Error(`文案块不合法：${block}`);
  const label = PROMOS_BLOCK_LABELS[block];
  const cur = base?.[block];
  const currentText =
    block === 'article_full' ? JSON.stringify(cur ?? { title: '', paragraphs: [] }, null, 2) : String(cur ?? '');

  const system =
    '你是人力资源公司的市场文案编辑。给你一份已有的文案和一条修改指令：只按指令调整需要改的部分，其余内容尽量原样保留；' +
    '不编造人名、数字、政策条款；文案要能直接发出去：不吹、不用"圆满成功""赋能"这类词。';

  let result;
  let value;
  if (block === 'article_full') {
    result = await chat(
      [
        { role: 'system', content: `${system}输出 JSON 对象：{"title":"标题，不超过25字","paragraphs":["自然段…"]}。段落可以按指令增删，每段 80-150 字，不带编号和 markdown。` },
        { role: 'user', content: `已有的公众号正式文案 JSON：\n${currentText}\n\n修改指令：${instruction}\n\n请输出修改后的 JSON。` },
      ],
      { json: true, temperature: 0.5, maxTokens: 2500 }
    );
    if (result.skipped) return result;
    const parsed = parseJson(result.content);
    if (!parsed || !Array.isArray(parsed.paragraphs)) throw new Error('模型未返回可解析的文案 JSON');
    value = {
      title: String(parsed.title || cur?.title || '').slice(0, 60),
      paragraphs: parsed.paragraphs.map((p) => String(p || '').trim()).filter(Boolean).slice(0, 10),
    };
    if (!value.paragraphs.length) throw new Error('调整后的正文是空的');
  } else {
    result = await chat(
      [
        { role: 'system', content: `${system}只输出修改后的文案本身，不要标题、不要解释、不要 markdown、不要 JSON。` },
        { role: 'user', content: `已有的${label}：\n${currentText}\n\n修改指令：${instruction}\n\n请输出修改后的${label}。` },
      ],
      { temperature: 0.5, maxTokens: 1200 }
    );
    if (result.skipped) return result;
    value = String(result.content || '').trim();
    if (!value) throw new Error('模型没有返回内容');
  }
  return { ...result, block, value };
}
