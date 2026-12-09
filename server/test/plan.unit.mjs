import { test } from 'node:test';
import assert from 'node:assert/strict';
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
  planStats,
  renderPlanHtml,
} from '../src/activities/plan.js';
import { policyKind, tidyChineseText, isUsableText } from '../src/activities/policydoc.js';
import { tagsOf } from '../src/activities/ai.js';
import { buildStaffRoster, rosterNames, renderStaffing, normalizeArticleFull, articleFullText, renderPromoText } from '../src/activities/plan.js';

test('方案骨架固定七段，顺序与 key 都稳定', () => {
  const sections = emptySections();
  assert.equal(sections.length, 7);
  assert.deepEqual(
    sections.map((s) => s.key),
    ['background', 'goals', 'audience', 'agenda', 'staffing', 'budget', 'risk']
  );
  assert.ok(sections.every((s) => s.content === '' && s.label));
  assert.equal(PLAN_SECTIONS.length, 7);
});

test('段落归一化：未知 key 丢弃、重复 key 只留第一条、顺序固定、超长截断', () => {
  const out = normalizeSections([
    { key: 'risk', content: '风险' },
    { key: 'unknown', content: '不该出现' },
    { key: 'goals', content: '  目标  ' },
    { key: 'goals', content: '第二条要被丢掉' },
    { key: 'budget', content: 'x'.repeat(5000) },
    null,
    'garbage',
  ]);
  assert.deepEqual(
    out.map((s) => s.key),
    ['background', 'goals', 'audience', 'agenda', 'staffing', 'budget', 'risk']
  );
  assert.equal(out[1].content, '目标');
  assert.equal(out[0].content, '');
  assert.equal(out[5].content.length, 4000);
});

test('段落归一化：非数组输入不炸，回落到空骨架', () => {
  assert.equal(normalizeSections(null).length, 7);
  assert.equal(normalizeSections({ background: 'x' }).every((s) => s.content === ''), true);
});

test('完成度统计：只剩占位提示的不算填过', () => {
  const st = planStats([{ key: 'goals', content: '（待填写：到场多少家）' }, { key: 'risk', content: '风险预案：人手不足时从其他项目组调' }]);
  assert.equal(st.filled, 1);
  assert.equal(st.missing.length, 6);
});

