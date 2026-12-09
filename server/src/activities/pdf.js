/**
 * HTML → PDF：本机 Chrome/Chromium headless --print-to-pdf。
 * Chrome 路径三级回退：CHROME_PATH 环境变量 → 常见安装路径探测 → 失败抛可读错误。
 * 只用于政府汇报（gov_report）这类纯文本+表格产物，不依赖外部资源。
 */
import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const COMMON_PATHS = [
  // macOS
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
  // linux
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/microsoft-edge',
  '/snap/bin/chromium',
];

let cachedChrome = null;

function probe(bin) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok) => {
      if (!settled) {
        settled = true;
        resolve(ok ? bin : null);
      }
    };
    try {
      const p = spawn(bin, ['--version'], { stdio: 'ignore' });
      p.on('error', () => done(false));
      p.on('exit', (code) => done(code === 0));
      setTimeout(() => {
        p.kill();
        done(false);
      }, 5000);
    } catch {
      done(false);
    }
  });
}

/** 解析可用的 Chrome/Chromium 可执行文件；找不到返回 null */
export async function resolveChrome() {
  if (cachedChrome) return cachedChrome;
  const envPath = process.env.CHROME_PATH;
  if (envPath && (await probe(envPath))) {
    cachedChrome = envPath;
    return cachedChrome;
  }
  for (const p of COMMON_PATHS) {
    if (await probe(p)) {
      cachedChrome = p;
      return cachedChrome;
    }
  }
  return null;
}

/** 打印样式覆盖：去掉网页感（灰底/阴影/圆角边距），交给 @page 控制页边距 */
const PRINT_CSS = `
@page { size: A4; margin: 20mm 18mm; }
html, body { background: #fff !important; }
.doc { margin: 0 auto !important; max-width: none !important; box-shadow: none !important; padding: 0 !important; }
`;

/**
 * HTML 字符串 → PDF Buffer。
 * 会把注入打印样式的临时 HTML 写入系统临时目录，打印完成后清理。
 */
export async function htmlToPdfBuffer(html) {
  const chrome = await resolveChrome();
  if (!chrome) {
    throw Object.assign(
      new Error('本机没有可用的 Chrome/Chromium，无法生成 PDF。可设置 CHROME_PATH 环境变量指向浏览器可执行文件。'),
      { status: 400 }
    );
  }
  const fullHtml = String(html || '').replace(/<\/head>/i, `<style>${PRINT_CSS}</style></head>`);
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'govpdf-'));
  const htmlPath = path.join(tmpDir, 'report.html');
  const pdfPath = path.join(tmpDir, 'report.pdf');
  try {
    await fsp.writeFile(htmlPath, fullHtml, 'utf8');
    const code = await new Promise((resolve) => {
      const p = spawn(
        chrome,
        [
          '--headless=new',
          '--disable-gpu',
          '--no-sandbox',
          '--disable-dev-shm-usage',
          '--no-pdf-header-footer',
          `--print-to-pdf=${pdfPath}`,
          `file://${htmlPath}`,
        ],
        { stdio: 'ignore' }
      );
      p.on('error', () => resolve(-1));
      p.on('exit', (code) => resolve(code));
      setTimeout(() => {
        p.kill();
        resolve(-1);
      }, 60000);
    });
    if (code !== 0) throw Object.assign(new Error('PDF 生成失败（浏览器打印未完成）'), { status: 500 });
    const buf = await fsp.readFile(pdfPath);
    if (!buf.length) throw Object.assign(new Error('PDF 生成失败（输出为空）'), { status: 500 });
    return buf;
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}
