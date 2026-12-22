import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseRoles, serializeRoles } from '../src/contracts/util.js';
import {
  addWorkingMinutes,
  claimBlockReason,
  firstContactDue,
  isOverdue,
  maskPhone,
  normalizeCompany,
  eachDay,
  parseCrmRange,
  parseLeadListQuery,
  recentFetchSince,
  shanghaiParts,
  statusFromResult,
  validateFollowup,
} from '../src/crm/rules.js';
import {
  checkLeadEvidence,
  fetchPublicPage,
  htmlToText,
  isPrivateAddress,
  normalizeExtracted,
  readStoredSources,
  robotsAllows,
  searchResultLinks,
  shouldAutoPublish,
  splitSourceBrief,
  urlKey,
} from '../src/crm/fetch.js';
import { DEFAULT_RETRIEVE_PROMPT, acceptRetrievedLeads, alignWorkbuddyPrompt, hasWorkbuddyPromptFormat, isClientCompany, optimizeRetrievePrompt, resolveRetrievePrompt, runRetrieval } from '../src/crm/retrieve.js';
import { channelPolicy, channelQuery, rankSearchResults, searchOptions } from '../src/crm/channels.js';

test('业务员角色可与合同、活动角色同时保存', () => {
  assert.equal(serializeRoles(['sales', 'contract_admin']), 'contract_admin,sales');
  assert.deepEqual(parseRoles('activity_admin,sales'), ['activity_admin', 'sales']);
  assert.deepEqual(parseRoles('admin,sales'), ['admin']);
});

test('临近下班认领时，首联时限顺延到下一工作日', () => {
  const claimed = new Date('2026-12-11T16:30:00+08:00'); // 周五
  const due = firstContactDue(claimed, { first_contact_hours: 4, work_start: '09:00', work_end: '18:00' });
  const parts = shanghaiParts(due);
  assert.equal(parts.day, '2026-12-14');
  assert.equal(parts.hour, 11);
  assert.equal(parts.minute, 30);
});

test('周末认领从下一个工作日上班开始计时', () => {
  const claimed = new Date('2026-12-12T10:00:00+08:00'); // 周六
  const due = addWorkingMinutes(claimed, 60, { work_start: '09:00', work_end: '18:00' });
  const parts = shanghaiParts(due);
  assert.equal(parts.day, '2026-12-14');
  assert.equal(parts.hour, 10);
});

test('未首联或逾期时不能继续认领', () => {
  assert.match(claimBlockReason({ pendingFirst: 1 }), /未写联系结果/);
  assert.match(claimBlockReason({ overdueCount: 1 }), /逾期/);
  assert.match(claimBlockReason({ claimsToday: 8, rules: { daily_limit: 8 } }), /每日上限/);
  assert.equal(claimBlockReason({ claimsToday: 1, rules: { daily_limit: 8 } }), null);
});

test('联系结果校验与电话打码', () => {
  assert.equal(validateFollowup({ result: '有意向' }), '请填写下次跟进时间');
  assert.equal(validateFollowup({ result: '无效信息' }), '无效信息必须填写原因');
  assert.equal(validateFollowup({ result: '已接通无需求' }), null);
  assert.equal(validateFollowup({ result: '已签订合同' }), null);
  assert.equal(statusFromResult('已签订合同'), 'signed');
  assert.equal(maskPhone('13812345678'), '138****5678');
  assert.equal(normalizeCompany(' 中聚（人力） '), '中聚人力');
});

test('已约访且下次时间未到不算逾期', () => {
  const lead = { status: 'appointed', next_follow_at: '2026-12-20T10:00:00+08:00' };
  assert.equal(isOverdue(lead, new Date('2026-12-12T10:00:00+08:00')), false);
  assert.equal(isOverdue({ status: 'intention', next_follow_at: '2026-12-11T10:00:00+08:00' }, new Date('2026-12-12T10:00:00+08:00')), true);
});

test('robots 与公开页文本抽取', () => {
  assert.equal(robotsAllows('User-agent: *\nDisallow: /private', '/jobs'), true);
  assert.equal(robotsAllows('User-agent: *\nDisallow: /private', '/private/a'), false);
  assert.equal(htmlToText('<html><script>x</script><p>招聘 派遣</p></html>'), '招聘 派遣');
  assert.equal(urlKey('https://Example.com/a/#top'), 'https://example.com/a');
  assert.equal(isPrivateAddress('127.0.0.1'), true);
  assert.equal(isPrivateAddress('8.8.8.8'), false);
});

test('最近检索默认从上海时间今天往前数满 7 天', () => {
  const since = recentFetchSince(new Date('2026-12-16T01:00:00Z'));
  assert.equal(shanghaiParts(since).day, '2026-12-10');
  assert.equal(shanghaiParts(since).hour, 0);
  assert.equal(shanghaiParts(since).minute, 0);
});

test('总览区间：单日、近一周和超长区间', () => {
  assert.deepEqual(parseCrmRange({ date: '2026-12-12' }, '2026-12-12'), { from: '2026-12-12', to: '2026-12-12', days: 1 });
  assert.deepEqual(parseCrmRange({ from: '2026-12-06', to: '2026-12-12' }, '2026-12-12'), {
    from: '2026-12-06',
    to: '2026-12-12',
    days: 7,
  });
  assert.equal(eachDay('2026-12-11', '2026-12-12').join(','), '2026-12-11,2026-12-12');
  assert.equal(parseCrmRange({ from: '2025-01-01', to: '2026-12-12' }, '2026-12-12').error, '筛选区间不能超过 366 天');
});

test('客户追踪筛选：搜索、认领人、状态和逾期', () => {
  assert.deepEqual(parseLeadListQuery({ q: ' 临邑 ', owner: 'none', status: 'active', overdue: '1' }), {
    q: '临邑',
    status: 'active',
    owner: 'none',
    overdue: true,
  });
  assert.equal(parseLeadListQuery({ owner: '8' }).owner, 8);
  assert.equal(parseLeadListQuery({ status: 'signed' }).status, 'signed');
  assert.equal(parseLeadListQuery({ status: 'discarded' }).error, '状态筛选不正确');
  assert.equal(parseLeadListQuery({ owner: '0' }).error, '认领人不正确');
});

test('来源说明：自由描述和网址可以写在一起，旧方案仍能读出网址', () => {
  const split = splitSourceBrief(
    '山东政府采购网的劳务派遣公告。\n站点名|https://www.ccgp.gov.cn/\nhttps://www.ccgp.gov.cn/'
  );
  assert.equal(split.brief.includes('山东政府采购网的劳务派遣公告'), true);
  assert.equal(split.urls.length, 1);
  assert.equal(split.urls[0].url, 'https://www.ccgp.gov.cn');
  const legacy = readStoredSources(JSON.stringify([{ name: '德州公共就业网', url: 'https://example.com/jobs/' }]));
  assert.equal(legacy.searchBrief, '');
  assert.equal(legacy.urls[0].url, 'https://example.com/jobs');
  assert.deepEqual(searchResultLinks([{ title: '公告', link: 'https://example.com/a' }, { url: 'https://example.com/a/' }]), [
    { name: '公告', url: 'https://example.com/a' },
  ]);
});

test('置信度达标且字段齐全才自动进入共域', () => {
  const lead = normalizeExtracted(
    { company: '示例公司', summary: '招聘派遣员工', source_url: 'https://example.com/job/1', confidence: 0.86 },
    'https://example.com/list'
  );
  assert.equal(shouldAutoPublish(lead, 0.7), true);
  assert.equal(shouldAutoPublish({ ...lead, confidence: 0.4 }, 0.7), false);
  assert.equal(shouldAutoPublish({ ...lead, company: '' }, 0.7), false);
});

test('空白检索提示词回落到默认说明，管理员改过的提示词原样保留', () => {
  assert.equal(resolveRetrievePrompt(''), DEFAULT_RETRIEVE_PROMPT);
  assert.equal(resolveRetrievePrompt('  只查德州公开招聘  '), '只查德州公开招聘');
  assert.equal(hasWorkbuddyPromptFormat(DEFAULT_RETRIEVE_PROMPT), true);
  assert.match(DEFAULT_RETRIEVE_PROMPT, /客户公司只说明服务对象，不是检索对象/);
  assert.equal(DEFAULT_RETRIEVE_PROMPT.includes('核对已有线索时，按单位名称查询库里是否已有记录'), false);
  const aligned = alignWorkbuddyPrompt('执行"每日德州劳务派遣招标检索"任务（客户：管理员）。步骤如下：\n\n【第1步：读取规则与档案】\n核对库内线索。');
  assert.match(aligned, /客户：临邑中聚人力资源有限公司/);
  assert.match(aligned, /每日德州劳务派遣招标检索/);
});

test('只有本次打开过的页面才能作为检索来源入库', () => {
  const opened = new Map([['https://example.com/job', { text: '甲公司劳务派遣服务采购公告' }]]);
  const accepted = acceptRetrievedLeads(
    [{ company: '甲公司', summary: '劳务派遣采购', source_url: 'https://example.com/job/#top', confidence: 0.8 }],
    opened
  );
  assert.equal(accepted.leads.length, 1);
  const rejected = acceptRetrievedLeads(
    [{ company: '乙公司', summary: '招工 20 人', source_url: 'https://other.example/job', confidence: 0.9 }],
    opened
  );
  assert.equal(rejected.leads.length, 0);
  assert.match(rejected.rejected[0], /本次打开过的页面/);
  const client = acceptRetrievedLeads(
    [{ company: '临邑中聚人力资源有限公司', summary: '内部需求', source_url: 'https://example.com/job', confidence: 0.9 }],
    opened
  );
  assert.equal(client.leads.length, 0);
  assert.match(client.rejected[0], /客户公司/);
  assert.equal(isClientCompany('临邑中聚人力资源有限公司'), true);
});

const detail = 'https://example.com/notice/20261221.html';
const announcement = '甲公司劳务派遣服务采购公告';
function screen(text, fields = {}, url = detail) {
  const row = { company: '甲公司', summary: '公开采购劳务派遣服务', excerpt: announcement, confidence: 1, ...fields, source_url: url };
  return acceptRetrievedLeads([row], new Map([[urlKey(url), { text }]]));
}

test('详情正文必须有需求单位和合作或用工证据，不能靠模型改写补足', () => {
  for (const text of [
    '乙公司劳务派遣服务采购公告',
    '甲公司招聘普通员工1人，提供食宿。',
    '甲公司正在招聘采购专员，负责服务采购及招标文件编制。',
    '甲公司招标公告，采购办公用品。\n相关公告\n乙公司派遣服务招标公告',
    '甲公司拟招募客服人员，工作内容为对接外包服务商。',
    '甲公司招募外包服务商客服岗位。',
  ]) assert.equal(screen(text).leads.length, 0, text);

  for (const text of [
    announcement,
    '甲公司正在寻找生产线外包承办方，尚未委托任何公司。',
    '甲公司公开征集劳务派遣供应商，投标人须为有资质的人力资源公司。',
    '甲公司拟委托一家人力资源公司代理招聘，现面向社会遴选服务机构。',
    '甲公司通过公开招标选择一家人力资源公司负责招聘。',
    '甲公司劳务派遣服务采购公告，派遣单位须为具有独立法人资格的劳务派遣公司。',
    '甲公司未委托任何人力资源公司招聘，现面向社会公开征集招聘服务商。',
    '甲公司公开招标劳务派遣服务。中标（成交）公告发布后领取通知书。',
    '甲公司人事托管项目竞争性磋商公告。成交供应商应负责本项目的人员管理。',
    '乙项目管理有限公司受甲公司委托，就甲公司劳务外包项目进行公开招标。',
    '甲公司已委托乙招标代理有限公司组织采购。现公开招标招聘外包服务。',
    '甲公司招聘外包服务采购公告。中标人须与派遣人员签订劳动合同。',
    '甲公司劳务派遣服务项目采购，预算300万元。',
    '甲公司劳务外包项目。现公开招标，欢迎投标。',
    '甲公司遴选具有资质的人力资源服务公司提供劳务派遣服务。',
    announcement + '\n返回公告列表',
    announcement + '\n上一篇：乙公司劳务派遣中标结果公告',
  ]) assert.equal(screen(text).leads.length, 1, text);
  const agency = '乙项目管理公司受甲公司委托，就劳务外包项目进行公开招标。';
  assert.equal(screen(agency, { company: '乙项目管理公司' }).leads.length, 0);
  assert.equal(screen(agency).leads.length, 1);
});

test('明确受托、派遣、招聘单位或已有结果时即使有招标字样也不进待审或共域', () => {
  for (const fact of [
    '本次招聘已定向委托给乙人力资源有限公司。',
    '本项目拟委托山东乙人力资源有限公司开展招聘。',
    '受托单位：山东乙人力资源管理有限公司。',
    '受甲公司委托，乙人力资源服务有限公司面向社会招聘。',
    '由乙人力资源有限公司负责此次招聘工作。',
    '劳 务 派 遣 单 位 ： 乙 劳 务 派 遣 有 限 公 司。',
    '招 聘 单 位\n乙呼叫中心服务外包有限公司',
    '录用后与乙人力资源服务有限公司签订劳动合同，派遣至甲公司。',
    '已与乙人力资源管理有限公司签订劳务派遣服务协议。',
    '由乙人力资源服务有限公司进行劳务派遣。',
    '乙劳务派遣有限公司为此次招聘的派遣单位。',
    '中标（成交）供应商：乙人力公司。',
    '本项目由乙外包公司负责。',
    '承办方已确定为乙服务有限公司。',
    '中标（成交）结果公告',
    '成交供应商名称：乙公司。',
    '本项目报名已截止。',
  ]) {
    const result = screen(announcement + '。\n' + fact, { confidence: 0.1 });
    assert.equal(result.leads.length, 0, fact);
    assert.match(result.rejected[0], /指定|结束/, fact);
  }
  for (const field of ['summary', 'excerpt', 'demand_type']) {
    assert.equal(screen(announcement, { [field]: '派遣单位为乙劳务有限公司' }).leads.length, 0, field);
  }
});

