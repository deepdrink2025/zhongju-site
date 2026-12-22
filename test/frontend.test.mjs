import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import React from 'react';
import { renderToString } from 'react-dom/server';
import { MemoryRouter, Routes, Route } from 'react-router-dom';

const root = fileURLToPath(new URL('../', import.meta.url));
let vite, store, adminApi, codec, CardPage;

class Storage {
  data = new Map();
  getItem(key) {
    return this.data.get(key) ?? null;
  }
  setItem(key, value) {
    this.data.set(key, String(value));
  }
  removeItem(key) {
    this.data.delete(key);
  }
  clear() {
    this.data.clear();
  }
}
const response = (status, data) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
const nativeFetch = globalThis.fetch;

before(async () => {
  vite = await createServer({
    root,
    configFile: false,
    plugins: [react()],
    server: { middlewareMode: true, hmr: false, watch: null },
    define: { 'import.meta.env.VITE_CARD_API_BASE': '""' },
  });
  store = await vite.ssrLoadModule('/src/utils/cardStore.ts');
  adminApi = await vite.ssrLoadModule('/src/admin/api.ts');
  codec = await vite.ssrLoadModule('/src/utils/cardCodec.ts');
  CardPage = (await vite.ssrLoadModule('/src/pages/CardPage.tsx')).default;
});
after(async () => {
  globalThis.fetch = nativeFetch;
  await vite.close();
});
beforeEach(() => {
  globalThis.localStorage = new Storage();
  globalThis.window = {
    location: { origin: 'https://example.com', hash: '', search: '' },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    dispatchEvent() {},
    addEventListener() {},
    removeEventListener() {},
    scrollTo() {},
  };
  adminApi.setToken('test-token');
});

test('名片分页列表不受 20 张上限限制', async () => {
  const cards = Array.from({ length: 25 }, (_, i) => ({
    id: String(i),
    shortCode: 'abcd' + i.toString(16).padStart(4, '0'),
    name: '测试',
    title: '',
    department: '',
    phone: '13800000000',
    wechat: '',
    bio: '',
    status: 'active',
    createdAt: i,
    updatedAt: i,
    permissions: { edit: true, delete: true },
  }));
  globalThis.fetch = async (path) => {
    assert.match(path, /\/api\/cards\/mine\?/);
    return response(200, { ok: true, items: cards, total: 25 });
  };
  assert.equal((await store.listMyCardsAsync()).length, 25);
});

test('登录态失效：401 清空统一 token 并广播事件', async () => {
  let dispatched = 0;
  window.dispatchEvent = () => dispatched++;
  globalThis.fetch = async () => response(401, { ok: false, error: 'expired' });
  const result = await store.listAllCardsAsync();
  assert.equal(result.ok, false);
  assert.equal(adminApi.getToken(), null);
  assert.equal(dispatched, 1);
});

test('删除名片：服务端失败保留数据，404 视为已删除', async () => {
  for (const status of [403, 500]) {
    globalThis.fetch = async () => response(status, { ok: false, error: 'failed' });
    assert.equal(await store.removeCardAsync('abcd2345'), false);
  }
  globalThis.fetch = async () => response(404, { ok: false, error: 'not found' });
  assert.equal(await store.removeCardAsync('abcd2345'), true);
  globalThis.fetch = async () => response(200, { ok: true });
  assert.equal(await store.removeCardAsync('abcd2345'), true);
});

test('改派归属按账号 id 提交', async () => {
  let body = null;
  globalThis.fetch = async (_path, init) => {
    body = JSON.parse(init.body);
    return response(200, { ok: true });
  };
  assert.equal(await store.assignCardOwnerAsync('abcd2345', 7), true);
  assert.deepEqual(body, { user_id: 7 });
});

test('响应体卡住时仍由请求超时兜底', async () => {
  let fire;
  window.setTimeout = (fn) => {
    fire = fn;
    return 1;
  };
  window.clearTimeout = () => {};
  globalThis.fetch = async (_path, init) => ({
    status: 200,
    ok: true,
    json: () =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new Error('aborted')));
        queueMicrotask(fire);
      }),
  });
  const result = await store.listAllCardsAsync();
  assert.equal(result.ok, false);
});

test('二维码安全阈值按 UTF-8 字节计算', () => {
  assert.equal(codec.isQrSafe('https://example.com/card/abcd2345'), true);
  assert.equal(codec.isQrSafe('https://example.com/card/' + '名'.repeat(500)), false);
});