test('完成度统计：哪几段还空着要能报出来', () => {
  const sections = normalizeSections([
    { key: 'background', content: '背景' },
    { key: 'goals', content: '  ' },
    { key: 'agenda', content: '议程' },
  ]);
  const st = planStats(sections);
  assert.equal(st.total, 7);
  assert.equal(st.filled, 2);
  assert.equal(st.chars, 4);
  assert.deepEqual(
    st.missing.map((m) => m.key),
    ['goals', 'audience', 'staffing', 'budget', 'risk']
  );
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

test('模型输出归一化：sections 支持对象与数组两种形态', () => {
  const a = normalizePlan({ title: '方案 A', sections: { background: '背景', agenda: ['09:00 签到', '10:00 开始'] } }, { title: '活动' });
  assert.equal(a.title, '方案 A');
  assert.equal(a.sections.find((s) => s.key === 'background').content, '背景');
  assert.equal(a.sections.find((s) => s.key === 'agenda').content, '09:00 签到\n10:00 开始');

  const b = normalizePlan({ sections: [{ key: 'risk', content: '风险' }] }, { title: '招聘会' });
  assert.equal(b.title, '招聘会策划方案');
  assert.equal(b.sections.find((s) => s.key === 'risk').content, '风险');

  const c = normalizePlan(null, {});
  assert.equal(c.sections.length, 7);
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
  const bg = plan.sections.find((s) => s.key === 'background');
  assert.ok(bg.content.includes('参会对象限用工单位 HR'));
  assert.ok(bg.content.includes('办法第 5 条'));
  const audience = plan.sections.find((s) => s.key === 'audience');
  assert.ok(audience.content.includes('产业园 3 楼'));
  assert.ok(audience.content.includes('2026-11-26 至 2026-11-27'));
  const budget = plan.sections.find((s) => s.key === 'budget');
  assert.equal(budget.content, '', '没有信息就留空，不塞占位文字');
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
  assert.ok(html.indexOf('背景与依据') < html.indexOf('流程议程'));

  const preview = renderPlanHtml({ activity: {}, plan: { sections: [] }, mode: 'preview' });
  assert.ok(!preview.includes('@page'));
  assert.ok(preview.includes('风险预案'));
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

test('rosterNames：反解白名单，兼容裸姓名行与带括号说明的行', () => {
  const roster = buildStaffRoster({ names: ['张三', '李四', '王五'] });
  assert.deepEqual(rosterNames(roster).sort(), ['张三', '李四', '王五'].sort());
  assert.deepEqual(rosterNames('· 主管理员（活动负责人，总协调）\n· 李红').sort(), ['主管理员', '李红'].sort());
  assert.deepEqual(rosterNames(''), []);
});

test('renderStaffing：名单外的人名替换/闲置的人补空岗，物料单独一行', () => {
  const text = renderStaffing({
    assignments: [
      { job: '签到与引导', person: '张三' },
      { job: '摄影摄像', person: '赵六' },
      { job: '现场秩序', person: '' },
      { job: '', person: '李四' },
    ],
    materials: ' 签到表、培训手册 ',
    roster: ['张三', '李四'],
  });
  assert.ok(text.includes('· 签到与引导：张三'));
  assert.ok(!text.includes('赵六'));
  assert.ok(text.includes('所需物料：签到表、培训手册'));
});

test('renderStaffing：活全塞给一个人时，多余的匀给闲置的人', () => {
  const text = renderStaffing({
    assignments: [
      { job: '签到', person: '主管理员' },
      { job: '主持', person: '主管理员' },
      { job: '物料', person: '主管理员' },
      { job: '秩序', person: '主管理员' },
    ],
    materials: '',
    roster: ['主管理员', '李红', '王强'],
  });
  assert.ok(text.includes('· 签到：主管理员'));
  assert.ok(text.includes('· 主持：李红') || text.includes('· 主持：王强'));
  assert.ok(text.includes('· 秩序：主管理员') || text.includes('· 秩序：李红') || text.includes('· 秩序：王强'));
  assert.equal(text.includes('待确认'), false);
  // 三个岗位没有全部落在同一个人身上
  const assigned = [...text.matchAll(/：([^\n]+)$/gm)].map((m) => m[1]);
  assert.ok(new Set(assigned).size >= 2);
});

test('renderStaffing：名单只有一个人时，多岗位都给他，不用待确认', () => {
  const text = renderStaffing({
    assignments: [
      { job: '签到', person: '' },
      { job: '主持', person: '张三' },
    ],
    materials: '',
    roster: ['张三'],
  });
  assert.ok(text.includes('· 签到：张三'));
  assert.ok(text.includes('· 主持：张三'));
  assert.equal(text.includes('待确认'), false);
});

test('renderStaffing：名单非空时每个岗位都落到人名，最闲的人兜底', () => {
  const text = renderStaffing({
    assignments: [
      { job: '签到', person: '张三' },
      { job: '外请讲师对接', person: '' },
    ],
    materials: '',
    roster: ['张三', '李红', '王强'],
  });
  assert.ok(text.includes('· 签到：张三'));
  assert.ok(/· 外请讲师对接：(李红|王强)/.test(text));
  assert.equal(text.includes('待确认'), false);
});

test('renderStaffing：名单为空时才写待确认', () => {
  const text = renderStaffing({
    assignments: [
      { job: '签到', person: '' },
      { job: '主持', person: '张三' },
    ],
    materials: '',
    roster: [],
  });
  assert.ok(text.includes('· 签到：待确认'));
  assert.ok(text.includes('· 主持：待确认'));
});

test('renderStaffing：空输入不崩', () => {
  assert.equal(renderStaffing({}), '');
  assert.equal(renderStaffing({ assignments: null, materials: '' }), '');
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