test('同行自己招人和以用工单位名义提交的同行招聘广告都排除', () => {
  for (const company of ['乙人力资源有限公司', '乙劳务公司', '乙呼叫中心外包公司', '乙服务外包股份有限公司']) {
    const text = company + '诚聘客服50名，派驻甲公司，原项目为劳务外包服务采购。';
    assert.equal(screen(text, { company }).leads.length, 0, company);
    assert.equal(screen(text).leads.length, 0, company);
  }
});

test('按地址与页面正文排除检索入口，保留有详情标识的单条公告', () => {
  for (const path of ['/', '/index.html', '/notices', '/notice/list_2.shtml', '/noticeList.aspx', '/search/bid',
    '/search.html?q=招标', '/s?wd=招聘', '/find?keyword=劳务', '/n?pageNo=3', '/index.php?action=list']) {
    const result = screen(announcement, {}, 'https://example.com' + path);
    assert.equal(result.leads.length, 0, path);
    assert.match(result.rejected[0], /详情页/);
  }
  for (const body of ['公告列表', '招标检索结果，共找到32条', '上一页 1 2 下一页', '乙公司外包招标公告 2026-12-21']) {
    assert.equal(screen(body + '\n' + announcement + ' 2026-12-20').leads.length, 0, body);
  }
  for (const path of ['/notice/123.html', '/index.php?articleId=23', '/content?id=3', '/s/Ab42']) {
    assert.equal(screen(announcement, {}, 'https://example.com' + path).leads.length, 1, path);
  }
});

// 模拟模型在工具对话的首轮主动打开详情，不依赖方案中的固定入口。
function runWithPages(profile, { urls }, deps) {
  return runRetrieval(profile, {
    ...deps,
    chat(messages, options) {
      if (messages.length === 2) return { toolCalls: urls.map(({url}, i) => ({ id: 'page' + i, name: 'open_page', arguments: {url} })) };
      return deps.chat(messages, options);
    },
  });
}

test('列表只作入口，正文末尾的委托信息不可被模型省略，简报只推荐合格公告', async () => {
  const list = 'https://example.com/list';
  const assigned = 'https://example.com/notice/1';
  const old = '乙公司公开招标劳务外包服务';
  const pages = new Map([[list, announcement], [detail, announcement], [assigned, old + '。' + '资料'.repeat(4000) + '。受托单位：丙人力有限公司']]);
  const result = await runWithPages({ retrieve_prompt: '列出所有招聘单位' }, { urls: [...pages.keys()].map(url => ({ url })) }, {
    open: async url => ({ url, text: pages.get(url) }),
    async chat(messages) {
      assert.match(messages[0].content, /公告详情页/);
      assert.match(messages[0].content, /已委托/);
      return { content: JSON.stringify({ briefing: '请优先联系乙公司', leads: [
        { company: '甲公司', summary: '公开采购', excerpt: announcement, source_url: list, confidence: 1 },
        { company: '乙公司', summary: '劳务外包', excerpt: old, source_url: assigned, confidence: 1 },
        { company: '甲公司', summary: '公开采购', excerpt: announcement, source_url: detail, confidence: 1 },
      ] }) };
    },
  });
  assert.equal(result.failed, undefined, result.reason);
  assert.deepEqual(result.leads.map(l => l.source_url), [detail]);
  assert.equal(shouldAutoPublish(result.leads[0]), true);
  assert.equal(result.filtered, 2);
  assert.match(result.briefing, /甲公司/);
  assert.match(result.briefing, /排除/);
  assert.doesNotMatch(result.briefing, /乙公司/);
});

test('搜索接口正文同样筛选，全部排除是正常空结果，未打开来源仍失败', async () => {
  const run = (source_url, title = '', pageText = announcement + '。招聘单位：乙人力资源有限公司') => {
    let turn = 0;
    return runRetrieval({}, {
      lookup: async () => [{ address: '8.8.8.8' }],
      search: async () => ({ results: [{ url: detail, title, pageText }] }),
      async chat() {
        turn++;
        if (turn === 1) return { toolCalls: [{ id: '1', name: 'search_web', arguments: { query: '派遣' } }] };
        if (turn === 2) return { toolCalls: [{ id: '2', name: 'open_page', arguments: { url: detail } }] };
        return { content: JSON.stringify({ briefing: '请联系甲公司', leads: [
          { company: '甲公司', summary: '采购派遣服务', source_url, confidence: 1 },
        ] }) };
      },
    });
  };
  const result = await run(detail);
  assert.equal(result.failed, undefined, result.reason);
  assert.equal(result.fetched, 1);
  assert.deepEqual(result.leads, []);
  assert.match(result.briefing, /今日无新增/);
  assert.doesNotMatch(result.briefing, /请联系/);
  assert.equal((await run(detail, '甲公司劳务派遣成交结果公告', announcement)).filtered, 1);
  assert.equal((await run(detail, '招标公告列表', announcement)).filtered, 1);
  assert.equal((await run(detail, announcement, '甲公司正在招工')).filtered, 1);
  assert.equal((await run(detail + '?unopened=1')).failed, true);
});

test('检索只把已保存的提示词交给模型', async () => {
  let user = '';
  await runRetrieval(
    { name: '测试', sources_json: JSON.stringify({ brief: '旧来源说明', urls: [{ url: 'https://example.com/list' }] }), keywords: '派遣', region: '德州', demand_types: '外包', confidence_threshold: 0.7, retrieve_prompt: '只查济南招标' },
    {
      today: '2026-12-14',
      async chat(messages) {
        user = messages[1].content;
        return { content: JSON.stringify({ briefing: '没有新线索', leads: [] }) };
      },
      async search() {
        return { results: [] };
      },
      async open(url) {
        return { url, text: '公开公告列表' };
      },
      async findExisting() {
        return [];
      },
    }
  );
  assert.match(user, /只查济南招标/);
  assert.doesNotMatch(user, /https:\/\/example.com\/list/);
  assert.equal(user.includes('关键词'), false);
  assert.equal(user.includes('旧来源说明'), false);
  assert.equal(user.includes('德州'), false);
});

test('管理员写下的需求可以整理成检索提示词', async () => {
  const prompt = await optimizeRetrievePrompt('每天找德州近 10 天的劳务派遣招标', {
    urls: ['https://example.com/list'],
    currentPrompt: '',
    async chatFn(messages) {
      assert.match(messages[0].content, /【第1步：读取规则与档案】/);
      assert.equal(messages[0].content.includes('已委托'), true);
      assert.equal(messages[0].content.includes('无需明确寻找承办方'), true);
      assert.match(messages[1].content, /德州近 10 天的劳务派遣招标/);
      assert.doesNotMatch(messages[1].content, /https:\/\/example.com\/list/);
      return { content: DEFAULT_RETRIEVE_PROMPT };
    },
  });
  assert.equal(hasWorkbuddyPromptFormat(prompt), true);
  assert.match(prompt, /【第6步：生成并推送简报】/);
  assert.equal(prompt.includes('已委托'), true);
  assert.equal(prompt.includes('无需明确寻找承办方'), true);
});

test('第6步没有 A 组 B 组时，六步格式仍然可用', async () => {
  const prompt = await optimizeRetrievePrompt('每天找德州近 10 天的劳务派遣招标', {
    async chatFn() {
      return {
        content: [
          '执行"每日德州劳务派遣招标检索"任务（客户：临邑中聚人力资源有限公司，主营劳务派遣、劳务外包、代理招聘）。步骤如下：',
          '【第1步：读取规则与档案】',
          '【第2步：多渠道搜索】',
          '【第3步：筛选】',
          '【第4步：提取字段与联系方式补全】',
          '【第5步：去重与商机库更新】',
          '【第6步：生成并推送简报】',
          '列出企业名称、联系方式和来源链接。',
        ].join('\n'),
      };
    },
  });
  assert.equal(hasWorkbuddyPromptFormat(prompt), true);
  assert.equal(prompt.includes('A组·明确合作需求'), false);
});

test('没有按六步格式生成的提示词不能直接使用', async () => {
  await assert.rejects(
    () =>
      optimizeRetrievePrompt('每天找德州劳务派遣', {
        async chatFn() {
          return { content: '只查德州劳务派遣。' };
        },
      }),
    /步骤格式/
  );
  await assert.rejects(
    () =>
      optimizeRetrievePrompt('每天找德州劳务派遣', {
        async chatFn() {
          return {
            content: [
              '执行"每日商机简报"任务（客户：临邑中聚人力资源有限公司，主营劳务派遣、劳务外包、代理招聘）。步骤如下：',
              '【第1步：读取规则与档案】',
              '【第2步：多渠道搜索】',
              '【第3步：筛选】',
              '【第4步：提取字段与联系方式补全】',
              '【第5步：去重与商机库更新】',
              '只写企业名称和来源链接。',
            ].join('\n'),
          };
        },
      }),
    /步骤格式/
  );
});

test('检索对话会先打开页面，再接收核对后的线索', async () => {
  let turns = 0;
  const result = await runRetrieval(
    { name: '测试', confidence_threshold: 0.7, retrieve_prompt: '只查公开页' },
    {
      today: '2026-12-14',
      async chat() {
        turns += 1;
        if (turns === 1) return { toolCalls: [{ id: '1', name: 'open_page', arguments: { url: 'https://example.com/job' } }] };
        return {
          content: JSON.stringify({
            briefing: '核对完成',
            leads: [{ company: '甲公司', summary: '招募派遣服务商', source_url: 'https://example.com/job', confidence: 0.9 }],
          }),
        };
      },
      async search() {
        return { results: [] };
      },
      async open(url) {
        return { url, text: '甲公司公开招募派遣服务商，派遣 20 人' };
      },
      async findExisting() {
        return [];
      },
    }
  );
  assert.equal(result.leads.length, 1);
  assert.equal(result.leads[0].company, '甲公司');
  assert.match(result.briefing, /符合条件的线索共 1 条/);
});

test('单位、摘录与联系方式必须属于同一条信息，拒绝跨段、跨行和拼接数字', () => {
  const url = 'https://example.com/jobs';
  const a = { company: '甲公司', summary: '招聘焊工', excerpt: '招聘焊工', phone: '13812345678',
    source_url: url, confidence: 0.96 };
  const rows = htmlToText('<table><tr>\n<td><p>甲公司</p></td>\n  <td>招聘焊工</td>\n<td>138-1234-5678</td></tr>' +
    '<tr><td>乙公司</td><td>招聘电工</td><td>13912345678 李先生 wxB</td></tr></table>');
  assert.equal(rows.split('\n').length, 2);
  const verify = (text, lead) => shouldAutoPublish(checkLeadEvidence(normalizeExtracted(lead, url), text));
  assert.equal(verify(rows, a), true);
  assert.equal(verify(rows, { ...a, phone: '13912345678' }), false);
  assert.equal(verify(rows, { ...a, wechat: 'wxB' }), false);
  assert.equal(verify(rows, { ...a, contact_name: '李先生' }), false);
  assert.equal(verify(rows, { ...a, excerpt: '招聘电工' }), false);
  assert.equal(verify(htmlToText('<p>甲公司招聘焊工</p><p>乙公司 13812345678</p>'), a), false);
  assert.equal(verify('甲公司招聘焊工。乙公司招聘电工 13812345678', a), false);
  assert.equal(verify('甲公司招聘焊工 13812345678；乙公司招聘电工 13912345678', a), true);
  assert.equal(verify('甲公司招聘焊工 13812345678 微信 wxA9', { ...a, wechat: 'wxA' }), false);
  assert.equal(verify('甲公司招聘焊工 13812345678 微信 wxA9', { ...a, wechat: 'wxA9' }), true);
  assert.equal(verify('甲公司招聘焊工 138 人，编号 12345678', a), false);
  assert.equal(verify('甲公司招聘焊工 913812345678', a), false);
  assert.equal(verify('甲公司招聘焊工 138 1234 5678', a), true);
  assert.equal(verify('甲公司招聘焊工 （0534）1234567', { ...a, phone: '0534-1234567' }), true);
});

test('联网搜索不可用时，本次检索记为失败，不把空结果当成完成', async () => {
  let turns = 0;
  const result = await runRetrieval(
    { name: '测试', confidence_threshold: 0.7, retrieve_prompt: '只查公开页' },
    {
      today: '2026-12-14',
      async chat() {
        turns += 1;
        return { toolCalls: [{ id: '1', name: 'search_web', arguments: { query: '德州 劳务派遣' } }] };
      },
      async search() {
        return { skipped: true, reason: '联网搜索不可用：余额不足或无可用资源包', results: [] };
      },
      async open() {
        return { url: '', text: '' };
      },
      async findExisting() {
        return [];
      },
    }
  );
  assert.equal(turns, 1);
  assert.equal(result.failed, true);
  assert.match(result.reason, /余额不足/);
  assert.equal(result.leads.length, 0);
});

