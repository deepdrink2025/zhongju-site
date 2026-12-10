import { useEffect, useRef, useState } from 'react';
import type { PDFDocumentLoadingTask, PDFDocumentProxy, RenderTask } from 'pdfjs-dist/types/src/display/api';

function PdfPage({ pdf, number }: { pdf: PDFDocumentProxy; number: number }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [status, setStatus] = useState('正在绘制页面…');
  useEffect(() => {
    const canvas = canvasRef.current!;
    let active = true;
    let render: RenderTask | undefined;
    async function draw() {
      const page = await pdf.getPage(number);
      if (!active) return;
      const original = page.getViewport({ scale: 1 });
      const width = canvas.parentElement!.clientWidth;
      const scale = Math.min(width * Math.min(window.devicePixelRatio || 1, 2) / original.width, 2400 / Math.max(original.width, original.height));
      const viewport = page.getViewport({ scale });
      canvas.width = Math.max(1, Math.ceil(viewport.width));
      canvas.height = Math.max(1, Math.ceil(viewport.height));
      render = page.render({ canvas, viewport });
      try {
        await render.promise;
      } finally {
        page.cleanup();
      }
      if (active) setStatus('');
    }
    draw().catch(() => {
      if (active) setStatus('这页无法显示，请下载原件查看。');
    });
    return () => {
      active = false;
      render?.cancel();
    };
  }, [pdf, number]);
  return (
    <div className="max-h-[70vh] overflow-auto">
      {status && <p role="status" className="text-sm text-slate-600">{status}</p>}
      <canvas ref={canvasRef} aria-label={`第 ${number} 页`} className="block h-auto w-full" />
    </div>
  );
}

export default function CompatiblePdf({ url }: { url: string }) {
  const [pdf, setPdf] = useState<PDFDocumentProxy | null>(null);
  const [number, setNumber] = useState(1);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    let task: PDFDocumentLoadingTask | undefined;
    async function load() {
      const { openPdf } = await import('./pdfReader');
      if (!active) return;
      task = openPdf(url);
      const document = await task.promise;
      if (active) setPdf(document);
    }
    load().catch(() => {
      if (active) setError('兼容预览无法打开这份 PDF，请下载原件查看。');
    });
    return () => {
      active = false;
      void task?.destroy();
    };
  }, [url]);
  if (!pdf) return <p role="status">{error || '正在加载兼容预览…'}</p>;
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-center gap-3 text-sm">
        <button className="btn-plain" disabled={number === 1} onClick={() => setNumber(number - 1)}>上一页</button>
        <span aria-live="polite">{number} / {pdf.numPages}</span>
        <button className="btn-plain" disabled={number === pdf.numPages} onClick={() => setNumber(number + 1)}>下一页</button>
      </div>
      <PdfPage key={number} pdf={pdf} number={number} />
    </div>
  );
}