function render(path) {
  const original = console.error;
  console.error = (...args) => {
    if (!String(args[0]).includes('useLayoutEffect does nothing on the server')) original(...args);
  };
  try {
    return renderToString(
      React.createElement(
        MemoryRouter,
        { initialEntries: [path] },
        React.createElement(
          Routes,
          null,
          React.createElement(Route, { path: '/card/:id?', element: React.createElement(CardPage) })
        )
      )
    );
  } finally {
    console.error = original;
  }
}

test('旧的 hash 名片链接不再渲染身份信息', () => {
  const forged = {
    name: '伪造身份',
    phone: '13800000000',
    avatar: 'data:image/jpeg;base64,' + 'A'.repeat(6000),
  };
  const hash = '#d=' + Buffer.from(JSON.stringify(forged)).toString('base64url');
  window.location.hash = hash;
  const html = render('/card' + hash);
  assert.ok(html.includes('未找到该名片'));
  assert.ok(!html.includes(forged.name));
  assert.ok(!html.includes('<canvas'));
});

test('裸 /card 不进入永久骨架屏', () => {
  const html = render('/card');
  assert.ok(html.includes('未找到该名片'));
  assert.ok(!html.includes('animate-pulse'));
  assert.doesNotMatch(html, /<(?:nav|footer)\b/);
});

test('后台各页面模块可加载（统一后台路由齐全）', async () => {
  for (const path of [
    '/src/admin/pages/Login.tsx',
    '/src/admin/pages/Dashboard.tsx',
    '/src/admin/pages/Cards.tsx',
    '/src/admin/pages/Contracts.tsx',
    '/src/admin/pages/ContractDetail.tsx',
    '/src/admin/pages/Users.tsx',
    '/src/admin/pages/CrmHome.tsx',
    '/src/admin/pages/CrmPool.tsx',
    '/src/admin/pages/CrmLead.tsx',
    '/src/admin/pages/CrmLeads.tsx',
    '/src/admin/pages/CrmReview.tsx',
    '/src/admin/pages/CrmFetch.tsx',
    '/src/admin/pages/CrmMine.tsx',
    '/src/admin/pages/CrmRules.tsx',
    '/src/admin/pages/CrmDynamics.tsx',

    '/src/admin/components/Layout.tsx',
    '/src/admin/components/ContractForm.tsx',
  ]) {
    const mod = await vite.ssrLoadModule(path);
    assert.equal(typeof mod.default, 'function', path);
  }
  const app = await vite.ssrLoadModule('/src/App.tsx');
  assert.equal(typeof app.default, 'function');
});

test('商机详情将旧版重复预算提醒折叠为一项，未核对页与淘汰记录分开，按阶段展示用量', async () => {
  const { CandidateReport } = await vite.ssrLoadModule('/src/admin/crm/CandidateDetails.tsx');
  const reserve = { stage: 'reserve', reason: '剩余 Token 不足以核对下一批', group: 'A', title: '未核对标题' };
  const report = {
    links: 42, shortlisted: 41, checked: 1, submitted: 1, qualified: 1, A: 0, B: 1,
    items: [...Array(40).fill(reserve), { stage: 'screen', reason: '列表页' }],
  };
  const render = () => renderToString(React.createElement(CandidateReport, { report })).replaceAll('<!-- -->', '');
  const legacy = render();
  assert.match(legacy, /未核对 40 页/);
  assert.match(legacy, /全部淘汰 1/);
  assert.match(legacy, /<details[^>]*><summary/);
  assert.equal(legacy.match(/预计继续核对会超过 Token 预算/g).length, 1);
  assert.doesNotMatch(legacy, /剩余 Token 不足|<details open|[AB] 组|分阶段用量与耗时/);
  report.usage = { plan: { calls: 1, tokens: 700, ms: 940 }, search: { calls: 2, ms: 1567 } };
  const current = render();
  assert.match(current, /规划检索词.*700.*0\.9 秒/);
  assert.match(current, /联网搜索与初筛.*—.*1\.6 秒/);
});

test('报名选项解析：中英文逗号、顿号、换行都能分隔，去重且限 20 个', async () => {
  const mod = await vite.ssrLoadModule('/src/admin/signupTypes.ts');
  assert.deepEqual(mod.splitOptions('需要，不需要, 待定、其他\n再来一个'), [
    '需要',
    '不需要',
    '待定',
    '其他',
    '再来一个',
  ]);
  assert.deepEqual(mod.splitOptions('需要，需要，不需要'), ['需要', '不需要'], '重复项去掉');
  assert.deepEqual(mod.splitOptions('   '), []);
  assert.deepEqual(mod.splitOptions('需要，'), ['需要'], '末尾分隔符不产生空选项');
  const many = Array.from({ length: 30 }, (_, i) => `项${i}`).join('，');
  assert.equal(mod.splitOptions(many).length, 20);
});