function offlineNetwork(response) {
  const calls = [];
  let resolution = 0;
  return {
    calls,
    async lookup() { return [{ address: '93.184.216.' + (++resolution), family: 4 }]; },
    async request(url, opts) {
      assert.equal(opts.agent, false);
      opts.lookup(url.hostname, { all: true }, (err, records) => {
        assert.ifError(err);
        calls.push([url.pathname, records[0].address]);
      });
      const [statusCode, headers = {}, text = ''] = response(url);
      return {
        statusCode, headers, destroy() {},
        async *[Symbol.asyncIterator]() { yield Buffer.from(text); },
      };
    },
  };
}

test('网页与 robots 每跳校验，对已审核地址建立连接，禁止不安全跳转', async () => {
  const net = offlineNetwork(url => {
    if (url.pathname === '/robots.txt') return [404];
    if (url.pathname === '/list') return [302, { location: '/job' }];
    return [200, { 'content-type': 'text/plain' }, '公开职位'];
  });
  const page = await fetchPublicPage('https://example.com/list', net);
  assert.equal(page.text, '公开职位');
  assert.equal(page.url, 'https://example.com/job');
  assert.deepEqual(net.calls, [
    ['/robots.txt', '93.184.216.2'], ['/list', '93.184.216.1'],
    ['/robots.txt', '93.184.216.4'], ['/job', '93.184.216.3'],
  ]);
  for (const robots of [true, false]) {
    const blocked = offlineNetwork(url => !robots && url.pathname === '/robots.txt'
      ? [404] : [307, { location: 'http://[::1]/private' }]);
    await assert.rejects(fetchPublicPage('https://example.com/list', blocked), /非公开/);
    assert.equal(blocked.calls.length, robots ? 1 : 2);
  }
  assert.equal(urlKey('https://user:pass@example.com'), '');
  for (const ip of ['::ffff:7f00:1', 'fc00::2', 'fe80::1', '192.0.2.1', '224.0.0.1']) assert.ok(isPrivateAddress(ip));
  assert.equal(isPrivateAddress('2606:4700:4700::1111'), false);
});

test('采集拒绝混合解析、跳转循环、过大页面与禁止访问的路径', async () => {
  const mixed = offlineNetwork(() => [200]);
  mixed.lookup = async () => [{ address: '93.184.216.1' }, { address: '127.0.0.1' }];
  await assert.rejects(fetchPublicPage('https://example.com', mixed), /非公开/);
  assert.equal(mixed.calls.length, 0);
  const loop = offlineNetwork(() => [301, { location: '/loop' }]);
  await assert.rejects(fetchPublicPage('https://example.com', loop), /跳转次数/);
  const huge = offlineNetwork(() => [200, {}, 'x'.repeat(1_500_001)]);
  await assert.rejects(fetchPublicPage('https://example.com', huge), /体积/);
  const disallow = offlineNetwork(() => [200, {}, 'User-agent: *\nDisallow: /private']);
  await assert.rejects(fetchPublicPage('https://example.com/private', disallow), /不允许/);
  assert.equal(disallow.calls.length, 1);
});

test('模型查重只得到数值摘要，无法从工具回复取得客户资料', async () => {
  let tool;
  const url = 'https://example.com/job';
  const result = await runWithPages({}, { urls: [{ url }] }, {
    async open() { return { url, text: '甲公司今日公告' }; },
    async findExisting() { return { n: 1, seen_count: 3, phone: '1234567', source_url: '内部', status: 'claimed' }; },
    async chat(messages) {
      tool = messages.find(m => m.role === 'tool' && m.tool_call_id === '1');
      if (!tool) return { toolCalls: [{ id: '1', name: 'find_existing', arguments: { company: '甲公司' } }] };
      return { content: '{"leads":[]}' };
    },
  });
  assert.equal(result.fetched, 1);
  assert.deepEqual(JSON.parse(tool.content), { exists: true, seen_count: 3 });
});

test('检索开始时不能先查客户公司，也不能在未打开页面前查库', async () => {
  const lookups = [];
  let turns = 0;
  const result = await runRetrieval(
    { name: '测试', retrieve_prompt: '只查公开页' },
    {
      today: '2026-12-21',
      async chat(messages) {
        turns += 1;
        const tool = [...messages].reverse().find((item) => item.role === 'tool');
        if (turns === 1) {
          return { toolCalls: [{ id: '1', name: 'find_existing', arguments: { company: '临邑中聚人力资源有限公司' } }] };
        }
        if (turns === 2) {
          lookups.push(JSON.parse(tool.content));
          return { toolCalls: [{ id: '2', name: 'find_existing', arguments: { company: '甲公司' } }] };
        }
        if (turns === 3) {
          lookups.push(JSON.parse(tool.content));
          return { toolCalls: [{ id: '3', name: 'search_web', arguments: { query: '济南 人事托管' } }] };
        }
        if (turns === 4) {
          return { toolCalls: [{ id: '4', name: 'open_page', arguments: { url: 'https://example.com/job' } }] };
        }
        if (turns === 5) {
          return { toolCalls: [{ id: '5', name: 'find_existing', arguments: { company: '甲公司' } }] };
        }
        lookups.push(JSON.parse(tool.content));
        return { content: JSON.stringify({ briefing: '核对完成', leads: [] }) };
      },
      async search() {
        return { results: [{ title: '甲公司托管', link: 'https://example.com/job' }] };
      },
      async open(url) {
        return { url, text: '甲公司需要人事托管' };
      },
      async findExisting(company) {
        lookups.push(company);
        return { n: 0, seen_count: 0 };
      },
    }
  );
  assert.equal(result.failed, undefined);
  assert.match(lookups[0].error, /客户公司/);
  assert.match(lookups[1].error, /先搜索并打开公开页/);
  assert.equal(lookups[2], '甲公司');
  assert.deepEqual(lookups[3], { exists: false, seen_count: 0 });
});

test('还没有搜索或打开页面时，不能直接结束为今日无新增', async () => {
  let turns = 0;
  const result = await runRetrieval(
    { name: '测试', retrieve_prompt: '只查公开页' },
    {
      today: '2026-12-21',
      async chat(messages) {
        turns += 1;
        if (turns === 1) return { content: JSON.stringify({ briefing: '今日无新增线索。', leads: [] }) };
        if (turns === 2) {
          assert.match(messages.at(-1).content, /还没有搜索或打开公开页/);
          return { toolCalls: [{ id: '1', name: 'search_web', arguments: { query: '济南 人事托管' } }] };
        }
        return { content: JSON.stringify({ briefing: '今日无新增', leads: [] }) };
      },
      async search() {
        return { results: [] };
      },
      async open() {
        return { url: '', text: '' };
      },
      async findExisting() {
        return { n: 0, seen_count: 0 };
      },
    }
  );
  assert.equal(turns, 3);
  assert.equal(result.failed, undefined);
  assert.match(result.briefing, /今日无新增/);
});

test('优先核对搜索正文，仅有摘要时直接读取网页，拒绝非公开主机', async () => {
  const urls = ['https://example.org/a', 'https://example.org/b', 'http://127.0.0.1/private'];
  const direct = [];
  let turn = 0;
  const result = await runRetrieval({}, {
    lookup: async () => [{ address: '8.8.8.8' }],
    async search() {
      return { results: [
        { url: urls[0], content: '摘要' },
        { url: urls[1], pageText: '公告原文' },
        { url: urls[2], pageText: '不可用' },
      ] };
    },
    async open(url) {
      direct.push(url);
      return { url, text: '直接读取的原文' };
    },
    async chat(messages) {
      turn++;
      if (turn === 1) return { toolCalls: [{ id: 's', name: 'search_web', arguments: { query: '招标' } }] };
      if (turn === 2) return { toolCalls: urls.map((url, i) => ({ id: String(i), name: 'open_page', arguments: { url } })) };
      const pages = messages.slice(-3).map(m => JSON.parse(m.content));
      assert.equal(pages[0].text, '直接读取的原文');
      assert.equal(pages[1].text, '公告原文');
      assert.match(pages[2].error, /非公开/);
      return { content: '{"leads":[]}' };
    },
  });
  assert.deepEqual(direct, [urls[0]]);
  assert.equal(result.failed, undefined, result.reason);
  assert.equal(result.fetched, 2);
});

test('自由检索不附加征集条件，不允许模型指定网站或日期', () => {
  assert.equal(channelQuery('济南 生产外包'), '济南 生产外包');
  assert.equal(channelQuery('site:mp.weixin.qq.com 德州 派遣'), '德州 派遣');
  assert.equal(channelQuery('济南 官网 SITE：example.org 招工 after:2020-01-01'), '济南 招工');
  for (const query of ['甲劳务公司 联系电话', '保定 装卸外包 服务商征集', '企业新闻']) {
    assert.equal(channelQuery(query), query);
  }
});

test('按方案排除采购及招标渠道，允许采购的方案仍能发现采购公告', () => {
  const rows = [
    { url: 'https://www.ccgp.gov.cn/a', title: announcement },
    { url: 'https://sd.qianlima.com/b', title: announcement },
    { url: 'https://sd.example.org/c', title: '劳动用工服务招标公告' },
    { url: detail, title: '甲公司装卸外包供应商招募' },
  ];
  const excluded = channelPolicy('明确不检索、不收录：政府采购网、公共资源交易中心、招投标公告平台。', '2026-12-21');
  assert.deepEqual(rankSearchResults(rows, excluded).map(x => x.row.url), [detail]);
  for (const prompt of [DEFAULT_RETRIEVE_PROMPT, '检索政府采购、招投标，排除已委托项目。']) {
    assert.equal(rankSearchResults(rows, channelPolicy(prompt, '2026-12-21')).length, 4);
  }
});

test('按上海日期和明确的发布窗口剔除旧公告，正文优先，缺日期及延期公告留待核对', () => {
  const policy = channelPolicy('近5天（含运行当日往前推5个自然日）内发布，排除政府采购、招投标。', '2026-12-21');
  const urls = [
    { publish_date: '2026-12-15T16:00:00+00:00' },
    { published_at: '2026-12-15T15:59:59Z' },
    { publish_date: '2026-01-02', pageText: '发布时间：2026年12月20日' },
    { pageText: '报名截止时间为2026年12月1日' },
    { pageText: '报名截止日期：2026-12-20，现延期至12月28日' },
    { pageText: '报名截止时间：2026.12.21' },
    { pageText: '2026年度项目\n相关推荐：发布日期：2026-02-03' },
    { media: '招标与采购服务平台' },
    { media: '某某招投标采购信息平台' },
    { url: 'https://www.wuyezhaobiao.cn/notice/123' },
    { pageText: '发布日期：2026-12-02', publish_date: '2026-12-19' },
  ].map((item, i) => ({ url: detail + '?i=' + i, title: announcement, ...item }));
  const selected = rankSearchResults(urls, policy);
  assert.deepEqual(selected.map(r => urls.indexOf(r.row)).sort(), [0, 2, 4, 5, 6]);
  assert.equal(selected.find(r => r.row === urls[0]).date, '2026-12-16');
  assert.equal(selected.find(r => r.row === urls[2]).date, '2026-12-20');
  assert.equal(rankSearchResults([urls[1], urls[7], urls[9]], channelPolicy('采购公告', '2026-12-21')).length, 3);
});

test('空结果简报采用真实搜索和核对次数，忽略编造的库状态', async () => {
  let turn = 0;
  const result = await runRetrieval({}, {
    search: async () => ({ results: [{ url: detail, title: announcement }] }),
    open: async url => ({ url, text: '某人力公司往年服务广告' }),
    async chat() {
      if (++turn === 1) return { toolCalls: [{ id: '1', name: 'search_web', arguments: { query: '企业外包合作' } }] };
      if (turn === 2) return { toolCalls: [{ id: '2', name: 'open_page', arguments: { url: 'S1' } }] };
      return { content: '{"briefing":"本轮共搜索10次、成功打开18页。超过时效、同行广告。商机库不可用。","leads":[]}' };
    },
  });
  assert.match(result.briefing, /实际搜索 1 次/);
  assert.match(result.briefing, /已读取 1 个页面/);
  assert.match(result.briefing, /超过时效、同行广告/);
  assert.doesNotMatch(result.briefing, /10次|18页|商机库不可用/);
});

test('优先近期征集，保留招聘网站上的对外合作，避免把职位、推荐链接和结果公告当成需求', () => {
  const rows = [
    { url: 'https://job.example.cn/1', title: '人力资源供应商管理专员', pageText: '岗位职责：人才招募。负责供应商管理。' },
    { url: 'https://hr.example.cn/2', title: '用工信息', pageText: '五险一金\n相关推荐：外包供应商招募' },
    { url: 'https://example.cn/3', title: '甲公司劳务派遣中标结果公告' },
    { url: 'https://mp.weixin.qq.com/s/1', title: announcement, publish_date: '2026-11-01' },
    { url: 'https://mp.weixin.qq.com/s/2', title: announcement },
    { url: 'https://www.zhaopin.com/4', title: '甲公司生产外包供应商招募', publish_date: '2026-12-20' },
  ];
  const picks = rankSearchResults(rows, channelPolicy('近5天', '2026-12-21'));
  assert.deepEqual(picks.filter(p => p.signal === '征集').map(p => p.row), [rows[5], rows[4], rows[3]]);
  assert.ok(!picks.some(p => p.row === rows[2]));
});

