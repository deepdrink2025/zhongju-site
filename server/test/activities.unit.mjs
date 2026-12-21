import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  detectKind,
  normalizeTags,
  validateActivityInput,
  parseExifDate,
  addDays,
  daysBetween,
  dayLabel,
  fmtDuration,
  findSensitive,
  assertPublicSafe,
  rescheduleDays,
  validateExpenseInput,
  parseBudgetItems,
  parsePlanBudget,
} from '../src/activities/util.js';
import { parseJson, normalizeSummary, fallbackSummary, buildMaterialContext, normalizeTimelineSummaries, normalizeTimelinePlan, asrFormFields, asrRequestMode, cleanAsrText, resolveModelAuth, aiConfig, aiCapabilities, chat, chatWithTools, searchPublicWeb } from '../src/activities/ai.js';
import { applyTimelinePlan, applyTimelineSummaries, buildTimelinePageData, prependDayHighlights, renderArticleHtml, renderTimelineHtml, renderGovReportHtml, renderMediaSummaryHtml } from '../src/activities/render.js';
import { sanitizeDesignCss } from '../src/activities/design.js';
import { canPlayOriginal } from '../src/activities/ims.js';
import { validParts } from '../src/uploads.js';
import { artifactImageIds, offlineHtml } from '../src/activities/artifactImages.js';
import { recoverStuckJobs } from '../src/activities/worker.js';
import { activityEditable, assertActivityUser } from '../src/activities/access.js';

test('2 GiB 视频要求 256 个完整有序分片，最后一片可按原件大小缩短', () => {
  const partSize = 8 * 1024 ** 2;
  const parts = Array.from({ length: 256 }, (_, i) => ({ number: i + 1, size: partSize, etag: 'tag' }));
  assert.equal(validParts(parts, 2 * 1024 ** 3), true);
  assert.equal(validParts(parts.slice(1), 2 * 1024 ** 3), false);
  parts[255].size = 3;
  assert.equal(validParts(parts, partSize * 255 + 3), true);
  assert.equal(validParts(parts, partSize * 255 + 1), false);
});

test('素材类型识别：MIME 优先，扩展名兜底', () => {
  assert.equal(detectKind('image/jpeg', 'a.jpg'), 'image');
  assert.equal(detectKind('video/mp4', 'a.mp4'), 'video');
  assert.equal(detectKind('audio/mpeg', 'a.mp3'), 'audio');
  assert.equal(detectKind('application/pdf', 'a.pdf'), 'doc');
  assert.equal(detectKind('', '录音 2026.m4a'), 'audio');
  assert.equal(detectKind('', 'IMG_0001.HEIC'), 'image');
  assert.equal(detectKind('application/zip', 'a.zip'), null);
});

test('标签：去空、去重、限 8 个、支持中文逗号', () => {
  assert.deepEqual(normalizeTags('培训，沙龙、培训'), ['培训', '沙龙']);
  assert.deepEqual(normalizeTags(['  ', '奖补项目']), ['奖补项目']);
  assert.equal(normalizeTags(Array.from({ length: 12 }, (_, i) => `t${i}`)).length, 8);
});

test('活动校验：名称与日期必填，结束日期不得早于开始', () => {
  const ok = validateActivityInput({ title: '岗前培训', activity_date: '2026-11-18', tags: ['培训'] });
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.values.tags, '培训');

  const missing = validateActivityInput({});
  assert.equal(missing.errors.length, 2);

  const badRange = validateActivityInput({ title: 'x', activity_date: '2026-11-18', end_date: '2026-11-17' });
  assert.ok(badRange.errors.some((e) => e.includes('结束日期')));

  // 只有名称和日期必填：地点、主办、说明都可以空
  assert.equal(ok.values.location, null);
  assert.equal(ok.values.organizer, null);
  assert.equal(ok.values.ai_brief, null);
});


test('日期工具：加天、跨度、分段名称', () => {
  assert.equal(addDays('2026-11-18', 1), '2026-11-19');
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(daysBetween('2026-11-18', '2026-11-20'), 2);
  assert.equal(dayLabel(1, '2026-11-18'), '第 1 天（11-18）');
  assert.equal(dayLabel(2, null), '第 2 天');
});

test('时长格式化', () => {
  assert.equal(fmtDuration(75), '1:15');
  assert.equal(fmtDuration(3725), '1:02:05');
  assert.equal(fmtDuration(0), '0:00');
});

test('EXIF 拍摄时间抽取', () => {
  const fake = Buffer.from('....Exif..2026:11:18 09:30:12....', 'latin1');
  assert.equal(parseExifDate(fake), '2026-11-18 09:30:12');
  assert.equal(parseExifDate(Buffer.from('no date here')), null);
});