test('报名相关页面可加载', async () => {
  for (const path of [
    '/src/admin/pages/SignupPage.tsx',
    '/src/admin/pages/SignupEntries.tsx',
    '/src/admin/components/SignupEditor.tsx',
    '/src/admin/components/SignupPanel.tsx',
  ]) {
    const mod = await vite.ssrLoadModule(path);
    assert.equal(typeof mod.default, 'function', path);
  }
});

test('周历分周：周一起算、跨月不跳、一天多段、未排期单独放', async () => {
  const w = await vite.ssrLoadModule('/src/admin/activity/weeks.ts');
  assert.equal(w.dateOnly('2026-11-26T00:00:00.000Z'), '2026-11-26');
  assert.equal(w.dateOnly('bad'), '');
  // 2026-11-26 是周四 → 所在周周一 11-23
  assert.equal(w.mondayOf('2026-11-26'), '2026-11-23');
  assert.equal(w.weekdayIndexMon('2026-11-23'), 0);
  assert.equal(w.weekdayIndexMon('2026-11-29'), 6);

  const days = [
    { id: 1, label: '第 1 天（11-26）', day_date: '2026-11-26T00:00:00.000Z' },
    { id: 2, label: '第 2 天（11-27）', day_date: '2026-11-27T00:00:00.000Z' },
    { id: 3, label: '第 3 天（12-03）', day_date: '2026-12-03T00:00:00.000Z' },
    { id: 4, label: '下午场', day_date: '2026-12-03T00:00:00.000Z' },
    { id: 5, label: '待定', day_date: null },
  ];
  const { weeks, unscheduled } = w.buildWeeks(days);
  assert.equal(weeks.length, 2, '11-23 那周 + 11-30 那周');
  assert.equal(weeks[0].start, '2026-11-23');
  assert.equal(weeks[0].end, '2026-11-29');
  assert.equal(weeks[1].start, '2026-11-30');
  assert.equal(weeks[0].cells.length, 7);
  // 周四那格有分段
  assert.equal(weeks[0].cells[3].items.length, 1);
  assert.equal(weeks[0].cells[3].items[0].id, 1);
  // 空档是 null 分段而不是 null 日期
  assert.equal(weeks[0].cells[0].date, '2026-11-23');
  assert.equal(weeks[0].cells[0].items.length, 0);
  // 同一天两段都落在一个格子里
  assert.equal(weeks[1].cells[3].items.length, 2);
  assert.deepEqual(weeks[1].cells[3].items.map((i) => i.id), [3, 4]);
  // 没日期的分段不进日历
  assert.equal(unscheduled.length, 1);
  assert.equal(unscheduled[0].id, 5);

  assert.equal(w.weekIndexOfDate(weeks, '2026-11-26'), 0);
  assert.equal(w.weekIndexOfDate(weeks, '2026-12-01'), 1);
  assert.equal(w.weekIndexOfDate(weeks, '2027-01-01'), -1);
});

test('周历：空活动不报错，单日活动只有一周', async () => {
  const w = await vite.ssrLoadModule('/src/admin/activity/weeks.ts');
  assert.deepEqual(w.buildWeeks([]), { weeks: [], unscheduled: [] });
  const one = w.buildWeeks([{ id: 9, label: '一天', day_date: '2026-11-26' }]);
  assert.equal(one.weeks.length, 1);
  assert.equal(one.weeks[0].cells.filter((c) => c.items.length).length, 1);
  assert.equal(w.fmtMD('2026-11-26'), '11/26');
  assert.equal(w.weekLabel('2026-11-23', '2026-11-29'), '11月23日 – 11月29日');
});

test('活动详情各页签模块可加载', async () => {
  for (const path of [
    '/src/admin/pages/ActivityDetail.tsx',
    '/src/admin/activity/OverviewTab.tsx',
    '/src/admin/activity/PlanTab.tsx',
    '/src/admin/activity/ScheduleTab.tsx',
    '/src/admin/activity/AssetsTab.tsx',
    '/src/admin/activity/SignupTab.tsx',
    '/src/admin/activity/ArtifactsTab.tsx',
    '/src/admin/activity/SettingsTab.tsx',
    '/src/admin/activity/AssetPreviewModal.tsx',
    '/src/admin/activity/ArtifactModal.tsx',
  ]) {
    const mod = await vite.ssrLoadModule(path);
    assert.equal(typeof mod.default, 'function', path);
  }
});

