/**
 * 政府汇报材料（gov_report）原生 Word 生成
 *
 * 不走 HTML 转 Word 的野路子，直接用 docx 库搭 OOXML：
 * 标题黑体居中、正文仿宋三号、首行缩进 2 字符、财务台账表格、右对齐落款。
 * 表格数据永远来自花销台账真实库表（与 HTML 版口径一致），AI 只写叙述。
 */
import {
  Document,
  Packer,
  Paragraph,
  TextRun,
  Table,
  TableRow,
  TableCell,
  WidthType,
  AlignmentType,
  ShadingType,
  BorderStyle,
} from 'docx';
import { safeJson } from './util.js';

const HEI = '黑体'; // 标题/小标题
const FANG = '仿宋'; // 正文
const NUM = 'Times New Roman'; // 数字
const SIZE_TITLE = 44; // 二号 22pt（半磅）
const SIZE_BODY = 32; // 三号 16pt
const LINE = 560; // 行距 28 磅（半磅 * 20）
const INDENT2 = 640; // 16pt 下 2 字符 ≈ 640 twips

const docxLine = (text, { font = FANG, size = SIZE_BODY, bold = false, align = AlignmentType.JUSTIFIED, indent = 0, spacingBefore = 0, spacingAfter = 120 } = {}) =>
  new Paragraph({
    alignment: align,
    spacing: { line: LINE, before: spacingBefore, after: spacingAfter },
    ...(indent ? { indent: { firstLine: indent } } : {}),
    children: [new TextRun({ text: String(text ?? ''), font, size, bold })],
  });

function tableCell(text, { header = false, num = false, width } = {}) {
  return new TableCell({
    width: width ? { size: width, type: WidthType.PERCENTAGE } : undefined,
    shading: header ? { type: ShadingType.CLEAR, fill: 'F3F4F6' } : undefined,
    margins: { top: 100, bottom: 100, left: 120, right: 120 },
    children: [
      new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing: { line: 300 },
        children: [
          new TextRun({
            text: String(text ?? ''),
            font: header ? HEI : num ? NUM : FANG,
            size: 24, // 小四 12pt
            bold: header,
          }),
        ],
      }),
    ],
  });
}

const tableBorders = {
  top: { style: BorderStyle.SINGLE, size: 4, color: '4B5563' },
  bottom: { style: BorderStyle.SINGLE, size: 4, color: '4B5563' },
  left: { style: BorderStyle.SINGLE, size: 4, color: '9CA3AF' },
  right: { style: BorderStyle.SINGLE, size: 4, color: '9CA3AF' },
  insideHorizontal: { style: BorderStyle.SINGLE, size: 4, color: '9CA3AF' },
  insideVertical: { style: BorderStyle.SINGLE, size: 4, color: '9CA3AF' },
};

function ledgerTable(expense) {
  const hasLedger = expense.total > 0 || expense.budgetTotal != null;
  if (!hasLedger) return [];
  const fmt = (v) => (v == null ? '—' : Number(v).toFixed(2));
  const headCells = ['类别', '预算（元）', '实际支出（元）', '差额（元）'].map((t) => tableCell(t, { header: true, width: 25 }));
  const bodyRows = expense.categories.map((cat) =>
    new TableRow({
      children: [
        tableCell(cat.category),
        tableCell(fmt(cat.budget), { num: true }),
        tableCell(cat.actual.toFixed(2), { num: true }),
        tableCell(cat.budget != null ? (cat.budget - cat.actual).toFixed(2) : '—', { num: true }),
      ],
    })
  );
  const totalRow = new TableRow({
    children: [
      tableCell('合计'),
      tableCell(fmt(expense.budgetTotal), { num: true }),
      tableCell(expense.total.toFixed(2), { num: true }),
      tableCell(expense.budgetTotal != null ? (expense.budgetTotal - expense.total).toFixed(2) : '—', { num: true }),
    ],
  });
  const table = new Table({ width: { size: 100, type: WidthType.PERCENTAGE }, borders: tableBorders, rows: [new TableRow({ children: headCells }), ...bodyRows, totalRow] });
  const note = docxLine(
    `共 ${expense.count} 笔支出${expense.range ? `（${expense.range}）` : ''}；数据取自花销台账实际记录，与凭证一致。`,
    { size: 24, spacingBefore: 100 }
  );
  return [
    docxLine('财务台账', { font: HEI, size: 28, spacingBefore: 200, spacingAfter: 80, align: AlignmentType.LEFT }),
    table,
    note,
  ];
}

export function govDocxDocument({ activity, content, expense }) {
  const c = safeJson(content, {}) || {};
  const sections = Array.isArray(c.sections) ? c.sections : [];
  const metaText = [activity?.organizer, activity?.location].filter(Boolean).join(' · ');

  const children = [
    // 标题
    docxLine(c.title || activity?.title || '活动总结', {
      font: HEI,
      size: SIZE_TITLE,
      bold: true,
      align: AlignmentType.CENTER,
      spacingAfter: 120,
    }),
  ];
  if (c.subtitle) children.push(docxLine(c.subtitle, { align: AlignmentType.CENTER, spacingAfter: 60 }));
  if (metaText) children.push(docxLine(metaText, { size: 24, align: AlignmentType.CENTER, spacingAfter: 240 }));

  // 正文小节
  for (const s of sections) {
    children.push(docxLine(s.heading || '', { font: HEI, size: SIZE_BODY, align: AlignmentType.LEFT, spacingBefore: 160, spacingAfter: 80 }));
    for (const p of s.paragraphs || []) children.push(docxLine(p, { indent: INDENT2 }));
    for (const b of s.bullets || []) children.push(docxLine(`— ${b}`, { indent: INDENT2 }));
  }

  // 财务台账
  children.push(...ledgerTable(expense));

  if (c.closing) children.push(docxLine(c.closing, { indent: INDENT2, spacingBefore: 240 }));

  // 落款（右对齐）
  children.push(
    docxLine(activity?.organizer || '', { font: HEI, align: AlignmentType.RIGHT, spacingBefore: 400, spacingAfter: 40 }),
    docxLine(new Date().toLocaleDateString('zh-CN', { year: 'numeric', month: 'long', day: 'numeric' }), {
      align: AlignmentType.RIGHT,
    })
  );

  return new Document({
    styles: {
      default: {
        document: { run: { font: FANG, size: SIZE_BODY } },
      },
    },
    sections: [{ properties: { page: { margin: { top: 1440, bottom: 1440, left: 1620, right: 1620 } } }, children }],
  });
}

/** 生成 Word Buffer */
export async function renderGovDocxBuffer({ activity, content, expense }) {
  const doc = govDocxDocument({ activity, content, expense });
  return Packer.toBuffer(doc);
}

/** 下载文件名（不含扩展名），过滤文件系统不安全字符 */
export function govDocxFilename(activity, content) {
  const c = safeJson(content, {}) || {};
  const base = String(c.title || activity?.title || '活动总结').replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 80);
  return `${base || '活动总结'} · 汇报材料`;
}