test('搜索请求50条，全部入选参与排序，后排企业征集优先，摘要没有资格代替正文', async () => {
  const rows = Array.from({ length: 40 }, (_, i) => ({
    url: 'https://local.example.com/' + i, title: i < 8 ? '普工招聘 月薪五千' : '工厂动态',
  }));
  rows[20] = { url: detail, content: '导航'.repeat(70) + '现征集生产外包服务商', pageText: '甲公司正在自行招聘员工。' };
  rows[21] = { url: 'https://industry.example.org/1', title: '企业合作信息' };
  let turn = 0;
  const result = await runRetrieval({}, {
    today: '2026-12-21',
    lookup: async () => [{ address: '8.8.8.8' }],
    async search(query, count) {
      assert.equal(count, 50);
      assert.equal(query, '济南 生产外包');
      return { results: rows.slice(0, count) };
    },
    async chat(messages) {
      turn++;
      if (turn === 1) return { toolCalls: [{ id: '1', name: 'search_web', arguments: { query: '济南 生产外包' } }] };
      if (turn === 2) {
        const { results } = JSON.parse(messages.at(-1).content);
        assert.equal(results.length, 40);
        assert.equal(results[0].signal, '征集');
        assert.match(results[0].snippet, /现征集生产外包服务商/);
        assert.ok(results.some(r => r.site === 'industry.example.org'));
        assert.ok(results.some(r => r.title.includes('普工招聘')));
        return { toolCalls: [{ id: '2', name: 'open_page', arguments: { url: results[0].ref } }] };
      }
      assert.equal(JSON.parse(messages.at(-1).content).url, detail);
      return { content: JSON.stringify({ leads: [{ company: '甲公司', source_url: detail, summary: '征集生产外包服务商' }] }) };
    },
  });
  assert.equal(result.failed, undefined, result.reason);
  assert.equal(result.filtered, 1);
  assert.deepEqual(result.leads, []);
  assert.match(result.briefing, /40 个去重链接，初筛选出 40 个供核对，其中 1 个含征集信号/);
});

test('首批只有招聘广告时提示换地区，预算紧张时直接汇总，避免无效开页', async () => {
  for (const tight of [false, true]) {
    let turn = 0;
    const result = await runRetrieval({}, {
      search: async () => ({ results: [{ url: detail, title: '外包公司招聘简章' }] }),
      async chat(messages, options) {
        turn++;
        if (turn === 1) return { tokens: tight ? 41000 : 1000, toolCalls: [1, 2, 3].map(i =>
          ({ id: String(i), name: 'search_web', arguments: { query: '岗位外包' + i } })) };
        if (turn === 2 && !tight) assert.match(JSON.parse(messages.at(-1).content).hint, /换地区/);
        if (turn === 2 && tight) assert.equal(options.toolChoice, 'none');
        if (turn === 3) {
          assert.match(messages.at(-1).content, /补搜/);
          return { toolCalls: [{ id: '4', name: 'search_web', arguments: { query: '工厂劳务外包服务商征集' } }] };
        }
        return { content: '{"leads":[]}' };
      },
    });
    assert.equal(result.failed, undefined, result.reason);
    assert.deepEqual([result.searches, result.attempted, turn], tight ? [3, 0, 2] : [4, 0, 4]);
  }
});

test('搜索结果压缩后保留稳定编号，重复网址可补回正文，仍须打开真实详情页', async () => {
  let turn = 0;
  const result = await runRetrieval({}, {
    lookup: async () => [{ address: '8.8.8.8' }],
    search: async query => ({ results: query === '第一批'
      ? [{ url: detail, title: announcement, content: '导航'.repeat(180) + '征集劳务派遣服务商' }]
      : [{ url: detail + '#top', pageText: announcement }, { url: 'http://127.0.0.1/1', pageText: '不允许' }] }),
    async chat(messages) {
      turn++;
      if (turn === 1) return { toolCalls: [{ id: 'a', name: 'search_web', arguments: { query: '第一批' } }] };
      const tool = id => JSON.parse(messages.find(m => m.tool_call_id === id).content);
      if (turn === 2) {
        const first = tool('a').results[0];
        assert.equal(first.ref, 'S1');
        assert.ok(first.snippet.length <= 120);
        assert.match(first.snippet, /征集劳务派遣服务商/);
        return { toolCalls: [{ id: 'b', name: 'search_web', arguments: { query: '补充' } }] };
      }
      if (turn === 3) {
        assert.deepEqual(tool('a').results, [['S1', announcement]]);
        assert.deepEqual(tool('b').results.map(r => r.ref), ['S2']);
        return { toolCalls: ['S1', 'S2', 'S3'].map(url => ({ id: url, name: 'open_page', arguments: { url } })) };
      }
      assert.equal(tool('S1').url, detail);
      assert.equal(tool('S1').text, announcement);
      assert.match(tool('S2').error, /非公开/);
      assert.ok(tool('S3').error);
      return { content: JSON.stringify({ leads: [
        { company: '甲公司', summary: '派遣采购', source_url: detail, excerpt: announcement, confidence: 1 },
      ] }) };
    },
  });
  assert.equal(result.failed, undefined, result.reason);
  assert.equal(result.fetched, 1);
  assert.equal(shouldAutoPublish(result.leads[0]), true);
});

test('批量搜索达到上限后收回搜索工具，仍能核对早前编号并查库', async () => {
  let turn = 0, searches = 0;
  const result = await runRetrieval({}, {
    async search() { return { results: [{ url: detail + '?n=' + ++searches, title: announcement }] }; },
    open: async url => ({ url, text: announcement }),
    findExisting: async () => ({ n: 1, seen_count: 3 }),
    async chat(messages, { tools }) {
      turn++;
      const names = tools.map(t => t.function.name);
      if (turn === 1) {
        assert.ok(names.includes('search_web'));
        return { toolCalls: Array.from({ length: 11 }, (_, i) =>
          ({ id: String(i), name: 'search_web', arguments: { query: '查询' + i } })) };
      }
      assert.deepEqual(names, ['open_page', 'find_existing']);
      if (turn === 2) {
        assert.equal(JSON.parse(messages.at(-2).content).remaining, 0);
        assert.match(messages.at(-1).content, /次数已用完/);
        return { toolCalls: [{ id: 'open', name: 'open_page', arguments: { url: 'S1' } }] };
      }
      if (turn === 3) {
        assert.equal(JSON.parse(messages.at(-1).content).url, detail + '?n=1');
        return { toolCalls: [{ id: 'check', name: 'find_existing', arguments: { company: '甲公司' } }] };
      }
      assert.equal(JSON.parse(messages.at(-1).content).seen_count, 3);
      return { content: '{"leads":[]}' };
    },
  });
  assert.equal(result.failed, undefined, result.reason);
  assert.deepEqual([searches, result.searches, result.fetched, turn], [10, 10, 1, 4]);
});

test('接近预算时优先完成正文核对，汇总不重发搜索候选和长网页', async () => {
  const text = '导航'.repeat(2700) + '\n' + announcement + '\n' + '其他信息'.repeat(800) + '。受托单位：乙人力资源有限公司。';
  let turn = 0;
  const result = await runRetrieval({}, {
    search: async () => ({ results: [{ url: detail, title: '仅搜索里出现的标题' }] }),
    open: async url => ({ url, text }),
    async chat(messages, { tools, toolChoice }) {
      turn++;
      if (turn === 1) return { tokens: 42000, toolCalls: [{ id: 'a', name: 'search_web', arguments: { query: '派遣' } }] };
      assert.equal(tools.some(t => t.function.name === 'search_web'), false);
      if (turn === 2) {
        assert.equal(toolChoice, 'auto');
        return { tokens: 30000, toolCalls: [{ id: 'b', name: 'open_page', arguments: { url: 'S1' } }] };
      }
      assert.equal(toolChoice, 'none');
      assert.equal(JSON.stringify(messages).includes('仅搜索里出现的标题'), false);
      return { content: JSON.stringify({ leads: [{ company: '甲公司', summary: '派遣', source_url: detail }] }) };
    },
  });
  assert.equal(result.failed, undefined, result.reason);
  assert.equal(turn, 3);
  assert.equal(result.filtered, 1);
});

test('只有搜索结果就汇总时引导模型打开详情，不能用摘要代替正文', async () => {
  let turn = 0;
  const result = await runRetrieval({}, {
    search: async () => ({ results: [{ url: detail, content: announcement }] }),
    open: async url => ({ url, text: announcement }),
    async chat(messages) {
      turn++;
      if (turn === 1) return { toolCalls: [{ id: 'a', name: 'search_web', arguments: { query: '派遣' } }] };
      if (turn === 3) {
        assert.match(messages.at(-1).content, /仅有搜索摘要/);
        return { toolCalls: [{ id: 'b', name: 'open_page', arguments: { url: 'S1' } }] };
      }
      return { content: '{"leads":[]}' };
    },
  });
  assert.deepEqual([turn, result.fetched], [4, 1]);
});

test('18 个长页面同时到达也保留靠后的征集原文和委托信息', async () => {
  const urls = Array.from({ length: 18 }, (_, i) => ({ url: detail + '?id=' + i }));
  const result = await runWithPages({}, { urls }, {
    open: async url => ({ url, text: '前言'.repeat(4000) + '\n' + announcement + (url === urls[0].url ? '' : '。派遣单位：乙人力公司。') }),
    async chat(messages, { toolChoice }) {
      assert.equal(toolChoice, 'none');
      assert.ok(JSON.stringify(messages).length < 36000);
      for (const m of messages.slice(3, 21)) assert.ok(m.content.includes(announcement));
      assert.match(messages[4].content, /派遣单位/);
      return { content: JSON.stringify({ leads: urls.map(({ url }) =>
        ({ company: '甲公司', summary: '派遣服务', excerpt: announcement, source_url: url, confidence: 1 })) }) };
    },
  });
  assert.equal(result.failed, undefined, result.reason);
  assert.deepEqual([result.fetched, result.filtered, result.leads.length], [18, 17, 1]);
  assert.equal(shouldAutoPublish(result.leads[0]), true);
});

test('长网页只在首次阅读时发送完整内容，后续保留关键原句，入库仍核对原文', async () => {
  const url = 'https://example.org/job';
  const evidence = '甲公司公开招标劳务派遣20人，联系电话13800000000';
  const text = '公告内容'.repeat(1200) + '\n' + evidence;
  const progress = [];
  const lengths = [];
  const result = await runWithPages({}, { urls: [{ url }] }, {
    open: async () => ({ url, text }),
    onProgress: p => progress.push(p),
    findExisting: async () => ({ n: 0 }),
    async chat(messages) {
      const page = messages[3].content;
      lengths.push(page.length);
      assert.ok(page.includes(evidence));
      if (lengths.length === 1) {
        return { toolCalls: [{ id: 'lookup', name: 'find_existing', arguments: { company: '甲公司' } }] };
      }
      return { content: JSON.stringify({ leads: [{
        company: '甲公司', summary: '公开招标劳务派遣20人', excerpt: evidence, source_url: url, confidence: 0.9,
      }] }) };
    },
  });
  assert.equal(result.failed, undefined, result.reason);
  assert.ok(lengths[1] < lengths[0] / 2);
  assert.ok(progress.some(p => p.stage === '正在比对已有商机' && p.fetched === 1));
  assert.equal(result.leads[0].needs_review, false);
});

test('失败页面不重复抓取，连续重复时强制汇总已打开的来源', async () => {
  const good = 'https://example.org/job';
  const attempted = [];
  let turns = 0;
  const result = await runWithPages({}, { urls: [{ url: good }] }, {
    async open(url) {
      attempted.push(url);
      if (url === good) return { url, text: '甲公司寻找外包承办方' };
      throw new Error('socket hang up');
    },
    async chat(messages, { toolChoice }) {
      turns++;
      if (toolChoice === 'none') {
        return { content: JSON.stringify({ leads: [{ company: '甲公司', source_url: good, summary: '外包', excerpt: '甲公司寻找外包承办方' }] }) };
      }
      const url = turns === 1 ? 'https://www.example.com/job' : 'http://example.com/job';
      return { toolCalls: [{ id: String(turns), name: 'open_page', arguments: { url } }] };
    },
  });
  assert.equal(turns, 4);
  assert.deepEqual(attempted, [good, 'https://www.example.com/job']);
  assert.equal(result.leads.length, 1);
  assert.equal(result.briefing.match(/socket hang up/g).length, 1);
});

test('汇总截断时只重做一次结构化汇总，不再检索', async () => {
  for (const valid of [true, false]) {
    const choices = [];
    const result = await runWithPages({}, { urls: [{ url: 'https://example.org/a' }] }, {
      open: async () => ({ text: '公告已截止' }),
      async chat(messages, { toolChoice }) {
        choices.push(toolChoice);
        return { content: valid && toolChoice === 'none' ? '{"leads":[]}' : '{"leads":[' };
      },
    });
    assert.deepEqual(choices, ['auto', 'none']);
    assert.equal(result.fetched, 1);
    assert.equal(Boolean(result.failed), !valid);
  }
});