test('模型输出解析：容忍 ```json 包裹与前后废话', () => {
  assert.deepEqual(parseJson('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(parseJson('好的，结果如下：{"a":2} 以上'), { a: 2 });
  assert.equal(parseJson('没有 JSON'), null);
});

test('总结规整：脏字段不会把渲染搞崩', () => {
  const out = normalizeSummary(
    {
      title: '第 1 天',
      sections: [{ heading: '议程', bullets: ['要点一', '', 3] }, { bullets: [] }, null],
      quotes: [{ text: '原话', ts: '00:12:30' }, {}],
      photo_ids: ['3', 0, -1, 7],
    },
    { title: '兜底标题', photos: [{ id: 1 }] }
  );
  assert.equal(out.sections.length, 1);
  assert.deepEqual(out.sections[0].bullets, ['要点一', '3']);
  assert.equal(out.quotes.length, 1);
  assert.deepEqual(out.photo_ids, [3, 7]);
});

test('素材上下文覆盖全部上传，预算不够也不丢掉后面的文件', () => {
  const materials = Array.from({ length: 5 }, (_, i) => ({
    id: i + 1,
    kind: i === 0 ? 'image' : i === 4 ? 'doc' : 'audio',
    original_name: `文件${i + 1}`,
    note: i === 0 ? '讲师王某在签到台' : '',
    ai_text: i === 4 ? '09:00 签到入场' : '',
    transcript: i === 2 ? '甲'.repeat(8000) : '',
    day_label: i === 4 ? '' : '第 1 天',
  }));
  const ctx = buildMaterialContext({ activity: { title: '培训' }, materials, budget: 900 });
  for (const material of materials) {
    assert.ok(ctx.materialText.includes(material.original_name), material.original_name);
  }
  assert.ok(ctx.materialText.includes('讲师王某在签到台'));
  assert.ok(ctx.materialText.includes('09:00 签到入场'));
  assert.ok(ctx.materialText.includes('尚未抽出文字'));
  assert.equal(ctx.count, 5);
  assert.equal(ctx.photos.length, 1);
  assert.equal(ctx.photos[0].caption, '讲师王某在签到台');
});

test('降级骨架：无 AI 时仍产出可读结构', () => {
  const s = fallbackSummary({
    activity: { title: '沙龙', activity_date: '2026-11-18', location: '园区', organizer: '中聚', ai_brief: null },
    dayLabel: '第 1 天',
    materials: [
      { id: 1, kind: 'image', original_name: 'a.jpg' },
      { id: 2, kind: 'audio', original_name: 'a.mp3', transcript: '今天讲了灵活用工' },
    ],
  });
  assert.ok(s.title.includes('第 1 天'));
  assert.deepEqual(s.photo_ids, [1]);
  assert.ok(s.sections[0].bullets.length >= 1);
});

test('页面样式按内容写入，并去掉能跳出样式表的写法；政府汇报保持公文', () => {
  const dirty = sanitizeDesignCss('h1{color:#333} url(https://evil.test/a) </style><script>alert(1)</script>');
  assert.ok(dirty.includes('h1{color:#333}'));
  assert.ok(!dirty.includes('url('));
  assert.ok(!dirty.includes('<script'));
  assert.ok(!dirty.includes('</style'));

  const article = renderArticleHtml({
    activity: { title: '风险防控培训' },
    content: { title: '培训记录', lead: '上午开场', design_css: 'h1{font-family:"Songti SC",serif;color:#1c1917}' },
    assetsById: {},
  });
  assert.ok(article.includes('Songti SC'));
  assert.ok(!article.includes('data-theme'));

  const gov = renderGovReportHtml({
    activity: { title: '风险防控培训' },
    content: { title: '汇报', design_css: 'body{background:red}' },
    expense: { categories: [], total: 0, budgetTotal: null, count: 0 },
  });
  assert.ok(gov.includes('FangSong'));
  assert.ok(!gov.includes('background:red'));
  assert.ok(!gov.includes('data-theme'));
});

test('HTML 渲染：转义 + 图片走 token 占位 + 未选图不炸', () => {
  const html = renderArticleHtml({
    activity: { title: '<script>alert(1)</script>', organizer: '中聚' },
    dayLabel: '第 1 天',
    content: {
      title: '',
      subtitle: '2026-11-18',
      lead: '导语',
      sections: [{ heading: '议程', bullets: ['<img onerror=1>'] }],
      quotes: [{ text: '原话', ts: '00:01:00' }],
      photo_ids: [9],
      closing: '',
    },
    assetsById: { 9: { id: 9, kind: 'image', original_name: 'p.jpg' } },
  });
  // 标题回落到活动名，且必须转义
  assert.ok(html.includes('&lt;script&gt;'));
  assert.ok(!html.includes('<script>alert(1)</script>'));
  assert.ok(html.includes('&lt;img onerror=1&gt;'));
  assert.ok(html.includes('/api/activity/assets/9/display?token=__TOKEN__'));
  assert.ok(html.includes('00:01:00'));
  assert.ok(html.includes('noindex'));

  // 没有任何素材时也不能抛错
  const empty = renderArticleHtml({ activity: { title: '空' }, content: {}, assetsById: {} });
  assert.ok(empty.includes('还没有可展示的内容'));
});

test('发布前脱敏检查：命中手机号与身份证号', () => {
  const hits = findSensitive('联系人 13800138000，身份证 370102199001011234');
  assert.ok(hits.some((h) => h.label === '手机号'));
  assert.ok(hits.some((h) => h.label === '身份证号'));
  assert.deepEqual(findSensitive('没有敏感信息'), []);
  assert.throws(() => assertPublicSafe('联系 13800138000', false), /确认无误后可再次发布/);
  assert.doesNotThrow(() => assertPublicSafe('联系 13800138000', true));
  assert.equal(validateActivityInput({ title: '岗前培训', activity_date: '2026-11-18' }).values.public_intro, null);
});

test('进程重启：未超次数的 running 回到排队，超次数标失败', async () => {
  const sqls = [];
  const pool = {
    async query(sql) {
      sqls.push(sql);
      if (String(sql).includes('FROM activity_jobs WHERE status')) {
        return [[{ id: 1, asset_id: 9, attempts: 1 }, { id: 2, asset_id: null, attempts: 3 }]];
      }
      if (String(sql).trim().startsWith('SELECT')) return [[]];
      return [{ affectedRows: 1 }];
    },
  };
  const r = await recoverStuckJobs(pool);
  assert.equal(r.requeued, 1);
  assert.equal(r.failed, 1);
  assert.ok(sqls.some((s) => s.includes("status = 'queued'")));
  assert.ok(sqls.some((s) => s.includes("status = 'failed'")));
});

// ---------- rescheduleDays：活动日期变化后的日程分段联动 ----------

/** 假 conn：记录所有 query，SELECT 返回固定分段行 */
function fakeConn(daysRows) {
  const queries = [];
  return {
    queries,
    async query(sql, params) {
      queries.push({ sql, params });
      if (/^SELECT/i.test(sql)) return [daysRows.map((d) => ({ ...d }))];
      return [{ affectedRows: 1, insertId: 999 }];
    },
  };
}

const AUTO = /^第 \d+ 天/;

test('日程联动：改开始日期整体平移，自动名跟随、手动名不动', async () => {
  const conn = fakeConn([
    { id: 1, day_index: 1, label: '第 1 天（11-23）', day_date: '2026-11-23' },
    { id: 2, day_index: 2, label: '第 2 天（11-24）', day_date: '2026-11-24' },
    { id: 3, day_index: 3, label: '开幕日', day_date: '2026-11-23' },
  ]);
  const r = await rescheduleDays(conn, { activityId: 7, oldDate: '2026-11-23', newDate: '2026-11-26', newEnd: null });
  assert.equal(r.added, 0);
  const updates = conn.queries.filter((q) => q.sql.startsWith('UPDATE'));
  assert.equal(updates.length, 3);
  // 全部 +3 天
  assert.deepEqual(updates[0].params, ['2026-11-26', '第 1 天（11-26）', 1]);
  assert.deepEqual(updates[1].params, ['2026-11-27', '第 2 天（11-27）', 2]);
  // 手动改过名字的只挪日期，名字保持
  assert.deepEqual(updates[2].params, ['2026-11-26', '开幕日', 3]);
});

test('日程联动：没填结束日期时不清理任何排期（全部平移）', async () => {
  const conn = fakeConn([
    { id: 1, day_index: 1, label: '第 1 天（11-23）', day_date: '2026-11-23' },
    { id: 2, day_index: 2, label: '第 2 天（11-24）', day_date: '2026-11-24' },
  ]);
  await rescheduleDays(conn, { activityId: 7, oldDate: '2026-11-23', newDate: '2026-11-26', newEnd: null });
  const updates = conn.queries.filter((q) => q.sql.startsWith('UPDATE'));
  // 没填结束日期 → 即使跨度按 1 天算，已有排期也只平移不清空
  assert.equal(updates.length, 2);
  assert.equal(updates[1].params[0], '2026-11-27');
});

test('日程联动：跨度扩张末尾补段，收缩超范围转未排期', async () => {
  // 扩张：2 段 → end 拉到 11-26，补第 3 段
  const grow = fakeConn([
    { id: 1, day_index: 1, label: '第 1 天（11-23）', day_date: '2026-11-23' },
    { id: 2, day_index: 2, label: '第 2 天（11-24）', day_date: '2026-11-24' },
  ]);
  const g = await rescheduleDays(grow, { activityId: 7, oldDate: '2026-11-23', newDate: '2026-11-23', newEnd: '2026-11-26' });
  // end 11-26 → 跨度 4 天，现有 2 段，补第 3、4 段
  assert.equal(g.added, 2);
  const insert = grow.queries.find((q) => q.sql.startsWith('INSERT'));
  assert.deepEqual(insert.params, [7, 3, '第 3 天（11-25）', '2026-11-25']);

  // 收缩：4 段 → end 收到 11-24，第 3、4 段转未排期（不删除）
  const shrink = fakeConn([
    { id: 1, day_index: 1, label: '第 1 天（11-23）', day_date: '2026-11-23' },
    { id: 2, day_index: 2, label: '第 2 天（11-24）', day_date: '2026-11-24' },
    { id: 3, day_index: 3, label: '第 3 天（11-25）', day_date: '2026-11-25' },
    { id: 4, day_index: 4, label: '第 4 天（11-26）', day_date: '2026-11-26' },
  ]);
  const s = await rescheduleDays(shrink, { activityId: 7, oldDate: '2026-11-23', newDate: '2026-11-23', newEnd: '2026-11-24' });
  assert.equal(s.added, 0);
  // 无变化的第 1、2 段不发 UPDATE，只有第 3、4 段转未排期
  const updates = shrink.queries.filter((q) => q.sql.startsWith('UPDATE'));
  assert.equal(updates.length, 2);
  assert.equal(updates[0].params[0], null);
  assert.equal(updates[0].params[1], '第 3 天');
  assert.equal(updates[1].params[0], null);
  assert.ok(AUTO.test(updates[1].params[1]));
});

test('日程联动：日期没变就不改任何分段', async () => {
  const conn = fakeConn([{ id: 1, day_index: 1, label: '第 1 天（11-23）', day_date: '2026-11-23' }]);
  const r = await rescheduleDays(conn, { activityId: 7, oldDate: '2026-11-23', newDate: '2026-11-23', newEnd: '2026-11-23' });
  assert.equal(r.added, 0);
  assert.equal(conn.queries.filter((q) => q.sql.startsWith('UPDATE')).length, 0);
});

test('日程联动：缺日期参数时直接跳过', async () => {
  const conn = fakeConn([]);
  const r = await rescheduleDays(conn, { activityId: 7, oldDate: '', newDate: '2026-11-23' });
  assert.deepEqual(r, { shifted: 0, added: 0 });
  assert.equal(conn.queries.length, 0);
});

// ---------- 花销台账：入参校验与预算解析 ----------

test('花销校验：类别白名单、金额两位小数、日期格式', () => {
  const ok = validateExpenseInput({ category: '场地', amount: '1280.5', item: '会议室半天', paid_at: '2026-11-23', payer: '王勇' });
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.values.amount, 1280.5);
  assert.equal(ok.values.payer, '王勇');

  assert.ok(validateExpenseInput({ category: '红包', amount: 1 }).errors.join('').includes('类别'));
  assert.ok(validateExpenseInput({ category: '场地', amount: -1 }).errors.length > 0);
  assert.ok(validateExpenseInput({ category: '场地', amount: 1.999 }).errors.join('').includes('两位小数'));
  assert.ok(validateExpenseInput({ category: '场地', amount: 1, paid_at: '11月23日' }).errors.join('').includes('YYYY-MM-DD'));
  // 金额三位小数合法时才轮到精度检查：1.999 直接判错
  assert.ok(validateExpenseInput({ category: '场地', amount: 'abc' }).errors.length > 0);
});

test('花销校验：归属分段只收正整数', () => {
  assert.equal(validateExpenseInput({ category: '其他', amount: 10, day_id: 3 }).values.day_id, 3);
  assert.equal(validateExpenseInput({ category: '其他', amount: 10 }).values.day_id, null);
  assert.ok(validateExpenseInput({ category: '其他', amount: 10, day_id: -2 }).errors.length > 0);
});

test('预算解析：脏 JSON 与非法类别金额全部丢弃', () => {
  assert.deepEqual(parseBudgetItems('{"场地": 5000, "餐饮": "800.75"}'), { 场地: 5000, 餐饮: 800.75 });
  assert.deepEqual(parseBudgetItems('不是 JSON'), {});
  assert.deepEqual(parseBudgetItems('{"红包": 100, "场地": -5, "交通": "abc"}'), {});
  assert.deepEqual(parseBudgetItems(null), {});
  assert.deepEqual(parseBudgetItems('[1,2]'), {});
});

test('空预算段不产出数字', () => {
  assert.deepEqual(parsePlanBudget(''), { total: null, items: {} });
  assert.deepEqual(parsePlanBudget('待报价，金额另议'), { total: null, items: {} });
});

test('策划预算正文解析成分项和合计', () => {
  const r = parsePlanBudget(`场地费：2,000 元
物料：横幅 300、手册 500
餐饮：1.5万元
讲师费：3000
合计：20800元`);
  assert.equal(r.items.场地, 2000);
  assert.equal(r.items.物料, 800);
  assert.equal(r.items.餐饮, 15000);
  assert.equal(r.items.劳务, 3000);
  assert.equal(r.total, 20800);
});

test('没有分项时，单独的预算金额当作总额', () => {
  assert.deepEqual(parsePlanBudget('预算控制在 5000 元以内'), { total: 5000, items: {} });
  assert.deepEqual(parsePlanBudget('场地：待报价\n预计 30 人'), { total: null, items: {} });
});

test('含字样只取主金额，避免把括号里的数再加一遍', () => {
  const r = parsePlanBudget('场地：2000元（含设备 500）\n交通费：200元');
  assert.equal(r.items.场地, 2000);
  assert.equal(r.items.交通, 200);
  assert.equal(r.total, 2200);
});

// ---------- 三类新生成物渲染器：时间轴宣传页 / 政府汇报 / 媒体文案 ----------

test('时间轴宣传页：数据内嵌 JS + token 占位 + script 注入防护', () => {
  const html = renderTimelineHtml({
    activity: {
      title: '灵活用工沙龙',
      // mysql2 的 DATE 列返回 Date 对象，渲染必须归一成中文日期
      activity_date: new Date('2026-03-15T00:00:00.000Z'),
      location: '德州',
      organizer: '中聚人力',
    },
    days: [{ id: 1, label: '第 1 天', day_date: new Date('2026-03-15T00:00:00.000Z') }],
    assets: [
      { id: 9, kind: 'image', day_id: 1, note: '开班合影' },
      { id: 10, kind: 'video', day_id: 1, note: '现场视频' },
    ],
    headline: '</script><script>alert(1)</script>',
    intro: '报名页介绍文字',
  });
  // 数据以 var DATA 内嵌，浏览器端 JS 渲染
  assert.ok(html.includes('var DATA ='));
  // 图片走 __TOKEN__ 占位；视频不进照片墙
  assert.ok(html.includes('/api/activity/assets/9/thumb?token=__TOKEN__'));
  assert.ok(html.includes('/api/activity/assets/9/display?token=__TOKEN__'));
  assert.ok(!html.includes('/api/activity/assets/10'));
  // mysql2 Date 对象 → 归一成中文日期，不能出现 String(Date) 长串
  assert.ok(html.includes('3月15日'));
  assert.ok(!html.includes('GMT'));
  // headline 含 </script>，DATA 行必须已完成 \u003c 转义，不能裸出现
  const dataLine = html.split('\n').find((l) => l.includes('var DATA ='));
  assert.ok(dataLine && !dataLine.includes('</script>'));
  // 未见任何素材时也不抛错
  const empty = renderTimelineHtml({ activity: { title: '空' }, days: [], assets: [] });
  assert.ok(empty.includes('var DATA'));
  assert.ok(empty.includes('还没有可排列的记录'));
});

test('时间轴按素材时间整理：转写取头尾重点，相近照片挂到文字上，没转写的录音不进页', () => {
  const long = '这是一段完全不会被整段放上页面的转写正文。'.repeat(40);
  const page = buildTimelinePageData({
    activity: { title: '培训', activity_date: '2026-03-15', location: '德州' },
    days: [{ id: 1, label: '第 1 天', day_date: '2026-03-15' }],
    assets: [
      {
        id: 1,
        kind: 'audio',
        day_id: 1,
        captured_at: '2026-03-15T09:00:00',
        original_name: '上午.m4a',
        transcript: long,
        segments: [
          { start: 5, text: '大家好，现在开始签到。' },
          { start: 600, text: '接下来讲灵活用工政策。' },
          { start: 3000, text: '提问结束，合影留念。' },
        ],
      },
      { id: 2, kind: 'image', day_id: 1, captured_at: '2026-03-15T09:12:00', note: '签到台' },
      { id: 3, kind: 'image', day_id: 1, captured_at: '2026-03-15T15:00:00', note: '下午合影' },
      { id: 4, kind: 'audio', day_id: 1, captured_at: '2026-03-15T16:00:00', original_name: '未转写.m4a' },
    ],
  });
  const events = page.days[0].events;
  assert.equal(events.length, 2);
  assert.equal(events[0].source, '录音转写');
  assert.equal(events[0].time, '09:00');
  assert.ok(events[0].text.includes('00:05 大家好，现在开始签到。'));
  assert.ok(events[0].text.includes('提问结束，合影留念。'));
  assert.ok(!events[0].text.includes('完全不会被整段放上页面'));
  assert.equal(events[0].photos.length, 1);
  assert.equal(events[0].photos[0].id, 2);
  assert.equal(events[1].photos[0].id, 3);
  assert.equal(events[1].title, '下午合影');
  const html = renderTimelineHtml({ page });
  assert.ok(!html.includes('source_text'));
  assert.ok(!html.includes('完全不会被整段放上页面'));

  applyTimelineSummaries(page, [
    { index: 0, title: '上午签到并开讲', text: '现场完成签到后，开始讲解灵活用工政策，结束时合影。' },
    { index: 9, title: '不该出现', text: '越界条目' },
  ]);
  assert.equal(page.days[0].events[0].title, '上午签到并开讲');
  assert.equal(page.days[0].events[0].time, '09:00');
  assert.equal(page.days[0].events[0].photos[0].id, 2);
  assert.equal(page.days[0].events[1].title, '下午合影');
  assert.equal(page.summarized, true);
});

test('流程文件按其中的时间点拆成多条，而不是整份收成一条', () => {
  const page = buildTimelinePageData({
    activity: { title: '培训', activity_date: '2026-12-08' },
    days: [{ id: 1, label: '第 1 天', day_date: '2026-12-08' }],
    assets: [{
      id: 5,
      kind: 'doc',
      original_name: '活动详情.docx',
      ai_text: `T 日 09:00–09:30 | 签到入场与开场动员，重申合规底线。
T 日 09:30–11:00 | 核心课程与案例拆解。
T 日 14:00–15:30 | 随堂考核与互动答疑。`,
    }],
  });
  const events = page.days[0].events;
  assert.equal(events.length, 3);
  assert.deepEqual(events.map((ev) => ev.time), ['09:00', '09:30', '14:00']);
  assert.equal(events[0].source, '文件摘录');
  assert.ok(`${events[0].title}${events[0].text}`.includes('签到入场'));
  assert.ok(`${events[2].title}${events[2].text}`.includes('随堂考核'));
});

test('手写当日重点会标成重点并排在当天最前', () => {
  const page = buildTimelinePageData({
    activity: { title: '培训' },
    days: [{ id: 1, label: '第 1 天', day_date: '2026-12-08', highlight: '上午强调合规底线' }],
    assets: [],
  });
  prependDayHighlights(page, [{ id: 1, highlight: '上午强调合规底线' }]);
  assert.equal(page.days[0].events[0].title, '当日重点');
  assert.equal(page.days[0].events[0].highlight, true);
  assert.ok(page.days[0].events[0].text.includes('合规底线'));
});

test('通盘整理：重点挂上被引用的照片，没点到的资料仍留在页末，编造的钟点会被去掉', () => {
  const page = buildTimelinePageData({
    activity: { title: '培训' },
    days: [{ id: 1, label: '第 1 天', day_date: '2026-12-08' }],
    assets: [],
  });
  const assets = [
    { id: 5, kind: 'doc', original_name: '活动详情.docx', ai_text: '09:00 签到。14:00 考核。' },
    { id: 2, kind: 'image', original_name: '签到.png', ai_text: '签到台' },
    { id: 9, kind: 'image', original_name: '空镜.png', ai_text: '走廊' },
    { id: 1, kind: 'audio', original_name: '现场.m4a' },
  ];
  const ok = applyTimelinePlan(page, [
    { time: '09:00', title: '签到动员', text: '全员扫码签到并作开场动员。', highlight: true, asset_ids: [5, 2, 99] },
    { time: '08:15', title: '编造时段', text: '资料里没有这个时间。', highlight: true, asset_ids: [5] },
  ], assets);
  assert.equal(ok, true);
  const events = page.days[0].events;
  assert.equal(events[0].highlight, true);
  assert.equal(events[0].time, '09:00');
  assert.equal(events[0].photos.length, 1);
  assert.equal(events[0].photos[0].id, 2);
  assert.equal(events[1].time, '');
  assert.equal(events.find((ev) => ev.title === '其他现场照片').photos[0].id, 9);
  assert.ok(events.some((ev) => ev.text.includes('尚未转出文字')));
  const html = renderTimelineHtml({ page });
  assert.ok(html.includes('重点'));
  assert.ok(html.includes('/api/activity/assets/2/thumb?token=__TOKEN__'));
});

test('时间轴归纳结果：越界序号和空正文丢掉', () => {
  const rows = normalizeTimelineSummaries({
    events: [
      { index: 0, title: '签到', text: '大家完成签到。' },
      { index: 0, title: '重复', text: '后写的不要' },
      { index: 3, title: '越界', text: '没有这条' },
      { index: 1, title: '', text: '' },
    ],
  }, 2);
  assert.deepEqual(rows, [{ index: 0, title: '签到', text: '大家完成签到。' }]);
  const plan = normalizeTimelinePlan({
    events: [
      { time: '9:00', title: '签到', text: '完成签到。', highlight: true, asset_ids: [5, 8] },
      { title: '没引用资料', text: '这条不要', asset_ids: [99] },
    ],
  }, [5]);
  assert.equal(plan.length, 1);
  assert.deepEqual(plan[0].asset_ids, [5]);
  assert.equal(plan[0].time, '09:00');
});

test('政府汇报：财务台账用真实数字渲染 + 正文转义', () => {
  const html = renderGovReportHtml({
    activity: { title: '汇报活动', activity_date: '2026-03-15', organizer: '中聚人力', location: '德州' },
    content: {
      title: '关于活动的正式总结',
      subtitle: '呈报材料',
      sections: [{ heading: '一、基本情况', paragraphs: ['活动顺利举办。'] }],
      closing: '特此报告。',
    },
    expense: {
      categories: [
        { category: '场地', budget: 5000, actual: 4200 },
        { category: '餐饮', budget: null, actual: 11350.5 },
      ],
      total: 15550.5,
      budgetTotal: 5000,
      count: 4,
      range: '03-15 ~ 03-17',
    },
  });
  assert.ok(html.includes('财务台账'));
  assert.ok(html.includes('4200.00'));
  assert.ok(html.includes('11350.50'));
  assert.ok(html.includes('15550.50'));
  assert.ok(html.includes('5000.00'));
  assert.ok(html.includes('特此报告。'));
  assert.ok(html.includes('共 4 笔支出'));
  // 正文段落必须转义
  const xss = renderGovReportHtml({
    activity: { title: 'x' },
    content: { sections: [{ heading: '<img onerror=1>', paragraphs: ['ok'] }] },
    expense: { categories: [], total: 0, budgetTotal: null, count: 0, range: '' },
  });
  assert.ok(xss.includes('&lt;img onerror=1&gt;'));
  assert.ok(!xss.includes('<img onerror=1>'));
  // 没有任何花销与预算 → 不渲染台账
  assert.ok(!xss.includes('财务台账'));
  // sections 全空 → 兜底文案
  const bare = renderGovReportHtml({
    activity: { title: 'x' },
    content: {},
    expense: { categories: [], total: 0, budgetTotal: null, count: 0, range: '' },
  });
  assert.ok(bare.includes('（暂无正文内容）'));
});

test('媒体文案：三块结构齐全 + 文本转义 + 空内容兜底', () => {
  const html = renderMediaSummaryHtml({
    activity: { title: '宣传活动', activity_date: '2026-03-15', organizer: '中聚人力' },
    content: {
      title: '宣传总结',
      overall: '总体通稿正文 <b>加粗</b>',
      moments: '朋友圈短文案',
      weibo: '微博短讯',
    },
  });
  assert.ok(html.includes('总体通稿'));
  assert.ok(html.includes('朋友圈短版'));
  assert.ok(html.includes('微博 / 短讯版'));
  // 文案原文必须转义，不能注入 HTML
  assert.ok(html.includes('&lt;b&gt;加粗&lt;/b&gt;'));
  assert.ok(!html.includes('<b>加粗</b>'));
  // 三块全空 → 兜底提示
  const empty = renderMediaSummaryHtml({ activity: { title: 'x' }, content: {} });
  assert.ok(empty.includes('（暂无文案内容）'));
});

test('语音请求：SenseVoice 只带 file 和 model，Whisper 才要时间轴', () => {
  assert.equal(asrRequestMode('FunAudioLLM/SenseVoiceSmall'), 'text');
  assert.equal(asrRequestMode('glm-asr-2512'), 'text');
  assert.equal(asrRequestMode('whisper-1'), 'verbose');
  assert.equal(asrRequestMode('FunAudioLLM/SenseVoiceSmall', 'verbose'), 'verbose');
  const sense = asrFormFields('FunAudioLLM/SenseVoiceSmall', { format: 'text' });
  assert.deepEqual(sense.fields, { model: 'FunAudioLLM/SenseVoiceSmall' });
  assert.equal('language' in sense.fields, false);
  assert.equal('response_format' in sense.fields, false);
  const whisper = asrFormFields('whisper-1', { format: 'verbose', language: 'zh' });
  assert.equal(whisper.fields.language, 'zh');
  assert.equal(whisper.fields.response_format, 'verbose_json');
  assert.equal(cleanAsrText('<|zh|><|NEUTRAL|>今天的签到已经开始'), '今天的签到已经开始');
});

test('活动管理员只能改自己创建的活动，合同管理员进不了模块', () => {
  const own = { owner_user_id: 7 };
  const other = { owner_user_id: 8 };
  assert.equal(activityEditable({ id: 1, role: 'admin' }, other), true);
  assert.equal(activityEditable({ id: 7, role: 'activity_admin' }, own), true);
  assert.equal(activityEditable({ id: 7, role: 'activity_admin' }, other), false);
  assert.equal(activityEditable({ id: 7, role: 'contract_admin,activity_admin' }, own), true);
  assert.equal(activityEditable({ id: 7, role: 'contract_admin,activity_admin' }, other), false);
  assert.equal(activityEditable({ id: 3, role: 'contract_admin' }, own), false);
  assert.doesNotThrow(() => assertActivityUser({ role: 'activity_admin' }));
  assert.throws(() => assertActivityUser({ role: 'contract_admin' }), /没有活动管理权限/);
});

test('语音钥匙：转写地址不同时不借用文本钥匙', () => {
  const split = resolveModelAuth({
    base: 'https://open.bigmodel.cn/api/paas/v4',
    key: 'text-key',
    endpoint: 'https://api.siliconflow.cn/v1',
    endpointKey: '',
  });
  assert.equal(split.key, '');
  assert.equal(split.base, 'https://api.siliconflow.cn/v1');
  const own = resolveModelAuth({
    base: 'https://open.bigmodel.cn/api/paas/v4',
    key: 'text-key',
    endpoint: 'https://api.siliconflow.cn/v1',
    endpointKey: 'asr-key',
  });
  assert.equal(own.key, 'asr-key');
  const same = resolveModelAuth({
    base: 'https://open.bigmodel.cn/api/paas/v4',
    key: 'text-key',
    endpoint: '',
    endpointKey: '',
  });
  assert.equal(same.key, 'text-key');
  assert.equal(same.base, 'https://open.bigmodel.cn/api/paas/v4');
});

function withSearchEnv(t, values) {
  const keys = ['AI_BASE_URL', 'AI_API_KEY', 'AI_SEARCH_URL', 'AI_SEARCH_KEY', 'AI_SEARCH_FORMAT', 'AI_THINKING'];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const originalFetch = globalThis.fetch;
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    globalThis.fetch = originalFetch;
  });
  for (const key of keys) delete process.env[key];
  Object.assign(process.env, values);
}

