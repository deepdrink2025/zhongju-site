import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  PLAN_SECTIONS,
  PROMO_KINDS,
  emptyPromos,
  emptySections,
  fallbackPlan,
  normalizePlan,
  normalizePointList,
  normalizePromos,
  normalizeSections,
  planBody,
  planStats,
  renderPlanHtml,
} from '../src/activities/plan.js';
import { PDF_TEXT_MIN, extractDocText, policyKind, renderPdfPageImages, tidyChineseText, isUsableText } from '../src/activities/policydoc.js';
import { tagsOf } from '../src/activities/ai.js';
import { buildStaffRoster, normalizeArticleFull, articleFullText, renderPromoText } from '../src/activities/plan.js';

test('可选板块清单仍是七个，空骨架只在需要时列出', () => {
  const sections = emptySections();
  assert.equal(sections.length, 7);
  assert.deepEqual(
    sections.map((s) => s.key),
    ['background', 'goals', 'audience', 'agenda', 'staffing', 'budget', 'risk']
  );
  assert.ok(sections.every((s) => s.content === '' && s.label));
  assert.equal(PLAN_SECTIONS.length, 7);
});

test('段落归一化：只保留写过的板块，空段和用不上的不补', () => {
  const out = normalizeSections([
    { key: 'risk', content: '人手不足时从其他项目组调' },
    { key: 'unknown', content: '不该出现' },
    { key: 'goals', content: '  目标  ' },
    { key: 'goals', content: '第二条要被丢掉' },
    { key: 'budget', content: '待报价' },
    { key: 'agenda', content: 'x'.repeat(5000) },
    null,
    'garbage',
  ]);
  assert.deepEqual(
    out.map((s) => s.key),
    ['goals', 'agenda', 'risk']
  );
  assert.equal(out[0].content, '目标');
  assert.equal(out[1].content.length, 4000);
});

test('段落归一化：非数组输入不炸，也不铺出七个空段', () => {
  assert.equal(normalizeSections(null).length, 0);
  assert.equal(normalizeSections({ background: 'x' }).length, 0);
});

test('完成度统计：只算实际写入的板块', () => {
  const st = planStats([{ key: 'goals', content: '（待填写：到场多少家）' }, { key: 'risk', content: '风险预案：人手不足时从其他项目组调' }]);
  assert.equal(st.filled, 1);
  assert.equal(st.total, 1);
  assert.deepEqual(st.missing, []);
});

test('完成度统计：空段不计入', () => {
  const sections = normalizeSections([
    { key: 'background', content: '背景' },
    { key: 'goals', content: '  ' },
    { key: 'agenda', content: '议程' },
  ]);
  const st = planStats(sections);
  assert.equal(st.total, 2);
  assert.equal(st.filled, 2);
  assert.equal(st.chars, 4);
});

test('政策要点：字符串/对象/去重/限 12 条', () => {
  assert.deepEqual(normalizePointList(['要求 A', { text: '要求 B', source: '办法第 3 条' }]), [
    { text: '要求 A', source: '' },
    { text: '要求 B', source: '办法第 3 条' },
  ]);
  assert.deepEqual(normalizePointList({ points: [{ point: '要求 C' }] }), [{ text: '要求 C', source: '' }]);
  assert.equal(normalizePointList(['同一条', '同一条']).length, 1);
  assert.equal(normalizePointList(Array.from({ length: 20 }, (_, i) => `第${i}条`)).length, 12);
  assert.deepEqual(normalizePointList(null), []);
});

test('对外文案：四种形态固定，缺的补空串', () => {
  const p = normalizePromos({ moment: '朋友圈', article: '  ', extra: '不该出现' });
  assert.deepEqual(Object.keys(p).sort(), PROMO_KINDS.map((k) => k.key).sort());
  assert.equal(p.moment, '朋友圈');
  assert.equal(p.article, '');
  assert.equal(p.signup, '');
  assert.equal(p.article_full, '');
  assert.deepEqual(normalizePromos(null), emptyPromos());
  assert.equal(Object.keys(emptyPromos()).length, 4);
});

