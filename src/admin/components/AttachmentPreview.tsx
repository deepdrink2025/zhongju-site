import { useEffect, useState, type ReactNode } from 'react';
import { getToken } from '../api';
import CompatiblePdf from './CompatiblePdf';

interface Props {
  src: string;
  name: string;
  fallbackDownload?: ReactNode;
}

export default function AttachmentPreview({ src, name, fallbackDownload }: Props) {
  const [file, setFile] = useState<{ url: string; type: string } | null>(null);
  const [error, setError] = useState('');
  const nativeAvailable = navigator.pdfViewerEnabled !== false;
  const [compatible, setCompatible] = useState(!nativeAvailable);

  useEffect(() => {
    const controller = new AbortController();
    let url: string | undefined;
    async function load() {
      const token = getToken();
      let previewMime: string | undefined;
      let response = await fetch(src, {
        headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), 'X-File-Location':'1' },
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`附件读取失败（${response.status}）`);
      if (response.headers.get('content-type')?.includes('application/json')) {
        const { url: signed, mime } = await response.json();
        if (/^(application\/pdf|image\/(jpeg|png|webp|gif|heif|heic))$/.test(mime)) previewMime = mime;
        response = await fetch(signed, {credentials:'omit',referrerPolicy:'no-referrer',signal:controller.signal});
        if (!response.ok) throw new Error('附件读取失败，请重新打开');
      }
      const body = await response.blob();
      const blob = previewMime && body.type !== previewMime ? body.slice(0, body.size, previewMime) : body;
      if (controller.signal.aborted) return;
      url = URL.createObjectURL(blob);
      setFile({ url, type: blob.type });
    }
    setFile(null);
    setError('');
    load().catch((err: Error) => {
      if (!controller.signal.aborted) setError(err.message);
    });
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [src]);

  if (!file) {
    return (
      <div className="space-y-2">
        <p role="status">{error || '正在读取附件…'}</p>
        {error && fallbackDownload}
      </div>
    );
  }
  const isPdf = file.type === 'application/pdf';
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-end gap-3 text-sm">
        {isPdf && nativeAvailable && (
          <button className="btn-plain" onClick={() => setCompatible(!compatible)}>
            {compatible ? '切换原生预览' : '切换兼容预览'}
          </button>
        )}
        <a className="btn-plain" href={file.url} download={name}>下载原件</a>
      </div>
      {isPdf && compatible && <CompatiblePdf key={file.url} url={file.url} />}
      {isPdf && !compatible && (
        <iframe src={file.url} title={name} className="h-[70vh] w-full rounded-lg border border-slate-200" />
      )}
      {file.type.startsWith('image/') && (
        <img src={file.url} alt={name} className="mx-auto max-h-[70vh] max-w-full rounded-lg object-contain" />
      )}
      {!isPdf && !file.type.startsWith('image/') && <p role="status">此文件无法在网页中预览，请下载原件。</p>}
    </div>
  );
}
