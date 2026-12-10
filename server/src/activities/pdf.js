import { buffer } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';
import { fmtCNDate } from './util.js';

const FONT_PATH = fileURLToPath(new URL('../../fonts/NotoSerifSC-Regular.otf', import.meta.url));

function keepTogether(doc, height) {
  if (doc.y + height > doc.page.height - doc.page.margins.bottom) doc.addPage();
}

function drawLedger(doc, expense) {
  if (expense.total <= 0 && expense.budgetTotal == null) return;
  const amount = (value) => value == null ? '—' : value.toFixed(2);
  function row(label, budget, actual) {
    return [label, amount(budget), amount(actual), amount(budget == null ? null : budget - actual)];
  }
  const rows = expense.categories.map((cat) => row(cat.category, cat.budget, cat.actual));
  if (!rows.length) rows.push([{ text: '本活动暂无支出记录', colSpan: 4 }]);

  keepTogether(doc, 100);
  doc.fontSize(14).text('财务台账').moveDown(0.4);
  doc.fontSize(10);
  doc.table({
    headerRows: 1,
    defaultStyle: { padding: 5, border: 0.5, borderColor: '#9099a4', align: 'center' },
    rowStyles: (i) => (i === 0 || i === rows.length + 1 ? { backgroundColor: '#eef1f4' } : {}),
    data: [
      ['类别', '预算（元）', '实际支出（元）', '差额（元）'],
      ...rows,
      row('合计', expense.budgetTotal, expense.total),
    ],
  });
  const period = expense.range ? `（${expense.range}）` : '';
  doc.moveDown(0.4).fontSize(10).text(`共 ${expense.count} 笔支出${period}；数据取自花销台账实际记录，与凭证一致。`);
  doc.moveDown();
}

export async function renderGovPdfBuffer({ activity, content, expense }) {
  const { default: PDFDocument } = await import('pdfkit');
  const title = content.title || activity.title || '活动总结';
  const doc = new PDFDocument({
    size: 'A4', margins: { top: 56, bottom: 56, left: 52, right: 52 },
    font: FONT_PATH, info: { Title: title, Author: activity.organizer || '' },
  });
  const output = buffer(doc);
  try {
    doc.fontSize(21).text(title, { align: 'center' }).moveDown(0.3);
    if (content.subtitle) doc.fontSize(13).text(content.subtitle, { align: 'center' });
    const meta = [activity.organizer, fmtCNDate(activity.activity_date), activity.location].filter(Boolean).join(' · ');
    if (meta) doc.fontSize(10).text(meta, { align: 'center' });
    doc.moveDown();

    const sections = Array.isArray(content.sections) ? content.sections : [];
    if (!sections.length) doc.fontSize(12).text('（暂无正文内容）').moveDown();
    for (const section of sections) {
      if (section.heading) {
        keepTogether(doc, 55);
        doc.fontSize(15).text(section.heading).moveDown(0.35);
      }
      doc.fontSize(12);
      for (const p of section.paragraphs || []) doc.text(p, { indent: 24, lineGap: 4, paragraphGap: 5 });
      for (const b of section.bullets || []) doc.text(`— ${b}`, { lineGap: 4, paragraphGap: 4 });
      doc.moveDown(0.5);
    }

    drawLedger(doc, expense);
    if (content.closing) doc.fontSize(12).text(content.closing, { indent: 24, lineGap: 4 });
    keepTogether(doc, 70);
    doc.fontSize(12).moveDown();
    if (activity.organizer) doc.text(activity.organizer, { align: 'right' });
    doc.text(fmtCNDate(new Date()), { align: 'right' });
    doc.end();
  } catch (error) {
    doc.destroy(error);
  }
  return output;
}