test('页签路由归一化：未知页签回落到概览', async () => {
  const t = await vite.ssrLoadModule('/src/admin/activity/tabs.ts');
  assert.equal(t.normalizeTab(undefined), 'overview');
  assert.equal(t.normalizeTab('plan'), 'plan');
  assert.equal(t.normalizeTab('promos'), 'promos');
  assert.equal(t.normalizeTab('unknown'), 'overview');
  assert.deepEqual(t.TAB_KEYS, ['overview', 'plan', 'promos', 'schedule', 'assets', 'signup', 'artifacts', 'expenses', 'settings']);
});

test('报名的 UTC 时间按北京时间回填与展示，跨日一致', async () => {
  const { draftFromForm, fmtDateTimeCN } = await vite.ssrLoadModule('/src/admin/signupTypes.ts');
  const instant = '2026-12-09T17:15:00.000Z';
  assert.equal(draftFromForm({ close_at: instant }).close_at, '2026-12-10T01:15');
  assert.equal(fmtDateTimeCN(instant), '12月10日 01:15');
});

test('报名截止按活动日期推算，当天活动按北京时间当天截止', async () => {
  const { beijingDay } = await vite.ssrLoadModule('/src/admin/types.ts');
  const { defaultCloseAt } = await vite.ssrLoadModule('/src/admin/signupTypes.ts');
  const now = new Date('2026-12-20T16:05:00Z');
  assert.equal(beijingDay(now), '2026-12-21');
  assert.equal(defaultCloseAt('2026-12-21', now), '2026-12-21T23:59');
  assert.equal(defaultCloseAt('2026-12-28', now), '2026-12-27T23:59');
  assert.equal(defaultCloseAt('2027-01-01T00:00:00Z', now), '2026-12-31T23:59');
  assert.equal(defaultCloseAt('2028-03-01', now), '2028-02-29T23:59');
  assert.equal(defaultCloseAt('', now), '');
});

test('报名截止留空或尚未到期时不提示，历史补录可确认或取消', async () => {
  const { confirmSignupDeadline } = await vite.ssrLoadModule('/src/admin/signupTypes.ts');
  const now = new Date('2026-12-21T08:00:00Z');
  assert.equal(confirmSignupDeadline('', now), true);
  assert.equal(confirmSignupDeadline('2026-12-21T16:01', now), true);
  window.confirm = () => false;
  assert.equal(confirmSignupDeadline('2026-12-21T16:00', now), false);
  assert.equal(confirmSignupDeadline('2026-12-20T23:59', now), false);
  window.confirm = () => true;
  assert.equal(confirmSignupDeadline('2026-12-20T23:59', now), true);
});

test('合同列表与详情同时展示到期提醒和续签标记，避免重复显示', async () => {
  const { default: ContractStatus } = await vite.ssrLoadModule('/src/admin/components/ContractStatus.tsx');
  const render = (display_status, deleted_at = null) => renderToString(
    React.createElement(ContractStatus, { contract: { status: 'renewed', display_status, deleted_at } })
  );
  assert.match(render('即将到期'), /即将到期.*已续签/);
  assert.match(render('已到期'), /已到期.*已续签/);
  assert.equal(render('已续签').match(/已续签/g).length, 1);
  assert.doesNotMatch(render('已删除', '2026-12-21'), /已续签/);
});

test('策划草稿按账号和活动隔离，恢复时保留原修订号，保存后仅移除当前草稿', async () => {
  const { planDraftKey, readPlanDraft, storePlanDraft, samePlanDraft } =
    await vite.ssrLoadModule('/src/admin/activity/planDraft.ts');
  const key = planDraftKey(7, 18);
  const other = planDraftKey(7, 19);
  const draft = { title: '会前培训', body: '当天流程\n第二行', base_revision: 'old' };
  globalThis.sessionStorage = new Storage();
  try {
    assert.equal(storePlanDraft(key, draft), true);
    assert.deepEqual(readPlanDraft(key), draft);
    assert.equal(readPlanDraft(planDraftKey(8, 18)), null);
    assert.equal(readPlanDraft(other), null);
    assert.equal(samePlanDraft(readPlanDraft(key), { ...draft, base_revision: 'new' }), false);
    storePlanDraft(other, { ...draft, body: '' });
    storePlanDraft(key, null);
    assert.equal(readPlanDraft(key), null);
    assert.equal(readPlanDraft(other).body, '');
    sessionStorage.setItem(key, '{');
    assert.equal(readPlanDraft(key), null);
    sessionStorage.setItem(key, JSON.stringify({ title: '缺修订号', body: '内容' }));
    assert.equal(readPlanDraft(key), null);
  } finally {
    delete globalThis.sessionStorage;
  }
});

