import { getDocument, GlobalWorkerOptions, PasswordResponses, version } from 'pdfjs-dist/legacy/build/pdf.mjs';
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?worker&url';

GlobalWorkerOptions.workerSrc = workerUrl;

export function openPdf(url: string) {
  const assets = `${import.meta.env.BASE_URL}assets/pdfjs/${version}/`;
  const task = getDocument({
    url,
    cMapUrl: assets + 'cmaps/',
    cMapPacked: true,
    standardFontDataUrl: assets + 'standard_fonts/',
    wasmUrl: assets + 'wasm/',
    iccUrl: assets + 'iccs/',
  });
  task.onPassword = (update: (password: string | Error) => void, reason: number) => {
    const prompt = reason === PasswordResponses.INCORRECT_PASSWORD ? '密码错误，请重新输入 PDF 密码' : '请输入 PDF 密码';
    update(window.prompt(prompt) ?? new Error('已取消输入 PDF 密码'));
  };
  return task;
}
