// 招聘证据按同一企业、本次公告归集。未知人数与明确少于十人必须分开。
const NUM = '(?:\\d{1,5}|[一二三四五六七八九两十百千]+)';
const COUNT = new RegExp('(?<![\\d.])(' + NUM + ')(?:[人名]?(?:至|到|[-—–~～])(' + NUM + '))?(余|多|左右|以上|以下|以内|\\+)?(?:人(?!民币|次|工(?!作)|力|浏览|投递|报名)|名|位)(以上|以下|以内|左右)?', 'g');
const RECRUIT = /直招|招工|急招|招聘(?!服务|代理|外包(?!岗位)|单位|网站|平台|机构)|诚聘|急聘|招收|诚招|招募(?=员工|客服|工人|普工|操作工|装卸|分拣)|缺工|招用|用工缺口|招录|需招|招聘人数|需求人数|招(?=\d|[一二三四五六七八九十百两]|[普技]|操作|分拣|装卸|司机|仓管)/;
const POSITION = /(?:工|员|岗|师|司机|叉车|客服|经理|主管|会计|专员|技师|技工|保安|保洁|岗位|人数|名额|缺口|质检|学徒|包装|分拣|装卸|合计|共|需求|招聘|招)[:(,]*$/;
const EXCLUDE = /已投简历|投简历|员工人数|职工人数|员工总数|人员规模|员工规模|现有|已有|从业|在岗|在职|公司规模|企业规模|带动就业|已招满|已招录|已招聘|职工总数|覆盖|历史|累计|服务客户|服务人数|投递|浏览|报名人数|关注|团队规模|联系人|面试人数/;
const UNBOUNDED = /(?:招工|招聘|直招|诚聘|急招|需求人数|工|员|岗|师|人数|司机|客服)[^,。;]{0,10}(?:若干|多名|多人|数名|数人)|(?:招聘|招工|需求)?人数:?不限|不限人数/;

function number(value) {
  if (/^\d+$/.test(value)) return Number(value);
  let n = 0, next = 0;
  for (const c of value.replaceAll('两', '二')) {
    const unit = { 十: 10, 百: 100, 千: 1000 }[c];
    if (unit) {
      n += (next || 1) * unit;
      next = 0;
    } else next = '一二三四五六七八九'.indexOf(c) + 1;
  }
  return n + next;
}

export function hiringFacts(raw) {
  // 人数标签与企业规模常在相邻栏目，先保留版面分隔再解析明确的岗位人数。
  const text = raw.normalize('NFKC')
    .replace(/(?:员工人数|人员规模|员工规模|单位规模|企业规模|公司规模|员工总数|职工人数|职工总数|已有|已投简历|已投递|已申请|浏览人数|在职人数|简历投递|民营(?:企业)?|国企|私营|合资|外商独资|上市公司|股份制企业)[\s|:·-]*(?:约|为)?\s*\d{1,6}(?:\s*[-—–~～至到]\s*\d{1,6})?\s*(?:多|余|以上|以下)?人(?:以上|以下)?/g, '。')
    .replace(/(?:^|\n)[ \t|*#-]*(?:20-99|50-99|100-499|100-299|300-499|500-999|1000-9999|10000以上)人[ \t|]*($|\n)/g,
      (match, end, at, full) => /(?:招聘|招工|需求)?人数\s*[:：]?\s*$/.test(full.slice(0, at)) ? match : '。' + end)
    .replace(/((?:招聘|需求|招工)人数\s*[:为]?\s*\d{1,4})(?=\s*(?:$|[\n。,;]|工作经验|学历要求|工作地点|月薪))/g, '$1人')
    .replace(/[\s\u200b-\u200d\ufeff|*#]/g, '')
    .replace(/(?:暂停|停止|取消|暂无|不再|已经|已)(?:公开)?(?:招聘|招工|招录|直招)[^。;]{0,30}/g, '。');
  const at = text.search(RECRUIT);
  const posted = /(?:职位描述|岗位职责|招聘职位|招聘岗位|职位类别|职位性质|职位详情)/.test(text) && /工作地点|工作地址|薪资|学历要求|工作经验|投递简历|月薪|岗位要求/.test(text);
  if (at < 0 && !posted) return { kind: 'none' };
  const posting = text;
  let low = 0, high = 0, total;
  let uncertain = UNBOUNDED.test(posting);
  const fields = [];
  const seen = new Set();
  for (const m of posting.matchAll(COUNT)) {
    const previous = posting.slice(Math.max(0, m.index - 36), m.index).replace(/[,、]$/, '');
    const clause = previous.split(/[。;,、!?]/).at(-1);
    const before = clause.replace(/^.*(?=招聘(?!广告)|招工|急招|诚聘|直招)/, prefix =>
      /共$|累计$|已$|没有$|不再$/.test(prefix) ? prefix : '');
    if (/^(?:已经|已)?(?:投递|报名|浏览|关注|查看|应聘)/.test(posting.slice(m.index + m[0].length))) continue;
    if (EXCLUDE.test(before) || (!RECRUIT.test(before) && !POSITION.test(before))) continue;
    if (m.index < at && !POSITION.test(before)) continue;
    if (m[2] && !POSITION.test(before) && !/(?:招工|急聘|直招|急招|诚聘|招收|招募|需招|招)[:(为]?$/.test(before)) continue;
    if (m[2] && /(?:民营|国企|私营|外商独资|合资|上市公司|股份制企业|企业性质)[:(]*$/.test(before)) continue;
    if (/(?:发布时间|职位数量|公司人数|浏览量|申请人数|已投简历|关注人数|应聘人数)[:(]*$/.test(before)) continue;
    if (/(?:年龄|年薪|年限|经验|学历|工资|月薪|公司|集团|企业|规模|团队|员工共|在册|人数达)[：:]?$/.test(before)) continue;
    if (/(?:招聘|招工|直招|急聘)[^,;。]{0,12}(?:公司|集团|有限公司|物流|科技|制造)$/.test(before) && m[2]) continue;
    const qualifier = m[3] || m[4] || '';
    const a = number(m[1]), b = number(m[2] || m[1]);
    if (a > b) { uncertain = true; continue; }
    const less = /(?<!不)(?:少于|不足|不到|小于|<)$/.test(before);
    const atMost = /不超过|至多|最多|<=$/.test(before);
    const atLeast = /至少|不少于|不低于|不小于|最低|以上/.test(before);
    const min = less || atMost || /以下|以内|左右/.test(qualifier) ? 0 : a;
    const max = less ? b - 1 : atLeast || /余|多|左右|以上|\+/.test(qualifier) ? Infinity : b;
    if (/(?:合计|共计|总计|共招|共招聘|总人数|共)[:(]*$/.test(before)) {
      total = { min, max };
      continue;
    }
    // 单岗页常把同一个人数写进标题、人数栏和岗位描述，不重复累加。
    if (/(?:招聘|需求|招工)人数[:为(]*$/.test(before)) {
      fields.push({ min, max });
      continue;
    }
    const role = before.replace(/[:(]+$/, '').replace(/^.*(?:招聘|直招|招工|急招|诚聘|入职|岗位:|职位:)/, '');
    const key = role + m[0];
    if (seen.has(key)) continue;
    seen.add(key);
    low += min;
    high += max;
  }
  if (!total && fields.length) {
    if (!seen.size) {
      for (const { min, max } of fields) { low += min; high += max; }
    } else if (fields.length === 1 && fields[0].max !== high) {
      return { kind: 'unknown', label: '人数表述冲突' };
    }
  }
  if (total) {
    if (low > total.max) return { kind: 'unknown', label: '人数表述冲突' };
    low = total.min;
    high = total.max;
    uncertain = false;
  }
  if (low >= 10) return { kind: 'large', min: low, ...(low === high && !uncertain ? { exact: low } : {}) };
  if ((seen.size || fields.length || total) && !uncertain && high < 10) {
    return { kind: 'small', label: (low === high ? String(high) : low + '–' + high) + '人' };
  }
  return { kind: 'unknown', label: seen.size || fields.length || total ? '招聘人数范围待核实' : '招聘人数未披露' };
}

export function smallReason(facts) {
  return '本次招聘' + facts.label + '，明确少于10人';
}

// 某些详情把人数放在表头下，单元格只有数字。只认明确的岗位列和人数列，
// 空白或人数待定的岗位不能按零人累加。由调用方先确认表格属于同一雇主。
export function hiringTableFacts(article) {
  if (!/[|\t]/.test(article) || !RECRUIT.test(article)) return;
  const rows = article.normalize('NFKC').split(/\r?\n/);
  let job = -1, count = -1, sum = 0, found = false, uncertain = false;
  for (const row of rows) {
    const cells = row.replace(/^[ *]*\||\|[ *]*$/g, '').split(/[|\t]/).map(v => v.replace(/[\s*]/g, ''));
    const role = cells.findIndex(v => /^(?:招聘|需求)?(?:岗位|职位|工种)(?:名称)?$/.test(v));
    const column = cells.findIndex(v => /^(?:招聘|招录|招工|计划|需求|拟招)?人数(?:\(人\))?$/.test(v));
    if (role >= 0 && column >= 0) {
      job = role;
      count = column;
      continue;
    }
    if (cells.length < 2) { job = -1; continue; }
    if (job < 0 || !cells[job] || /^[:\-]+$/.test(cells[job])) continue;
    const cell = cells[count] || '';
    if (/^(合计|总计|小计)$/.test(cells[job])) continue;
    const m = /^(\d{1,5})[名人位]?(?:\((?:应届|往届|社会招聘)\))?$/.exec(cell);
    if (!m) { uncertain = true; continue; }
    found = true;
    sum += Number(m[1]);
  }
  if (!found) return;
  if (sum >= 10) return { kind: 'large', min: sum, ...(!uncertain ? { exact: sum } : {}) };
  return uncertain ? { kind: 'unknown', label: '部分岗位人数待核实' } : { kind: 'small', label: sum + '人' };
}