test('最后一轮只汇总，无法读取任何页面时仍报告核对失败', async () => {
  for (const readable of [true, false]) {
    let turns = 0;
    const result = await runRetrieval({}, {
      async open(url) {
        if (!readable) throw new Error('页面返回 403');
        return { url, text: '公告已截止' };
      },
      async chat(messages, { toolChoice }) {
        turns++;
        if (toolChoice === 'none') return { content: '{"leads":[],"briefing":"公告已截止"}' };
        return { toolCalls: [{ id: String(turns), name: 'open_page', arguments: { url: 'https://example.org/' + turns } }] };
      },
    });
    assert.equal(result.attempted, 15);
    if (readable) assert.equal(result.briefing, '公告已截止');
    else assert.equal(result.reason, '未能成功核对公开来源');
  }
});

test('不能将缺失证据、空页面、无检索或不合法的结果登记为已核对', async () => {
  const url = 'https://example.com/job';
  const answer = async () => ({ content: '{"leads":[]}' });
  assert.equal((await runRetrieval({}, { chat: answer })).failed, true);
  const blank = await runWithPages({}, { urls: [{ url }] }, { open: async () => ({ url, text: '' }), chat: answer });
  assert.deepEqual([blank.failed, blank.attempted, blank.fetched], [true, 1, 0]);
  const review = await runWithPages({}, { urls: [{ url }] }, {
    open: async () => ({ url, text: '甲公司代理招聘服务招标公告' }),
    chat: async () => ({ content: JSON.stringify({ leads: [
      { company: '甲公司', source_url: url, excerpt: '页面没有这段话', summary: '代理招聘招标', confidence: 1 },
    ] }) }),
  });
  assert.equal(shouldAutoPublish(review.leads[0]), false);
  assert.ok(parseCrmRange({ date: '2026-02-31' }).error);
  assert.equal(normalizeExtracted({ published_at: '2026-02-31' }).published_at, null);
  assert.equal(normalizeExtracted({ published_at: '2024-02-29' }).published_at, '2024-02-29');
  assert.equal(maskPhone('1234567'), '12****67');
});

test('识别服务商招募、寻源等不同语序，未来发布结果公告不会被误判为已中标', () => {
  for (const wording of ['公开招募服务商', '服务商招募公告', '服务商征集公告', '服务商寻源公告', '人力资源劳务外包服务寻源公告']) {
    const text = '甲公司生产线外包，' + wording + '，欢迎有资质的企业报名。项目评审后将发布中标结果公告。';
    const { leads } = screen(text, { opportunity_group: 'B' });
    assert.equal(leads.length, 1, text);
    assert.ok(!('opportunity_group' in leads[0]));
  }
});

test('依据本企业原文识别批量直招、扩产和新增产线，不能用其他单位人数或模型字段补足', () => {
  for (const text of [
    '甲公司扩产，直招 200 人，提供食宿。', '甲公司现招工10人。', '甲公司诚聘包装工十名。',
    '甲公司公开招聘劳务派遣人员20人，面向社会报名。', '甲公司急招操作工6人、包装工4人。',
    '甲公司扩大生产规模，欢迎应聘。', '甲公司因业务扩展，招聘技术员2人。',
    '甲公司新增产线。', '甲公司新建一条生产线。', '甲公司新增两条自动化生产线。', '甲公司新工厂正式投产。', '甲公司\n招聘简章\n一线操作工 100 名。',
  ]) assert.equal(screen(text, { opportunity_group: 'A' }).leads.length, 1, text);
  for (const text of [
    '甲公司招聘9人，月薪6000元。','甲公司招聘操作工5名，合计5名。', '甲公司招聘2人，现有员工200人。',
    '甲公司暂无扩产计划。', '甲公司没有扩产计划。','甲公司招聘3名，目前在职职工300人。', '甲公司招聘1人。乙公司扩产直招50人。','甲公司现有职工120名。',
    '甲公司招聘职位1名。月薪10万元。', '甲公司欢迎来访。\n相关推荐：甲公司招聘20人。',
  ]) assert.equal(screen(text,{ summary:'甲公司直招100人', excerpt:'甲公司扩产' }).leads.length, 0, text);
});

test('中介仅转发时可降权观察，委托代招和同行招聘仍返回零条', () => {
  for (const text of ['甲公司招工60人。', '甲公司外包服务商招募公告。']) {
    const post = '中介发布，仅转发企业需求。' + text;
    const lead = screen(post,{ excerpt:text }).leads[0];
    assert.equal(lead?.intermediary, true);
    assert.equal(shouldAutoPublish(lead), false);
    assert.equal(screen(text,{ intermediary:true }).leads[0].intermediary, true);
    assert.equal(screen('乙人力资源有限公司仅转发。' + text).leads[0].intermediary, true);
    for (const term of ['已将此次招聘外包给乙公司。', '已委托乙公司负责招聘。', '乙人力资源有限公司代招。','受托单位为乙外包公司。','招聘单位：乙劳务公司。','由乙公司承接。']) {
      assert.equal(screen(post + term).leads.length, 0, term);
    }
  }
  assert.equal(screen('乙劳务有限公司直招包装工50名。',{ company:'乙劳务有限公司' }).leads.length, 0);
  assert.equal(screen('甲公司扩产。',{},'https://example.com/search?q=a').leads.length, 0);
});

test('搜索语法按方案生成日期范围和渠道排除，保留招聘需求和联系人补查', () => {
  const plan = channelPolicy('近5天内发布，排除政府采购和招投标。', '2026-12-21');
  const query = '德州 生产线 招工 用工缺口';
  assert.equal(channelQuery(query,0),query);
  const opts = searchOptions(query,plan);
  assert.match(opts.operators,/after:2026-12-15 before:2026-12-22/);
  assert.match(opts.operators,/-site:ccgp\.gov\.cn/);
  assert.match(opts.intent,/直招/);
  assert.doesNotMatch(searchOptions('生产外包',channelPolicy('近10天内发布', '2026-12-21')).operators,/-site:|-"招标公告"/);
  assert.deepEqual(searchOptions('甲公司联系电话',plan),{});
  const picks = rankSearchResults([
    { url:'https://www.zhaopin.com/post/1',title:'工厂急聘',pageText:'甲公司招聘操作工20人。岗位职责如下' },
    { url:'https://www.zhaopin.com/post/2',title:'乙公司直招操作工1人' },
    { url:'https://www.example.com/post/3',title:'丙公司新厂投产' },
  ],plan);
  assert.deepEqual(picks.map(r=>r.signal),['批量直招','扩产投产']);
});

test('同一页面经过搜索之外的入口仍执行方案明确的日期和来源排除', () => {
  const policy=channelPolicy('近5天内发布，明确标注发布日期。排除政府采购和招投标。','2026-12-21');
  for (const [url,text] of [[detail,'发布日期：2026-12-01'],[detail,''],['https://www.ccgp.gov.cn/a','发布日期：2026-12-20']]) {
    const result=acceptRetrievedLeads([{ company:'甲公司',summary:'扩产',source_url:url,published_at:'2026-12-20' }],
      new Map([[url,{text:text+'。甲公司扩产。'}]]),policy);
    assert.equal(result.filtered,1);
  }
});

test('具名单位与园区分列且详情只列一次招聘人数时可降权核对，不能猜测单位名称或使用别家人数', () => {
  const text = '直招分拣员\n招聘人数 10人\n公司地址：临城物流园4号库甲方快递\n甲方快递直招';
  const result = screen(text,{ company:'甲方快递（临城物流园）',summary:'分拣员直招',excerpt:'招聘人数 10人' });
  assert.equal(result.leads[0]?.company, '甲方快递');
  assert.equal(result.leads[0].region, '临城物流园');
  assert.ok(!('opportunity_group' in result.leads[0]));
  assert.equal(result.leads[0].needs_review, true);
  for (const company of ['甲方快递（其他园区）','甲方快递（乙人力公司）','北城甲方快递','另一家快递']) {
    assert.equal(screen(text,{company}).leads.length,0,company);
  }
  assert.equal(screen('乙公司招聘人数15人。甲公司仅招聘2人。').leads.length,0);
  assert.equal(screen('甲公司招聘人数5人。乙公司招聘人数20人。').leads.length,0);
  assert.equal(screen('甲公司招聘人数30人。发布单位：乙劳务有限公司。').leads.length,0);
  assert.equal(screen('甲公司招聘人数30人。发布单位：乙劳务有限公司，仅转发。').leads[0]?.intermediary,true);
});

test('单岗详情人数在前时只认主职位，独立的公司直招标签不算第二家企业，单一主体跨栏也可核实', () => {
  const fields = { summary: '分拣员批量招聘', excerpt: '甲公司直招分拣员', confidence: 1 };
  const post = '- 招聘人数 20人\n物流园 公司直招\n公司介绍\n甲公司直招分拣员';
  for (const footer of ['', '\n## 该公司其他职位（3）\n乙公司招聘人数 20人', '\n相似职位\n乙公司招聘人数 20人']) {
    const lead = screen(post + footer, fields).leads[0];
    assert.ok(lead && !('opportunity_group' in lead));
    assert.equal(lead.needs_review, false);
    assert.equal(shouldAutoPublish(checkLeadEvidence(lead, post + footer)), true);
  }
  for (const text of [
    post.replace('物流园 公司直招', '乙公司直招'),
    post.replace('物流园 公司直招', '乙公司介绍'),
    post.replace('20人', '9人') + '\n推荐职位\n甲公司招聘人数 20人',
    post.replace('20人', '9人') + '\n其他岗位\n甲公司新增产线',
    '招聘人数 20人\n其他职位\n甲公司直招分拣员',
    '招聘人数 20人\n招聘人数 10人\n甲公司直招分拣员',
    post + '\n已委托乙劳务公司负责招聘', post + '\n招聘单位：乙人力资源公司',
  ]) assert.equal(screen(text, fields).leads.length, 0, text);
});

test('初筛剔除列表和明确的同行招聘标题，保留具名企业详情和转发', () => {
  const rows=[
    { url: 'https://example.org/search?wd=招聘', title:'甲公司直招包装工20名' },
    { url: 'https://example.org/notice/2', title:'乙劳务有限公司招聘操作工50人' },
    { url: 'https://example.org/notice/3', title:'中介转发 甲公司招聘操作工50人' },
    { url: 'https://example.org/notice/4', title:'甲公司正式投产',pageText:'甲食品有限公司新增生产线并正式投产。' },
  ];
  const picks=rankSearchResults(rows,channelPolicy('近5天内发布','2026-12-21'));
  assert.deepEqual(picks.map(p=>p.row),[rows[3],rows[2]]);
});

const batchProfile = { retrieve_prompt: '山东、河北近5天内发布，明确标注发布日期，查劳务外包合作、批量直招、扩产。排除政府采购、招投标、园区招商公告。' };
const batchDeps = {
  today: '2026-12-21', searchFormat: 'deepseek',
  lookup: async () => [{ address: '8.8.8.8' }],
};
const resultJson = (body, tokens = 1000) => ({ content: JSON.stringify(body), tokens });

test('低用量时按证据核对全部候选，每词超过12页也可入选，无固定45页截断且不重发历史页面', async () => {
  const seen = new Set(), queries = [], batches = [];
  const result = await runRetrieval(batchProfile, {
    ...batchDeps,
    async search(query, count, options) {
      queries.push(query);
      assert.equal(count, 50);
      assert.match(options.operators, /after:2026-12-15/);
      assert.match(options.operators, /-site:ccgp/);
      const n = queries.length;
      return { results: Array.from({ length: 16 }, (_, i) => ({
        url: 'https://example.org/news/' + n + '/' + i, publish_date:'2026-12-20',
        title: n + '-' + i, pageText: n <= 6 ? '甲公司劳务外包供应商征集公告' : '乙公司直招普工50人',
      })) };
    },
    async chat(messages, options) {
      assert.equal(options.toolChoice, 'none');
      if (!queries.length) return resultJson({
        queries: Array.from({length:16}, (_,i)=>(i < 6 ? '德州劳务外包合作' : '济南普工直招') + i),
      });
      const pages = JSON.parse(messages.at(-1).content);
      assert.ok(pages.length <= 8);
      batches.push(pages);
      for (const page of pages) {
        assert.equal(seen.has(page.title), false);
        seen.add(page.title);
      }
      return resultJson({ leads: [], discarded: pages.map(p => ({ ref:p.ref, reason:'区域不符' })) });
    },
  });
  assert.equal(result.failed, undefined, result.reason);
  assert.deepEqual([queries.length, seen.size, result.fetched, result.candidates.shortlisted], [16,256,256,256]);
  assert.equal(new Set(batches[0].map(p => p.text)).size, 1);
  const { usage } = result.candidates;
  assert.deepEqual([usage.plan.tokens, usage.review.tokens, usage.search.calls, usage.open.calls], [1000, 32000, 16, 256]);
  assert.ok(Object.values(usage).every(stage => stage.ms >= 0));
  assert.equal(usage.search.tokens, undefined);
  assert.equal(batches.flat().filter(p => p.text.includes('外包')).length, 96);
  assert.equal(result.candidates.items.filter(r => r.stage === 'model' && r.reason === '区域不符').length, 256);
  assert.equal(result.candidates.items.filter(r => r.stage === 'reserve').length, 0);
  assert.equal(result.candidates.items.filter(r => r.stage === 'screen').length, 0);
});