test('检索工具与汇总默认关闭硅基流动的思考模式，不覆盖显式设置和普通对话', async t => {
  withSearchEnv(t, { AI_BASE_URL: 'https://api.siliconflow.cn/v1', AI_API_KEY: 'test' });
  let body;
  globalThis.fetch = async (_, options) => {
    body = JSON.parse(options.body);
    return Response.json({ choices: [{ message: { content: '{}' } }], usage: { total_tokens: 123 } });
  };
  assert.equal((await chatWithTools([])).tokens, 123);
  assert.equal(body.enable_thinking, false);
  assert.equal(body.response_format, undefined);
  await chatWithTools([], { toolChoice: 'none' });
  assert.equal(body.enable_thinking, false);
  assert.equal(body.response_format.type, 'json_object');
  await chat([]);
  assert.equal(body.enable_thinking, undefined);
  process.env.AI_THINKING = 'enabled';
  await chatWithTools([]);
  assert.equal(body.thinking.type, 'enabled');
  assert.equal(body.enable_thinking, undefined);
  delete process.env.AI_THINKING;
  process.env.AI_BASE_URL = 'https://example.org/v1';
  await chatWithTools([]);
  assert.equal(body.enable_thinking, undefined);
});

test('搜索地址按配置发送，不跟随文本模型的域名', async (t) => {
  withSearchEnv(t, {
    AI_BASE_URL: 'https://api.siliconflow.cn/v1',
    AI_API_KEY: 'unit-chat',
    AI_SEARCH_URL: 'https://search.example/v1/tools/search/',
    AI_SEARCH_KEY: 'unit-search',
    AI_SEARCH_FORMAT: 'deepseek',
  });
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options });
    return Response.json({
      results: [{
        title: '甲公司招标',
        authority: 4, rerank_score: 2.5,
        url: 'https://example.com/a',
        snippet: '短摘要',
        summary: '甲公司发布劳务派遣招标',
        site_name: '采购网',
        date: '2026-12-01T00:00:00+00:00',
        content: '甲公司招标公告原文',
      }],
    });
  };
  const found = await searchPublicWeb(`德州劳务派遣${'扩'.repeat(200)}`, 8);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://search.example/v1/tools/search');
  assert.equal(calls[0].options.headers.Authorization, 'Bearer unit-search');
  const body = JSON.parse(calls[0].options.body);
  assert.equal(body.query.length, 128);
  assert.equal(body.count, 8);
  assert.equal(body.need_content, true);
  assert.equal(found.results[0].pageText, '甲公司招标公告原文');
  assert.equal(found.results[0].url, 'https://example.com/a');
  assert.equal(found.results[0].link, 'https://example.com/a');
  assert.equal(found.results[0].content, '甲公司发布劳务派遣招标');
  assert.equal(found.results[0].media, '采购网');
  assert.equal(found.results[0].publish_date, '2026-12-01T00:00:00+00:00');
  assert.equal(found.results[0].authority, 4);
  assert.equal(found.results[0].rerank_score, 2.5);
  await searchPublicWeb('山东 工厂直招', 40, { operators: 'after:2026-12-15 -site:ccgp.gov.cn', intent: '企业直招' });
  assert.deepEqual(JSON.parse(calls[1].options.body), {
    query: '山东 工厂直招 after:2026-12-15 -site:ccgp.gov.cn', count: 40, need_content: true, ori_question: '企业直招',
  });
});

