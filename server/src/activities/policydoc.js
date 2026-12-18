/**
 * 政策文件正文抽取（M1.6）
 *
 * 为什么自己抽而不用 AI 直接读：政策文件多是 PDF/Word，模型接口不接文件，
 * 先在本机把正文抽成文本再喂给模型，既省钱又能把"抽不出来"明确报出来——
 * 扫描件抽不出文字时就该提示用户，而不是让模型对着空白瞎编。
 *
 * 支持：pdf / docx / txt / md / csv；.doc 老格式无法直接抽字。
 * 文字层不足的 PDF 由调用方把页面渲成图片，交给视觉模型识别。
 */
import fsp from 'node:fs/promises';
import { extOf } from './util.js';

export const TEXT_MAX = 60000;
/** 少于此字数视为没有可用文字层，改走视觉识别 */
export const PDF_TEXT_MIN = 60;
/** 一次最多识别的页数，避免一份长扫描件占满模型额度 */
export const PDF_OCR_MAX_PAGES = 8;

/** 单个文件能抽出的类型（extOf 带点，这里统一去掉） */
export function policyKind(name, mime = '') {
  const ext = extOf(name).replace(/^\./, '');
  const m = String(mime || '').toLowerCase();
  if (ext === 'pdf' || m === 'application/pdf') return 'pdf';
  if (ext === 'docx' || m.includes('wordprocessingml')) return 'docx';
  if (ext === 'doc' || m === 'application/msword') return 'doc_legacy';
  if (['txt', 'md', 'markdown', 'csv', 'json'].includes(ext) || m.startsWith('text/')) return 'text';
  if (m.startsWith('image/') || ['jpg', 'jpeg', 'png', 'webp', 'bmp', 'heic', 'tif', 'tiff'].includes(ext)) return 'image';
  return 'unknown';
}

/**
 * 中文 PDF 抽出来常常是「劳 务 派 遣」这种被拆开的样子，
 * 这里把「汉字 + 空格 + 汉字」之间的空格去掉，但保留英文单词间的空格。
 */
export function tidyChineseText(input) {
  let s = String(input || '').replace(/\r\n?/g, '\n');
  s = s.replace(/[\u3000\t]+/g, ' ');
  // 汉字之间被塞进空格（PDF 常见），连续替换两轮处理"劳 务 派 遣"这类
  const cjk = /([\u4e00-\u9fa5])[ ]+(?=[\u4e00-\u9fa5])/g;
  for (let i = 0; i < 3; i++) s = s.replace(cjk, '$1');
  // 汉字与中文标点之间的多余空格
  s = s.replace(/([\u4e00-\u9fa5])[ ]+(?=[，。、；：？！）】》”’])/g, '$1');
  s = s.replace(/([（【《“‘])[ ]+(?=[\u4e00-\u9fa5])/g, '$1');
  // 中文标点后紧跟汉字时，中间的空格也去掉（"第一条： 适用范围"）
  s = s.replace(/([，。、；：？！）】》”’])[ ]+(?=[\u4e00-\u9fa5])/g, '$1');
  s = s.split('\n').map((line) => line.replace(/[ ]{2,}/g, ' ').trim()).join('\n');
  s = s.replace(/\n{3,}/g, '\n\n').trim();
  return s;
}

/**
 * 把 PDF 页渲成 JPEG，供视觉模型阅读。扫描件没有文字层时使用。
 * 返回已渲染的页；总页数超过上限时 truncated 为 true。
 */
export async function renderPdfPageImages(filePath, { maxPages = PDF_OCR_MAX_PAGES, scale = 2 } = {}) {
  const { getDocumentProxy, renderPageAsImage } = await import('unpdf');
  const buf = await fsp.readFile(filePath);
  const doc = await getDocumentProxy(new Uint8Array(buf), { verbosity: 0 });
  const total = Number(doc.numPages || 0);
  const count = Math.max(0, Math.min(total, maxPages));
  const pages = [];
  for (let page = 1; page <= count; page += 1) {
    const bytes = await renderPageAsImage(doc, page, {
      canvasImport: () => import('@napi-rs/canvas'),
      scale,
      format: 'jpeg',
      quality: 0.72,
    });
    pages.push(Buffer.from(bytes));
  }
  return { pages, total, truncated: total > count };
}

async function readPdf(filePath) {
  const { getDocumentProxy, extractText } = await import('unpdf');
  const buf = await fsp.readFile(filePath);
  const doc = await getDocumentProxy(new Uint8Array(buf), { verbosity: 0 });
  const r = await extractText(doc, { mergePages: true });
  const text = typeof r.text === 'string' ? r.text : (r.text || []).join('\n');
  return { text: tidyChineseText(text), pages: r.totalPages, engine: 'unpdf' };
}

async function readDocx(filePath) {
  const mammoth = await import('mammoth');
  const r = await mammoth.extractRawText({ path: filePath });
  return { text: tidyChineseText(r.value || ''), engine: 'mammoth' };
}

async function readPlain(filePath) {
  const buf = await fsp.readFile(filePath);
  return { text: tidyChineseText(buf.toString('utf8')), engine: 'text' };
}

/**
 * 抽正文。返回 { text, chars, engine, pages?, note? }
 * 抽不出字不抛错：返回空 text + note，让调用方决定提示什么。
 */
export async function extractDocText({ filePath, name, mime }) {
  const kind = policyKind(name, mime);
  try {
    if (kind === 'pdf') {
      const r = await readPdf(filePath);
      const text = r.text.slice(0, TEXT_MAX);
      return {
        text,
        chars: text.length,
        engine: r.engine,
        pages: r.pages,
        note: text.length ? null : '这份 PDF 没有文字层，可能是扫描件，请改用图片上传或直接粘贴文字',
      };
    }
    if (kind === 'docx') {
      const r = await readDocx(filePath);
      const text = r.text.slice(0, TEXT_MAX);
      return { text, chars: text.length, engine: r.engine, note: text.length ? null : '这个 Word 文件里没抽到文字' };
    }
    if (kind === 'text') {
      const r = await readPlain(filePath);
      const text = r.text.slice(0, TEXT_MAX);
      return { text, chars: text.length, engine: r.engine, note: text.length ? null : '文件是空的' };
    }
    if (kind === 'doc_legacy') {
      return { text: '', chars: 0, engine: null, note: '老版 .doc 无法直接解析，请在 Word 里另存为 .docx 后再上传' };
    }
    if (kind === 'image') {
      // 图片由上层用视觉模型识别，这里只报告类型
      return { text: '', chars: 0, engine: null, kind: 'image', note: null };
    }
    return { text: '', chars: 0, engine: null, note: '不支持这种文件类型，请用 PDF、Word、TXT 或图片' };
  } catch (err) {
    return { text: '', chars: 0, engine: null, note: `解析失败：${String(err?.message || err).slice(0, 120)}` };
  }
}

/** 一份文件抽出来的正文是否够用来做依据（太短的通常是封面或空白页） */
export function isUsableText(text, min = 120) {
  return String(text || '').replace(/\s/g, '').length >= min;
}