test('正文按实际用量提前收尾，预算不足的剩余候选标成未核对', async () => {
  let calls = 0;
  const result = await runRetrieval(batchProfile, {
    ...batchDeps,
    async search() {
      return { results: Array.from({length:12},(_,i)=>({
        url:detail+'?id='+i, pageText:'甲公司批量招工10人', publish_date:'2026-12-20',
      })) };
    },
    async chat() {
      if (++calls === 1) return resultJson({ queries:['济南外包','德州直招'] });
      return resultJson({leads:[]}, 110000);
    },
  });
  assert.equal(result.failed, undefined, result.reason);
  assert.deepEqual([calls,result.fetched,result.candidates.links],[2,8,12]);
  assert.equal(result.candidates.items.filter(r => r.stage === 'reserve' && r.reason.includes('Token')).length,4);
});

test('尾批缩减输出预算，返回截断时保留已核对商机并注明原因', async () => {
  let calls = 0;
  const outputs = [];
  const result = await runRetrieval(batchProfile, {
    ...batchDeps,
    async search() {
      return { results: Array.from({length:9},(_,i)=>({
        url:detail+'?id='+i, pageText:'甲公司直招10人', publish_date:'2026-12-20',
      })) };
    },
    async chat(messages, { maxTokens }) {
      if (++calls === 1) return resultJson({ queries:['德州直招'] });
      outputs.push(maxTokens);
      return calls === 2 ? resultJson({leads:[{ ref:'P1',company:'甲公司',summary:'直招10人' }]})
        : { content: '{"leads":[', tokens: 1000 };
    },
  });
  assert.equal(result.failed, undefined, result.reason);
  assert.equal(result.leads.length, 1);
  assert.equal(result.candidates.checked, 8);
  assert.equal(result.candidates.usage.review.tokens, 3000);
  assert.ok(outputs[0] > outputs[1]);
  assert.equal(result.candidates.items.find(i => i.stage === 'reserve').reason, '本批核对结果不完整');
});

test('只用当前批次的正文和地址，留存脱敏的初筛、打开、模型及规则排除明细', async () => {
  let turn = 0;
  const rows = [
    ['征集', '甲公司劳务外包服务商征集公告。'],
    ['直招', '招聘人数 20人\n公司介绍\n乙物流有限公司'],
    ['代招', '丙公司直招20人，已委托丁劳务公司负责招聘，电话 13912345678。'],
    ['同行', '丁劳务公司招聘操作工20人。'],
    ['招聘信息', '戊公司直招20人。'],
    ['园区招商公告', '产业园招商公告。'],
    ['企业动态', '只有项目介绍或存量产能。'],
    ['工资待遇', ''],
    ['早期信息', '己公司新增产线。'],
  ].map(([title, pageText],i)=>({ title, pageText, publish_date:i===8?'2026-12-01':'2026-12-20',
    url:i===4?'https://example.org/search?q=招聘':'https://example.org/doc/'+i+'?token=secret' }));
  const result = await runRetrieval(batchProfile, {
    ...batchDeps,
    search: async () => ({results: rows}),
    open: async () => { throw new Error('页面返回 403'); },
    async chat(messages) {
      if (++turn===1) return resultJson({ queries:['德州外包','聊城直招'] });
      const pages = JSON.parse(messages.at(-1).content);
      const ref = title => pages.find(p => p.title === title).ref;
      return resultJson({ leads: [
        {ref:ref('征集'),company:'甲公司',summary:'劳务外包',source_url:rows[2].url},
        {ref:ref('直招'),company:'乙物流有限公司',summary:'分拣员20人',confidence:1},
        {ref:ref('代招'),company:'丙公司',summary:'直招20人'},
        {ref:ref('同行'),company:'丁劳务公司',summary:'直招20人'},
        {ref:'未知',company:'庚公司',summary:'新增产线',source_url:rows[0].url},
      ], discarded: [{ref:ref('企业动态'),reason:'只有项目介绍或存量产能',excerpt:'虚构证据'}] });
    },
  });
  assert.equal(result.failed, undefined, result.reason);
  assert.ok(result.leads.every(l => !('opportunity_group' in l)));
  assert.equal(result.leads[0].source_url,rows[0].url);
  assert.equal(result.leads[1].needs_review,true);
  const { items, submitted, qualified } = result.candidates;
  assert.deepEqual([submitted, qualified], [5,2]);
  assert.deepEqual(['rule','open','screen','model'].map(s=>items.filter(r=>r.stage===s).length),[3,1,3,1]);
  assert.match(items.find(r=>r.company==='丙公司').excerpt,/已委托/);
  assert.doesNotMatch(JSON.stringify(items),/虚构证据|13912345678|secret/);
});

test('单一企业署名在后，核实原文后可发布，否定句、无关采购及借用别家人数无效', () => {
  const excerpt='本月新增两条生产线';
  const fields={excerpt,summary:'新增产线'};
  const lead=screen(excerpt+'。\n甲公司',fields).leads[0];
  assert.equal(lead?.needs_review,false);
  assert.ok(!('opportunity_group' in lead));
  for (const text of ['取消'+excerpt+'。甲公司','乙公司'+excerpt+'。甲公司','甲公司公开征集办公用品供应商。','仅新增生产设备。甲公司']) {
    assert.equal(screen(text,fields).leads.length,0,text);
  }
});

test('主职位唯一且企业署名明确时，公司介绍内的泛称不挤掉直招，委托与第二雇主仍拦截', () => {
  const fields = {company:'甲金属科技有限公司',summary:'直招操作工',excerpt:'招聘人数 10人'};
  const heading = '操作工-甲金属科技有限公司招聘信息_本地人才网\n';
  const job = '招聘职位\n普工/技工\n学历要求\n不限\n招聘人数\n10人\n工作经验\n不限\n公司地址\n工业园区\n';
  const bio = '公司介绍\n甲金属科技有限公司主营零件。公司产品销往全国。公司依托加工设备，与多家咨询公司合作。';
  const tail = '\n公司其他职位\n乙公司招聘人数 50人\n相似职位\n丙公司直招20人';
  for (const page of [job + bio, job + bio + tail, heading + job + '公司介绍\n目前，公司旗下的物流业务扩大，与多家咨询公司合作。' + tail]) {
    const result = screen(page,fields);
    assert.equal(result.leads.length,1,page);
    assert.equal(result.leads[0].needs_review,false);
  }
  for (const page of [
    job + bio + '\n本次招聘已委托乙人力资源公司。',
    job + bio + '\n派遣单位：乙劳务公司。',
    job + bio + '\n发布单位：乙人力资源公司。',
    '乙公司直招\n' + job + bio,
    job + '公司介绍\n乙公司主营机械制造，客户为甲金属科技有限公司。',
    heading + job + '公司介绍\n乙集团主营机械制造。',
    job.replace('10人','9人') + bio + tail, job + job + bio, job + tail + bio,
  ]) assert.equal(screen(page,fields).leads.length,0,page);
});

test('旧方案的优先站点、必访入口与生成的域名不影响自由搜索，保留排除条件并合并同义检索词', async () => {
  const queries = [];
  const profile = { retrieve_prompt: batchProfile.retrieve_prompt + ' 优先渠道：企业官网、微信公众号和商会。BOSS直聘、58同城、智联等仅在搜索结果能免登录打开详情页时采用。' };
  const result = await runRetrieval({ ...profile, sources_json: JSON.stringify({ urls: [{url: 'https://example.org/legacy'}] }) }, {
    ...batchDeps,
    async chat(messages) {
      assert.doesNotMatch(JSON.stringify(messages), /优先渠道|公众号|BOSS直聘|example.org|[AB]\s*组/);
      return resultJson({ queries: ['site:mp.weixin.qq.com 德州 直招','德州直招','济南 企业官网 扩产','河北 招投标','德州 产业园招商','国企采购','政府采购','临邑中聚'] });
    },
    async open() { throw new Error('不应读取旧入口'); },
    async search(q, optionsCount, options) {
      queries.push(q);
      assert.match(options.operators, /-site:ccgp/);
      assert.match(options.operators, /after:2026-12-15/);
      assert.doesNotMatch(options.intent, /公众号|官网|商协会/);
      return {results: []};
    },
  });
  assert.equal(result.failed, undefined, result.reason);
  assert.deepEqual(queries, ['德州 直招','济南 扩产']);
  assert.equal(result.attempted, 0);
});

test('弱相关页不占正文预算，名录和无关公示在初筛说明原因', async () => {
  const result = await runRetrieval(batchProfile, {
    ...batchDeps,
    async chat() { return resultJson({ queries: ['德州 招工'] }); },
    async search() { return { results: ['包装印刷企业名录','Retainer packing defense','环境影响评价文件批复']
      .map((title,i) => ({ title, url: detail+'?id='+i, pageText:title })) }; },
  });
  assert.equal(result.failed, undefined, result.reason);
  assert.equal(result.fetched, 0);
  assert.equal(result.candidates.items.filter(i => i.stage === 'screen').length, 2);
  assert.equal(result.candidates.items.find(i => i.stage === 'reserve').reason, '缺少相关需求信号');
  assert.equal(result.candidates.usage.review, undefined);
});

test('服务商入库与用工合作只认开放需求，明确委托、同行代招、截止及列表页仍排除', () => {
  for (const text of ['甲公司现需劳务外包服务。','甲公司诚寻长期劳务合作伙伴。','甲公司本月有用工需求，欢迎人力资源机构对接。','甲公司招聘外包供应商入库报名。']) {
    assert.equal(screen(text).leads.length,1,text);
    for (const veto of ['已委托乙人力公司负责招聘','招聘单位：乙人力资源公司','乙劳务公司代招','已确定承办方','报名已截止']) {
      assert.equal(screen(text+veto).leads.length,0,veto);
    }
    assert.equal(screen(text,{},'https://example.org/list.html').leads.length,0);
  }
  for (const text of ['甲公司向客户提供人力资源服务。','甲公司不再征集人力资源合作机构。','甲公司举行供需对接会，欢迎人力资源机构对接。']) {
    assert.equal(screen(text).leads.length,0,text);
  }
});

test('按每批实耗自动收缩核对页数，长正文优先保留预算，剩余候选有可追溯原因', async () => {
  for (const size of [80,2300]) {
    let spent=0;
    const run=await runRetrieval(batchProfile, {
      ...batchDeps,
      async search(q) {
        return {results:Array.from({length:12},(_,i)=>({url:detail+'?id='+encodeURIComponent(q)+i,
          title:'某厂用工',pageText:'甲公司招工20人。'+q+i+'文'.repeat(size),publish_date:'2026-12-20'}))};
      },
      async chat(messages,{maxTokens}) {
        if (!spent) {
          spent=1500;
          return resultJson({queries:Array.from({length:10},(_,i)=>'招工'+i)},spent);
        }
        const pages=JSON.parse(messages.at(-1).content);
        const cost=2400+pages.length*(size===80?900:1800);
        spent+=cost;
        assert.ok(spent<=120000 && maxTokens<=5200);
        return resultJson({leads:[]},cost);
      },
    });
    assert.equal(run.failed,undefined,run.reason);
    assert.ok(run.fetched>45 && run.fetched<120,run.fetched);
    assert.ok(size===80?run.fetched>=80:run.fetched<65,run.fetched);
    assert.equal(run.candidates.items.filter(i=>i.stage==='reserve' && i.reason.includes('Token')).length,120-run.fetched);
  }
});

test('标讯平台、已成交仍被排除，摘要征集与大会报道不触发定向补搜', async () => {
  const policy=channelPolicy(batchProfile.retrieve_prompt,batchDeps.today);
  const body='甲公司公开征集劳务派遣合作机构。';
  for (const host of ['www.ygbid.com','www.zchyzb.com','www.zhongcaigou.com','ztgxzb.cn','www.yantai.ygcgfw.com','zc.sdtdfz.com']) {
    const url='https://'+host+'/news/555.html';
    const checked=acceptRetrievedLeads([{company:'甲公司',summary:'劳务派遣',source_url:url}],
      new Map([[url,{text:body,date:batchDeps.today}]]),policy);
    assert.equal(checked.leads.length,0,host);
    assert.match(checked.rejected[0],/渠道/);
  }
  for (const fact of ['候选成交供应商公示','成交候选供应商公示','单一来源公示','评标结果公示']) {
    assert.equal(screen(body+fact).leads.length,0,fact);
  }
  let searches=0;
  const result=await runRetrieval({retrieve_prompt:batchProfile.retrieve_prompt+' 优先企业官网、公众号和商会。'}, {
    ...batchDeps, async search() {
      searches++;
      return {results:[{url:detail+'?qno='+searches,title:body,pageText:'只有会议介绍。',publish_date:batchDeps.today}]};
    },
    async chat(){return resultJson(searches ? {leads:[]} : {queries:['德州 用工需求']});},
  });
  assert.equal(result.searches,1,result.reason);
});