test('旧分段拼成整篇时去掉段首的板块标题', () => {
  const body = planBody([
    { key: 'goals', content: '目标与指标：\n1. 到场率：80%' },
    { key: 'audience', content: '对象：面向用工单位 HR' },
    { key: 'budget', content: '场地费用：预计5000元' },
  ]);
  assert.equal(body.includes('目标与指标'), false);
  assert.equal(body.includes('对象：'), false);
  assert.ok(body.includes('1. 到场率：80%'));
  assert.ok(body.includes('面向用工单位 HR'));
  assert.ok(body.includes('场地费用：预计5000元'));
});

test('模型输出归一化：无论按段还是整篇，都收成一篇正文', () => {
  const a = normalizePlan({ title: '方案 A', sections: { background: '背景', agenda: ['09:00 签到', '10:00 开始'] } }, { title: '活动' });
  assert.equal(a.title, '方案 A');
  assert.equal(a.sections.length, 1);
  assert.equal(a.sections[0].key, 'article');
  assert.ok(a.sections[0].content.includes('背景'));
  assert.ok(a.sections[0].content.includes('09:00 签到'));

  const b = normalizePlan({ body: '这是一整篇方案。' }, { title: '招聘会' });
  assert.equal(b.title, '招聘会策划方案');
  assert.equal(b.sections[0].content, '这是一整篇方案。');

  const c = normalizePlan(null, {});
  assert.equal(c.sections.length, 0);
  assert.ok(c.title.includes('策划方案'));
});

test('无 AI 降级骨架：已知信息先填进去，空段落带提示', () => {
  const plan = fallbackPlan(
    {
      title: '灵活用工合规沙龙',
      activity_date: '2026-11-26',
      end_date: '2026-11-27',
      location: '产业园 3 楼',
      organizer: '中聚人力',
    },
    { points: [{ text: '参会对象限用工单位 HR', source: '办法第 5 条' }] }
  );
  assert.equal(plan.fallback, true);
  assert.ok(plan.title.includes('灵活用工合规沙龙'));
  assert.equal(plan.sections.length, 1);
  assert.equal(plan.sections[0].key, 'article');
  assert.ok(plan.sections[0].content.includes('参会对象限用工单位 HR'));
  assert.ok(plan.sections[0].content.includes('办法第 5 条'));
  assert.ok(plan.sections[0].content.includes('产业园 3 楼'));
  assert.ok(plan.sections[0].content.includes('2026-11-26 至 2026-11-27'));
});

test('方案 HTML：文本转义、段落顺序、导出模式带 Word 页边距', () => {
  const html = renderPlanHtml({
    activity: { title: '沙龙', activity_date: '2026-11-26', location: '3 楼', organizer: '中聚人力' },
    plan: {
      title: '<script>alert(1)</script>方案',
      sections: [{ key: 'goals', content: '目标 <b>30</b> 家\n第二行' }],
      digest: { points: [{ text: '口径 <i>1</i>', source: '文件 A' }] },
    },
    sources: [{ name: '政策文件.pdf' }],
    mode: 'export',
  });
  assert.ok(!html.includes('<script>alert(1)</script>'));
  assert.ok(html.includes('&lt;script&gt;'));
  assert.ok(html.includes('目标 &lt;b&gt;30&lt;/b&gt;'));
  assert.ok(html.includes('第二行'));
  assert.ok(html.includes('政策口径'));
  assert.ok(html.includes('@page'));
  assert.ok(!html.includes('目标与指标'));
  assert.ok(!html.includes('风险预案'));

  const ordered = renderPlanHtml({
    activity: {},
    plan: {
      sections: [
        { key: 'agenda', content: '09:00 签到' },
        { key: 'background', content: '为什么办' },
      ],
    },
    mode: 'preview',
  });
  assert.ok(ordered.includes('09:00 签到'));
  assert.ok(ordered.includes('为什么办'));
  assert.ok(!ordered.includes('背景与依据'));
  assert.ok(!ordered.includes('风险预案'));
});