test('智谱搜索协议使用配置地址和 search_result', async (t) => {
  withSearchEnv(t, {
    AI_BASE_URL: 'https://api.siliconflow.cn/v1',
    AI_API_KEY: 'unit-chat',
    AI_SEARCH_URL: 'https://open.bigmodel.cn/api/paas/v4/web_search',
    AI_SEARCH_FORMAT: 'zhipu',
  });
  let sent;
  globalThis.fetch = async (url, options) => {
    sent = { url, options };
    return Response.json({
      search_result: [{ title: '乙公司', link: 'https://example.com/b', content: '招聘外包', media: '公示' }],
    });
  };
  const found = await searchPublicWeb('劳务派遣', 20);
  assert.equal(sent.url, 'https://open.bigmodel.cn/api/paas/v4/web_search');
  assert.equal(sent.options.headers.Authorization, 'Bearer unit-chat');
  assert.deepEqual(JSON.parse(sent.options.body), {
    search_engine: 'search_std', search_query: '劳务派遣', count: 10,
  });
  assert.equal(found.results[0].url, 'https://example.com/b');
  assert.equal(found.results[0].content, '招聘外包');
});

test('未配置搜索地址或协议时不请求文本模型', async (t) => {
  withSearchEnv(t, {
    AI_BASE_URL: 'https://api.deepseek.com/v1',
    AI_API_KEY: 'unit-chat',
  });
  globalThis.fetch = async () => { throw new Error('不应发出搜索请求'); };
  const missing = await searchPublicWeb('德州 劳务派遣', 5);
  assert.equal(missing.skipped, true);
  assert.equal(missing.reason, '未配置搜索接口');
  process.env.AI_SEARCH_URL = 'https://search.example/custom';
  const format = await searchPublicWeb('德州 劳务派遣', 5);
  assert.equal(format.reason, '搜索协议只支持 deepseek 或 zhipu');
});