test('同一扩产报道的用工标签变化不重复新增，不合并其他企业需求或不同日期的另一篇报道', async () => {
  const { duplicateDemand } = await import('../src/crm/leads.js');
  const original={opportunity_group:'B',demand_type:'企业扩产/新产线投产（潜在用工需求）',source_url_key:detail,
    published_at:new Date('2026-12-20T00:00:00Z'), excerpt:'二期产线投产以来，工厂储能电池订单增长，正加速生产，计划明年初全面达产并完成新车间改造。'};
  const changed={...original,opportunity_group:undefined,published_at:'2026-12-20',demand_type:'扩能改造/新车间建设（潜在用工）'};
  assert.equal(duplicateDemand([original],changed),original);
  const copy={...changed,source_url_key:detail+'?reprint=1'};
  assert.equal(duplicateDemand([original],copy),original);
  for(const patch of [{demand_type:'企业批量直招'}, {published_at:'2026-12-21'}, {excerpt:'另一个生产车间即将正式投产。'}]){
    assert.equal(duplicateDemand([original],{...copy,...patch}),undefined);
  }
});

test('同一来源同日扩产报道的长短摘录合并，项目、日期、来源或业务不同则保留', async () => {
  const { duplicateDemand } = await import('../src/crm/leads.js');
  const original = { source_url_key: detail, published_at: '2026-12-21', demand_type: '企业扩产/新增产能',
    excerpt: '12月18日，甲集团3万吨/年电子材料项目启动施工。……该项目是产业集群的重要支撑项目，是在现有产能基础上的扩容工程……项目计划于2027年7月投产。' };
  const shorter = { ...original, demand_type: '潜在用工（扩产投产）',
    excerpt: '12月18日，甲集团3万吨/年电子材料项目启动施工。……是在现有产能基础上的扩容工程……项目计划于2027年7月投产。' };
  assert.equal(duplicateDemand([original], shorter), original);
  assert.equal(duplicateDemand([shorter], original), shorter);
  for (const patch of [
    {source_url_key: detail + '?different=1'}, {published_at:'2026-12-20'}, {demand_type:'企业批量直招'},
    {excerpt:shorter.excerpt.replace('电子材料','塑料制品')}, {excerpt:shorter.excerpt.replace('7月','9月')},
    {excerpt:shorter.excerpt.split('……').reverse().join('……')}, {excerpt:'项目计划于2027年7月投产。'},
  ]) assert.equal(duplicateDemand([original], {...shorter, ...patch}), undefined);
});

test('企业直招只按本次明确人数排除，招聘规模范围跨十、未知和未披露均允许发布', () => {
  const evaluate = text => screen(text, { summary:'招聘操作工', excerpt:text, confidence:1 });
  for (const text of [
    '甲公司招聘操作工5人', '甲公司招聘人数不足10人', '甲公司招聘装卸工，5人',
    '甲公司现有员工500人 现招聘3名分拣员', '甲公司招5人 5人已报名', '甲公司急聘1-5名', '甲公司招九人', '甲公司招聘人数：9',
    '甲公司招聘操作工9人 工作经验不限', '甲公司招聘5名包装工。招聘人数：5人',
    '甲公司员工规模500人。招聘操作工2人。', '甲公司招聘人数 3人。已有100人投递简历。',
    '甲公司招聘包装工5名，质检员4名，合计9名。',
  ]) {
    const r = evaluate(text);
    assert.equal(r.leads.length, 0, text);
    assert.match(r.rejected[0], /明确少于10人/, text);
  }
  for (const text of [
    '甲公司招聘操作工', '甲公司招工若干人', '甲公司诚聘包装工5-15人', '甲公司招聘人数不限',
    '甲公司招聘分拣员，现有员工300-499人。', '甲公司招聘装卸工，已有200人投递。',
    '甲公司招聘操作工5人，另招包装工若干人。',
  ]) {
    const lead = evaluate(text).leads[0];
    assert.equal(lead?.needs_review, false, text);
    assert.equal(shouldAutoPublish(checkLeadEvidence(lead,text)), true, text);
    assert.ok(!lead.priority.factors.some(f=>f.label.includes('至少')), text);
  }
  for (const text of ['甲公司招20人', '甲公司招聘10-50人', '甲公司招聘包装工6人、操作工5人', '甲公司诚聘包装工十名']) {
    assert.ok(evaluate(text).leads[0]?.priority.factors.some(f=>f.label==='招聘至少10人'), text);
  }
  assert.equal(evaluate('甲公司扩产，招聘操作工2人').leads[0]?.priority.factors.some(f=>f.label.includes('扩产')),true);
  assert.equal(evaluate('甲公司员工300人，月薪5000元。').leads.length, 0);
  assert.equal(evaluate('甲公司现招分拣员，已交由乙劳务公司负责招聘。').leads.length, 0);
  assert.equal(screen('乙劳务公司招20人', {company:'乙劳务公司',summary:'招聘工人'}).leads.length,0);
});

test('初筛保留人数不明的招聘，按预计价值排序，模型无法更改服务端评分', async () => {
  const policy = channelPolicy(batchProfile.retrieve_prompt, batchDeps.today);
  const rows = ['甲公司招工1至3人','甲公司招聘人数不限','德州甲食品有限公司招聘操作工60人','德州甲食品有限公司招聘操作工8人，公司规模500人']
    .map((pageText,i)=>({pageText,title:'食品招聘',url:detail+'?p='+i,publish_date:'2026-12-20'}));
  const reasons=[];
  const ranked = rankSearchResults(rows,policy,(_,reason)=>reasons.push(reason));
  assert.deepEqual(ranked.map(r=>r.row),[rows[2],rows[1]]);
  assert.deepEqual(reasons,['本次招聘1–3人，明确少于10人','本次招聘8人，明确少于10人']);
  const excerpt='德州甲食品有限公司招聘操作工60人';
  const fields={company:'德州甲食品有限公司', summary:'招聘操作工',excerpt, priority:{score:1}};
  assert.equal(screen(excerpt, fields).leads[0].priority.score, 95);
  assert.equal(screen('中介转发。'+excerpt, fields).leads[0].priority.score, 60);
  assert.equal(screen(excerpt+'。已委托乙公司负责招聘。',fields).leads.length,0);
  assert.equal(screen(excerpt,fields,'https://www.zhaopin.com/zhaopin/abcdef').leads.length,0);
});

test('核对前合并转载，跨次仅复用同规则未变化的正文，日期按上海时区展示', async () => {
  const base = '德州甲食品有限公司招聘操作工若干名。' + '岗位要求身体健康。'.repeat(25);
  const run = async (body, previous, profile = batchProfile) => {
    let n=0;
    return runRetrieval(profile,{
      ...batchDeps, previousReviews: async () => new Map(Object.entries(previous || {})),
      async search() {
        return {results: [1,2].map(i=>({title:'岗位'+i,url:detail+'?n='+i,pageText:body,publish_date:'2026-12-15T16:00:00Z'}))};
      },
      async chat(messages) {
        if (!n++) return resultJson({queries:['德州招聘']});
        const input=JSON.parse(messages.at(-1).content);
        assert.equal(input.length,1);
        return resultJson({leads:[],discarded:[{ref:input[0].ref,reason:'区域不符'}]});
      },
    });
  };
  const first=await run(base);
  assert.equal(first.failed,undefined,first.reason);
  assert.deepEqual([first.candidates.checked,first.candidates.reused],[1,1]);
  assert.equal(first.candidates.items[0].date,'2026-12-16');
  assert.doesNotMatch(JSON.stringify(first.reviewCache),/岗位要求|example\.com/);
  const cached=await run(base,first.reviewCache);
  assert.equal(cached.candidates.checked,0);
  assert.equal(cached.candidates.items.filter(i=>i.reason.includes('复用近期')).length,1);
  assert.equal((await run(base+'新岗位',first.reviewCache)).candidates.checked,1);
  assert.equal((await run(base,first.reviewCache,{retrieve_prompt:batchProfile.retrieve_prompt+'仅查河北'})).candidates.checked,1);
});

test('正文压缩保留关键证据，全文末尾的委托关系仍在入库前否决',async()=>{
  const raw='德州甲食品有限公司招聘包装工50人。'+'岗位描述。'.repeat(1200)+'本次招聘已委托乙人力资源公司。';
  let calls=0;
  const result=await runRetrieval(batchProfile,{
    ...batchDeps,
    search:async()=>({results:[{url:detail,pageText:raw,publish_date:'2026-12-20'}]}),
    async chat(messages){
      if(!calls++)return resultJson({queries:['德州招聘']});
      const [page]=JSON.parse(messages.at(-1).content);
      assert.ok(page.text.length<=1400);
      assert.match(page.text,/已委托/);
      return resultJson({leads:[{ref:page.ref,company:'德州甲食品有限公司',summary:'直招50人'}]});
    },
  });
  assert.equal(result.failed,undefined,result.reason);
  assert.equal(result.leads.length,0);
  assert.match(result.rejected[0],/承办/);
});

test('同一企业招聘表按人数列合计，部分岗位人数不明保留，摘要不能把明确少于十人的招聘送审', () => {
  const evaluate = (v, summary='招聘工人') => screen(
    '甲公司面向社会公开招聘，具体如下：\n| 岗位 | 招聘人数（人） | 要求 |\n| --- | --- | --- |\n| 操作工 | 4 | 应届 |\n| 维修工 | '+v+' | 应届 |',
    {summary});
  assert.match(evaluate('1').rejected[0], /招聘5人，明确少于10人/);
  assert.ok(evaluate('6').leads[0].priority.factors.some(f=>f.label==='招聘至少10人'));
  for (const v of ['若干','待定','5-15','']) assert.equal(evaluate(v).leads[0]?.needs_review,false,v);
  assert.match(screen('甲公司现面向社会公开招聘，具体如下：', {summary:'甲公司公开招聘操作工4人（应届）、维修工1人（应届），合计5人。'}).rejected[0],/摘要写明合计/);
  assert.equal(screen('甲公司现面向社会公开招聘，具体如下：', {summary:'甲公司公开招聘，未披露人数'}).leads.length,1);
  assert.equal(screen('甲公司因扩产招聘操作工4人、维修工1人。', {summary:'甲公司招聘合计5人'}).leads.length,1);
});

test('核实企业名称和当前扩产，保留独立新需求，不把员工规模当作招聘规模', () => {
  const evaluate = text => screen(text, {summary:'扩产',excerpt:text,published_at:'2026-12-21'});
  assert.match(evaluate('甲公司2024年扩产，自主研发设备。').rejected[0],/往年扩产/);
  assert.ok(evaluate('甲公司2024年扩产，今年新增两条生产线。').leads.length);
  assert.ok(evaluate('甲公司2024年扩产。甲公司招聘包装工。').leads.length);
  assert.ok(evaluate('甲公司2026年扩产。').leads.length);
  assert.match(screen('公司名称：实体厂家。招聘包装工10人。',{company:'实体厂家',summary:'招工'}).rejected[0], /单位仅为泛称/);
  const job = screen('甲公司招聘普工 民营 100-499人。',{summary:'招聘普工'}).leads[0];
  assert.equal(job.needs_review, false);
  assert.ok(!job.priority.factors.some(f=>f.label.includes('至少')));
});

test('仅合并同日同公司完整双标题一致的项目转载，核对前忽略署名行，保留新的岗位和日期',async()=>{
  const {duplicateDemand}=await import('../src/crm/leads.js');
  const {reviewIndex}=await import('../src/crm/review.js');
  const title='甲企业储能超级工厂二期产线冲刺交付\n电芯产线被海外订单追着跑';
  const report='工业园区内甲制造有限公司正在加速生产，实际年产量有望翻倍。'.repeat(5);
  const a={demand_type:'新增产线',excerpt:title+'\n'+report,published_at:'2026-12-20',source_url_key:detail};
  const b={...a,demand_type:'扩产/投产',excerpt:title,source_url_key:detail+'?other=1'};
  assert.equal(duplicateDemand([a],b),a);
  for (const patch of [{published_at:'2026-12-21'},{excerpt:title+'追加'},{demand_type:'招聘操作工'}]) {
    assert.equal(duplicateDemand([a],{...b,...patch}),undefined);
  }
  const inspect=reviewIndex({prompt:'扩产',model:'test'});
  const page={title,date:a.published_at,text:a.excerpt,url:detail};
  assert.equal(inspect(page),'');
  const copy={...page,url:b.source_url_key,text:title+'\n□本报见习记者 张某\n'+report};
  assert.match(inspect(copy),/合并核对/);
  assert.equal(inspect({...copy,text:copy.text+'招聘工人20人'}),'');
  assert.equal(inspect({...copy,date:'2026-12-21'}),'');
});