test('政策文件类型识别', () => {
  assert.equal(policyKind('通知.pdf', ''), 'pdf');
  assert.equal(policyKind('a.PDF', ''), 'pdf');
  assert.equal(policyKind('办法.docx', ''), 'docx');
  assert.equal(policyKind('老文件.doc', ''), 'doc_legacy');
  assert.equal(policyKind('要点.txt', ''), 'text');
  assert.equal(policyKind('', 'application/pdf'), 'pdf');
  assert.equal(policyKind('scan.jpg', ''), 'image');
  assert.equal(policyKind('', 'image/png'), 'image');
  assert.equal(policyKind('a.xlsx', ''), 'unknown');
});

test('PDF 正文整理：汉字间的空格去掉，英文单词间保留', () => {
  assert.equal(tidyChineseText('劳 务 派 遣'), '劳务派遣');
  assert.equal(tidyChineseText('中 聚 人力 Hello World'), '中聚人力 Hello World');
  assert.equal(tidyChineseText('第一条 ： 适用范围'), '第一条：适用范围');
  assert.equal(tidyChineseText('文件\n\n\n\n正文'), '文件\n\n正文');
});

test('没有文字层的 PDF 可以渲成图片，交给视觉模型', async () => {
  const { default: PDFDocument } = await import('pdfkit');
  const chunks = [];
  const pdf = new PDFDocument({ size: 'A4' });
  pdf.on('data', (chunk) => chunks.push(chunk));
  const finished = new Promise((resolve) => pdf.on('end', resolve));
  pdf.rect(72, 72, 240, 120).fill('#333333');
  pdf.end();
  await finished;
  const dir = await mkdtemp(path.join(tmpdir(), 'zj-scan-'));
  const file = path.join(dir, 'scan.pdf');
  try {
    await writeFile(file, Buffer.concat(chunks));
    const extracted = await extractDocText({ filePath: file, name: 'scan.pdf', mime: 'application/pdf' });
    assert.ok(extracted.chars < PDF_TEXT_MIN);
    const rendered = await renderPdfPageImages(file, { maxPages: 1, scale: 1 });
    assert.equal(rendered.total, 1);
    assert.equal(rendered.pages.length, 1);
    assert.equal(rendered.pages[0][0], 0xff);
    assert.equal(rendered.pages[0][1], 0xd8);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('正文可用性判断：太短的（封面、空白页）不算依据', () => {
  assert.equal(isUsableText('短'), false);
  assert.equal(isUsableText('　 \n '), false);
  assert.equal(isUsableText('这是一段足够长的政策正文。'.repeat(10)), true);
});

test('tags 归一化：worker 原始行是逗号串，路由层是数组，都要能 join', () => {
  assert.deepEqual(tagsOf({ tags: '培训,沙龙' }), ['培训', '沙龙']);
  assert.deepEqual(tagsOf({ tags: ['培训'] }), ['培训']);
  assert.deepEqual(tagsOf({ tags: null }), []);
  assert.deepEqual(tagsOf({}), []);
  assert.equal(tagsOf({ tags: '培训,沙龙' }).join('、'), '培训、沙龙');
});

test('人员名单：直接收姓名列表，去重去空，不再依赖用户表', () => {
  const text = buildStaffRoster({ names: ['张三', '李四', '', '张三', '赵六'] });
  assert.equal(text, '· 张三\n· 李四\n· 赵六');
  assert.equal(buildStaffRoster({ names: [] }), '');
  assert.equal(buildStaffRoster({}), '');
});

test('normalizePromos：嵌套对象不再变成 [object Object]', () => {
  const out = normalizePromos({ moment: { title: '招募啦', text: '周六有培训' } });
  assert.equal(out.moment.includes('[object'), false);
  assert.ok(out.moment.includes('招募啦'));
  assert.ok(out.moment.includes('周六有培训'));
});

test('normalizePromos：兼容中文 key（朋友圈/公众号/报名页）', () => {
  const out = normalizePromos({ 朋友圈: '周六活动', 公众号: '详情戳', 报名页: '欢迎报名' });
  assert.equal(out.moment, '周六活动');
  assert.equal(out.article, '详情戳');
  assert.equal(out.signup, '欢迎报名');
});

test('normalizePromos：未知 key 与超长截断（各形态上限不同）', () => {
  const out = normalizePromos({ moment: '好'.repeat(1300), article_full: '文'.repeat(2500) });
  assert.equal(out.moment.length, 600);
  // article_full 已结构化：超长文本拆成段落，单段截到 800
  assert.equal(typeof out.article_full, 'object');
  assert.ok(out.article_full.paragraphs.every((p) => p.length <= 800));
  assert.equal(out.article, '');
});

test('normalizePromos："公众号文案"归到 article_full，不被摘要抢走', () => {
  const out = normalizePromos({ 公众号文案: '正式发布的完整推文', 公众号摘要: '一段摘要' });
  assert.equal(typeof out.article_full, 'object');
  assert.equal(out.article_full.title, '');
  assert.deepEqual(out.article_full.paragraphs, ['正式发布的完整推文']);
  assert.equal(out.article, '一段摘要');
  assert.ok(Object.keys(out).includes('article_full'));
});

test('normalizeArticleFull：对象形态原样收，纯文本按空行拆段、首行短则提为标题', () => {
  const obj = normalizeArticleFull({ title: '招募', paragraphs: ['第一段', '第二段', { junk: true }] });
  assert.equal(obj.title, '招募');
  assert.deepEqual(obj.paragraphs, ['第一段', '第二段']);

  const fromText = normalizeArticleFull('风险防控培训开班\n\n本周五在零工市场举办。\n\n欢迎灵活就业人员报名参加。');
  assert.equal(fromText.title, '风险防控培训开班');
  assert.deepEqual(fromText.paragraphs, ['本周五在零工市场举办。', '欢迎灵活就业人员报名参加。']);

  // 只有一段且很短：不硬凑标题
  const single = normalizeArticleFull('就一句话');
  assert.equal(single.title, '');
  assert.deepEqual(single.paragraphs, ['就一句话']);

  assert.deepEqual(normalizeArticleFull(null), { title: '', paragraphs: [] });
  assert.equal(articleFullText({ title: '标题', paragraphs: ['段一', '段二'] }), '标题\n\n段一\n\n段二');
});

test('normalizePromos 全链路：article_full 存结构化，导出预览还原为纯文本', () => {
  const out = normalizePromos({
    article_full: { title: '标题A', paragraphs: ['段落1', '段落2'] },
  });
  assert.equal(typeof out.article_full, 'object');
  assert.deepEqual(out.article_full.paragraphs, ['段落1', '段落2']);
  const rendered = renderPromoText(out).find((r) => r.key === 'article_full');
  assert.ok(rendered.content.includes('标题A'));
  assert.ok(rendered.content.includes('段落1'));
});

test('整篇分工只采纳名单内的姓名，空正文不能靠分工填充，超长输出明确失败', () => {
  const assignments = [{ person: '张三', job: '签到' }, { person: '王五', job: '引导' }];
  const activity = { staff_names: '张三、李四' };
  const plan = normalizePlan({ body: '交流会安排', assignments }, activity);
  assert.equal(planBody(plan.sections), '交流会安排\n\n张三：签到\n待确认：引导');
  assert.equal(normalizePlan({ title: '仅有标题', assignments }, activity).sections.length, 0);
  assert.throws(() => normalizePlan({ body: '长'.repeat(20001) }), /超长/);
});