test('搜索余额不足时按不可用返回', async (t) => {
  withSearchEnv(t, {
    AI_SEARCH_URL: 'https://search.example/v1/tools/search',
    AI_SEARCH_KEY: 'unit-search',
    AI_SEARCH_FORMAT: 'DeepSeek',
  });
  globalThis.fetch = async () => new Response(JSON.stringify({
    error: { message: 'Insufficient Balance', type: 'insufficient_quota' },
  }), { status: 402, headers: { 'Content-Type': 'application/json' } });
  const found = await searchPublicWeb('德州 劳务派遣', 5);
  assert.equal(found.skipped, true);
  assert.match(found.reason, /余额不足/);
  assert.deepEqual(found.results, []);
});

test('可播放的 MP4 与 MP3 直接使用原件，其他编码交给 IMS', () => {
  const info = {format:'mov,mp4', video:['h264'], audio:['aac'], pixFmt:'yuv420p', width:1280, height:720};
  assert.ok(canPlayOriginal('file.mp4', info, 'video'));
  assert.ok(canPlayOriginal('file.mp4', {...info, audio:[]}, 'video'));
  assert.equal(canPlayOriginal('file.mp4', {...info, video:['hevc']}, 'video'), false);
  assert.ok(canPlayOriginal('file.mp3', {format:'mp3', audio:['mp3'], video:[]}, 'audio'));
});