test('浏览器暂存空间不足时仍能回到编辑中的策划草稿', async () => {
  const { planDraftKey, readPlanDraft, storePlanDraft } =
    await vite.ssrLoadModule('/src/admin/activity/planDraft.ts');
  const key = planDraftKey(2, 9);
  const draft = { title: '方案', body: '未保存的内容', base_revision: 'empty' };
  globalThis.sessionStorage = new Storage();
  try {
    sessionStorage.setItem = () => { throw new Error('QuotaExceededError'); };
    assert.equal(storePlanDraft(key, draft), false);
    assert.deepEqual(readPlanDraft(key), draft);
    storePlanDraft(key, null);
    assert.equal(readPlanDraft(key), null);
  } finally {
    delete globalThis.sessionStorage;
  }
});

test('账号日志按北京时间显示，正确处理午夜跨年和无效值', async () => {
  const { fmtBeijingTime } = await vite.ssrLoadModule('/src/admin/types.ts');
  assert.equal(fmtBeijingTime('2026-12-31T15:59:59.000Z'), '2026-12-31 23:59:59');
  assert.equal(fmtBeijingTime('2026-12-31T16:00:00.000Z'), '2027-01-01 00:00:00');
  assert.equal(fmtBeijingTime('2027-01-01T01:02:03+08:00'), '2027-01-01 01:02:03');
  assert.equal(fmtBeijingTime(null), '—');
  assert.equal(fmtBeijingTime('无效日期'), '—');
});

test('商机标签只显示分数，详情保留评分依据，多来源可分别打开', async () => {
  const { OpportunityTag, PriorityDetails, SourceCount, SourceLinks }=await vite.ssrLoadModule('/src/admin/crm/Opportunity.tsx');
  const { CandidateReport }=await vite.ssrLoadModule('/src/admin/crm/CandidateDetails.tsx');
  const priority={score:65,factors:[{label:'招聘至少10人',points:25},{label:'中介转发',points:-10}]};
  const lead={priority,intermediary:true};
  const render=(type,props)=>renderToString(React.createElement(type,props)).replaceAll('<!-- -->','');
  assert.match(render(OpportunityTag,{lead}),/>65分<.*中介观察/);
  assert.match(render(PriorityDetails,{lead}),/招聘至少10人 \+25.*中介转发 -10/);
  assert.match(render(OpportunityTag,{lead:{priority:{...priority,estimated:true}}}),/>65分</);
  const multi={source_count:2,sources:[{site:'当地新闻',url:'https://a.example/first',note:'招聘10人'},
    {site:'当地新闻',url:'https://a.example/second'},{site:'异常链接',url:'javascript:alert(1)'}]};
  assert.match(render(SourceCount,{lead:multi}),/\(2来源\)/);
  const links=render(SourceLinks,{lead:multi});
  assert.match(links,/first.*当地新闻.*招聘10人.*second.*当地新闻/);
  assert.doesNotMatch(links,/javascript:|异常链接/);
  assert.equal(links.match(/noopener noreferrer/g)?.length,2);
  assert.doesNotMatch(render(SourceLinks,{lead:{...multi,contact_masked:true}}),/a\.example/);
  const report={links:3,shortlisted:2,checked:1,submitted:1,qualified:1,reused:1,items:[
    {stage:'reuse',reason:'本轮同日正文完全相同，已合并核对',priority},
    {stage:'screen',reason:'本次招聘3人，明确少于10人'},
  ]};
  assert.match(render(CandidateReport,{report}),/核对前合并或复用 1 页.*>65分<.*全部淘汰 1/);
});

test('待审卡片列出各项原因和证据，对命中硬排除的历史记录明确警示', async () => {
  const {ReviewReasons}=await vite.ssrLoadModule('/src/admin/crm/Opportunity.tsx');
  const html=renderToString(React.createElement(ReviewReasons,{lead:{review:{reasons:['人数冲突','无法确认单位'],blocked:true,evidence:'<招聘人数>6人'}}}));
  assert.match(html,/禁止发布.*人数冲突.*无法确认单位.*核对依据.*&lt;招聘人数&gt;6人/);
  assert.equal(renderToString(React.createElement(ReviewReasons,{lead:{}})),'');
});