test('扩产按项目识别跨站和跨日转载，同公司不同产品、产能、期数或地点不误并',async()=>{
  const {duplicateDemand}=await import('../src/crm/leads.js');
  const a={company:'甲集团',demand_type:'扩产/新项目投产（潜在用工）',summary:'甲集团3万吨/年电子级氢氟酸项目启动施工、阳信高端电子化学品项目一期中交',
    source_url_key:detail,excerpt:'12月18日，滨城区，甲集团3万吨/年电子级氢氟酸项目启动施工。',published_at:'2026-12-20'};
  const b={company:'甲集团',demand_type:'扩产',summary:'年产30000吨电子级氢氟酸项目即将投产',source_url_key:detail+'?b',published_at:'2026-12-21'};
  assert.equal(duplicateDemand([a],b),a);
  for (const patch of [{company:'乙集团'}, {summary:'3万吨/年电子级盐酸项目'}, {summary:'年产5万吨电子级氢氟酸项目'},
    {demand_type:'企业招聘',summary:'招聘装卸工10人'}]){
    assert.equal(duplicateDemand([a],{...b,...patch}),undefined);
  }
  const unit={...a,summary:'一厂3万吨/年电子级氢氟酸项目一期投产',demand_type:'扩产',phone_key:'1234'};
  for(const summary of ['二厂3万吨/年电子级氢氟酸项目一期投产','一厂3万吨/年电子级氢氟酸项目二期投产','一厂2万吨/年电子级氢氟酸项目一期投产','太阳能电池项目即将投产']) {
    assert.equal(duplicateDemand([unit],{...unit,summary}),undefined,summary);
  }
  assert.equal(duplicateDemand([{...a,summary:'新能源电池项目投产'}], {...b,summary:'新能源电池项目开工'})?.company,'甲集团');
  assert.equal(duplicateDemand([{...a,demand_type:'扩产',summary:'公司扩大生产规模'}], {...b,summary:'新建产线投产'}),undefined);
});

test('同日同岗位转载可去重，不因同一网址、相同分类或电话误并不同岗位及批次',async()=>{
  const {duplicateDemand}=await import('../src/crm/leads.js');
  const a={company:'甲集团',demand_type:'企业批量直招',summary:'车间打包工10人',phone_key:'1234',source_url_key:detail,published_at:'2026-12-20'};
  assert.equal(duplicateDemand([a],{...a,demand_type:'企业直招',summary:'招聘打包工10人'}),a);
  assert.equal(duplicateDemand([a],{...a,summary:'招司机10人'}),undefined);
  assert.equal(duplicateDemand([a],{...a,summary:'车间打包工25人'}),undefined);
  assert.equal(duplicateDemand([a],{...a,source_url_key:detail+'?new',published_at:'2026-12-22'}),undefined);
});

test('来源按页面去重，主链接兼容旧记录，优先使用搜索返回的媒体名称，拒绝不安全地址',async()=>{
  const {sourcePages}=await import('../src/crm/sources.js');
  const list=sourcePages({source_url:detail},[
    {source_url_key:detail+'#part',site_name:'测试日报'},
    {source_url_key:detail+'?two',source_note:'第二页'},
    {source_url_key:'https://user:pass@fake.example/news'},
    {source_url_key:'javascript:alert(1)'},
  ]);
  assert.deepEqual(list,[{site:'测试日报',url:detail},{site:'example.com',url:detail+'?two',note:'第二页'}]);
});

test('按岗位原文纠正省级地区，是否能直接看到联系电话不影响评分或无电话直招的发布', async () => {
  const {leadPriority}=await import('../src/crm/priority.js');
  const {hiringFacts}=await import('../src/crm/hiring.js');
  for (const [company,address,expected] of [
    ['山东鼎乾盛智能装备有限公司','德州齐河县',75],
    ['山东惠宇汽车零部件有限公司','滨州惠民县',65],
  ]) {
    const excerpt='工作地址\n'+address+company;
    const job='企业招聘车间普工\n职位描述\n负责生产装配和包装\n'+excerpt;
    for (const size of ['民营 100-499人','公司规模500人','员工人数：800人','已投简历 65人','人员规模 1000人以上']) {
      const body=job+'\n'+size+'\n点击登录后查看电话';
      const lead=screen(body,{company,region:'山东省',excerpt,summary:'招聘普工，人数未披露',phone:'登录后查看'}).leads[0];
      assert.ok(lead,body);
      assert.equal(lead.phone,'');
      assert.equal(lead.priority.score,expected,body);
      assert.match(lead.region,/齐河|惠民/);
      assert.equal(shouldAutoPublish(checkLeadEvidence(lead,body)),true);
      const score=leadPriority({...lead,phone:'13912345678',wechat:'online'}, {text:body,facts:hiringFacts(body),source:body+' 13912345678 online'});
      assert.equal(score.score,expected);
      assert.ok(!score.factors.some(f=>/联系/.test(f.label)));
    }
  }
});

test('栏目人数优先排除小额直招，已暂停、其他公司电话和人数冲突不能自动入共域', () => {
  const body='甲公司招聘普工\n已投简历\n5人\n招聘人数\n6人\n工作地址\n德州齐河\n可能感兴趣的职位\n乙公司招聘55人';
  const fields={summary:'直招普工',excerpt:'甲公司招聘普工'};
  assert.match(screen(body,fields).rejected[0], /6人.*少于10人/);
  assert.match(screen('甲公司招聘普工15人\n该职位已暂停招聘',fields).rejected[0],/暂停/);
  const conflict=screen('甲公司招聘普工20人',{...fields,summary:'直招普工10人'}).leads[0];
  assert.ok(conflict.review_reasons.some(r=>r.includes('人数存在冲突')));
  const original=screen('甲公司招聘普工20人',fields).leads[0];
  const phone=checkLeadEvidence({...original,phone:'13812345678',phone_key:'13812345678'},'甲公司招聘普工20人\n乙公司招聘操作工15人 13812345678');
  assert.ok(phone.review_reasons.some(r=>r.includes('联系人')));
  assert.equal(shouldAutoPublish(phone),false);
});

test('复核使用当前详情和已核实日期，失效、旧闻、招标渠道和历史泛称留在待审',async()=>{
  const {reassessLead}=await import('../src/crm/recheck.js');
  const lead={id:42,company:'甲公司',summary:'企业招聘普工，人数未披露',demand_type:'企业直招',region:'山东省',excerpt:'工作地址\n德州齐河县甲公司',source_url:detail,published_at:'2026-12-21',confidence:'0.8'};
  const policy=channelPolicy('近5天内发布。明确标注发布日期。不检索政府采购网、招投标公告平台。','2026-12-22');
  const verify=(text,patch={})=>reassessLead({...lead,...patch},[{id:42,url:detail,text}],policy);
  const body='甲公司招聘普工。\n工作地址\n德州齐河县甲公司';
  assert.equal(verify(body).status,'pool');
  assert.equal(verify(body).priority_json.score,75);
  const missing=verify('404 页面不存在');
  assert.equal(missing.status,'review');
  assert.equal(missing.priority_json.score,75);
  assert.match(missing.review_json.reasons.join(),/已失效/);
  assert.equal(verify('政府采购公告\n'+body).review_json.blocked,true);
  assert.equal(verify('甲公司2024年扩产。',{excerpt:'甲公司2024年扩产。',summary:'2024年扩产'}).review_json.blocked,true);
  assert.equal(verify('实体厂家招聘包装工20人',{company:'实体厂家'}).review_json.blocked,true);
  assert.equal(verify(body,{confidence:'0.65'}).status,'review');
  assert.equal(verify(body,{intermediary:1}).status,'review');
});

test('相同岗位标题不累加，不同车间的同类岗位各算一次，联系占位符不影响直招核验',async()=>{
  const {hiringFacts}=await import('../src/crm/hiring.js');
  const {demandRegion}=await import('../src/crm/priority.js');
  assert.equal(hiringFacts('甲公司本月入职叉车6名\n招工说明\n这几天入职叉车6名，车间辅助工150名').exact,156);
  assert.equal(hiringFacts('甲公司招聘一车间操作工：6人、二车间操作工：6人').exact,12);
  assert.equal(demandRegion({region:'滨州',excerpt:'公司地址：滨州惠民县'}, '工作地点：德州齐河县'), '德州齐河县');
  const text='甲公司招聘普工若干人';
  const lead=screen(text,{summary:text,excerpt:text,phone:'待补全',wechat:'聊一聊',confidence:0.8}).leads[0];
  assert.equal(shouldAutoPublish(checkLeadEvidence(lead,text)),true);
  assert.equal(shouldAutoPublish(checkLeadEvidence({...lead,phone:'13812345678',phone_key:'13812345678'},text+'\n乙公司直招 13812345678')),false);
});

test('多行岗位表可重建同一单位摘录，另一来源有委托关系仍拦截',async()=>{
  const {reassessLead}=await import('../src/crm/recheck.js');
  const policy=channelPolicy('近5天内发布。明确标注发布日期。','2026-12-22');
  const lead={id:7,company:'甲公司',summary:'招聘氩弧焊工10人',region:'河北省',excerpt:'旧排版',source_url:detail,published_at:'2026-12-21',confidence:0.85};
  const text='招聘职位详情\n氩弧焊工\n公司名称：甲公司\n职位性质：全职\n工作地点：沧州市\n学历：中专\n月薪：面议\n人数：10人\n经验：三年\n性别：不限\n岗位职责\n焊接小件\n由公司老师傅带教。';
  const pages=[{id:7,url:detail,text}];
  const fresh=reassessLead(lead,pages,policy);
  assert.equal(fresh.status,'pool');
  assert.equal(fresh.priority_json.score,75);
  assert.ok(text.includes(fresh.excerpt));
  const url=detail+'?copy=2';
  lead.pages=[{url}];
  assert.throws(()=>reassessLead(lead,pages,policy),/缺少待审来源/);
  pages.push({id:7,url,text:'甲公司招聘氩弧焊工10人，已委托乙人力资源有限公司负责招聘。'});
  assert.equal(reassessLead(lead,pages,policy).review_json.blocked,true);
});

const siteJob = '工作地区：深州赵八庄工业区\n招聘职位：来电详询\n联系电话：登录后查看\n微信号码：\n公司名称：实体厂家\n公司福利：包吃、包住\n月薪待遇：8000元-12000元\n招聘人数：10人';
const siteFields = { company:'实体厂家', region:'河北省', summary:'深州赵八庄工业区招聘包装工10人', excerpt:siteJob, confidence:1, demand_type:'企业直招' };
const siteTitle = '深州赵八庄工业区（厂名待核实）';

test('单位为泛称时用同一详情的工作地点作待审标题，保留原文，不能获得具名企业加分',async()=>{
  const {duplicateDemand}=await import('../src/crm/leads.js');
  for (const company of ['实体厂家','深州赵八庄工业区']) {
    const lead=screen(siteJob,{...siteFields,company}).leads[0];
    assert.equal(lead.company,siteTitle);
    assert.equal(lead.company_key,normalizeCompany(siteTitle));
    assert.equal(lead.region,'河北省深州赵八庄工业区');
    assert.equal(lead.excerpt,siteJob);
    assert.ok(!lead.priority.factors.some(f=>/具名企业|明确企业直招/.test(f.label)));
    const checked=checkLeadEvidence(lead,siteJob);
    assert.equal(shouldAutoPublish(checked),false);
    assert.equal(checked.review_reasons.length,1);
    assert.match(checked.review_reasons[0],/实体厂家.*工作地点/);
    assert.equal(duplicateDemand([lead],lead),lead);
    assert.equal(duplicateDemand([lead],{...lead,source_url_key:detail+'?other=1'}),undefined);
  }
  const named='甲机械有限公司';
  const body=siteJob.replace('实体厂家',named);
  assert.equal(screen(body,{...siteFields,company:named,excerpt:body}).leads[0]?.company,named);
});

test('泛称不能套用摘要或推荐里的地点，不豁免少于十人、同行、已委托和列表页规则',()=>{
  for(const text of [
    siteJob.replace('深州赵八庄工业区','河北省'), siteJob.replace('深州赵八庄工业区','附近工业区'),
    siteJob.replace('工作地区','面试地址'), siteJob.replace('工作地区','公司地址')+'\n相似职位\n工作地点：深州赵八庄工业区',
    siteJob+'\n工作地点：甲乙工业园', siteJob+'\n公司名称：乙公司',
    siteJob.replace('10人','6人'), siteJob+'\n已委托乙劳务公司负责招聘',
    siteJob+'\n发布单位：乙人力资源有限公司', siteJob+'\n该职位已暂停招聘',
    siteJob.replace('招聘人数：10人',''),
  ]) assert.equal(screen(text,siteFields).leads.length,0,text);
  assert.equal(screen(siteJob,siteFields,'https://example.com/list.html').leads.length,0);
  const another=siteJob.replace('深州赵八庄工业区','临邑东城产业园').replace('工作地区：','工作地址\n').replace('实体厂家','本地工厂');
  const item=screen(another,{...siteFields,region:'山东省',company:'本地工厂',excerpt:another}).leads[0];
  assert.equal(item.company,'临邑东城产业园（厂名待核实）');
});

test('历史摘录能修正泛称标题但不能代替重新读取来源，保留低置信度和访问限制',async()=>{
  const {reassessLead}=await import('../src/crm/recheck.js');
  const row={...siteFields,id:52,confidence:'0.60',published_at:'2026-12-20',source_url:detail};
  const rules=channelPolicy('近5天内发布。明确标注发布日期。不检索政府采购网、招投标公告平台。','2026-12-22');
  const pages=[{id:52,url:detail,error:'robots'}];
  const update=reassessLead(row,pages,rules);
  assert.equal(update.company,siteTitle);
  assert.equal(update.status,'review');
  assert.equal(update.review_json.blocked,false);
  assert.match(update.review_json.reasons.join(),/限制自动访问.*实际用工单位.*0\.60/);
  assert.ok(update.priority_json.estimated);
  assert.equal(update.priority_json.score,30);
  assert.equal(reassessLead({...row,...update},pages,rules).region,update.region);
  const changed={...row,excerpt:siteJob.replace('10人','5人')};
  assert.equal(reassessLead(changed,pages,rules).review_json.blocked,true);
});