test('独立视觉端点只使用自己的凭证，详情仅公开能力', async (t) => {
  const config = { AI_BASE_URL: 'https://text.invalid', AI_API_KEY: 'unit-text', AI_MODEL: 'unit',
    AI_VISION_BASE_URL: 'https://vision.invalid', AI_VISION_KEY: '' };
  for (const [key, value] of Object.entries(config)) {
    const old = process.env[key];
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
    process.env[key] = value;
  }
  assert.equal(aiConfig().vision, false);
  assert.equal((await chat([], { base: config.AI_VISION_BASE_URL })).skipped, true);
  process.env.AI_VISION_KEY = 'unit-vision';
  assert.equal(aiConfig().visionKey, 'unit-vision');
  assert.deepEqual(Object.keys(aiCapabilities()).sort(), ['asr', 'asr_model', 'model', 'text', 'vision']);
});

test('时间轴授权仅读取存档事件的照片 ID', () => {
  const ids = artifactImageIds({ kind: 'timeline_page', html: 'padding: 20px',
    content_json: JSON.stringify({ day_count: 5, events: [{ title: '18 人参加', photo_ids: [7, 9] }, { photo_ids: [7] }] }),
  });
  assert.deepEqual([...ids], [7, 9]);
});

test('离线时间轴同时替换缩略图和大图，缺失图片不留下私有链接', async () => {
  const activity = { title: '活动记录' };
  const html = renderTimelineHtml({ activity, days: [], assets: [{ id: 7, kind: 'image', original_name: '现场.jpg' }] });
  const art = { kind: 'timeline_page', html, content_json: { events: [{ photo_ids: [7] }] } };
  const requests = [];
  let downloaded = '';
  for await (const chunk of offlineHtml(art, async (id, variant) => {
    requests.push([id, variant]);
    return null;
  })) downloaded += chunk;
  assert.deepEqual(requests, [[7, 'thumb'], [7, 'display']]);
  assert.ok(downloaded.includes('"thumb":"data:,","full":"data:,"'));
  assert.ok(!downloaded.includes('__TOKEN__'));
});
