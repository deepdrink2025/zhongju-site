import { useEffect, useRef, useState } from 'react';
import Modal from '../components/Modal';
import { activityApi, activityDownloadUrl, activityInlineUrl, activityMediaUrl } from '../api';
import { ASSET_STATUS_LABELS, KIND_LABELS, fmtDuration, fmtSize, fmtTs } from '../activityTypes';
import type { Asset } from '../activityTypes';

interface Transcript {
  text: string;
  segments: { start: number; end: number; text: string }[];
  duration: number | null;
  engine: string | null;
}

/** 素材预览弹窗：图片/视频/音频/文档 + 音视频转写，支持点时间跳转 */
export default function AssetPreviewModal({ asset, onClose }: { asset: Asset; onClose: () => void }) {
  const [transcript, setTranscript] = useState<Transcript | null>(null);
  const mediaRef = useRef<HTMLVideoElement | HTMLAudioElement | null>(null);

  useEffect(() => {
    if (asset.kind !== 'audio' && asset.kind !== 'video') {
      setTranscript(null);
      return;
    }
    let alive = true;
    activityApi<Transcript>(`/assets/${asset.id}/transcript`)
      .then((t) => alive && setTranscript(t))
      .catch(() => alive && setTranscript(null));
    return () => {
      alive = false;
    };
  }, [asset]);

  return (
    <Modal title={asset.original_name} onClose={onClose} wide>
      <div className="space-y-3">
        {asset.kind === 'image' && (
          <img src={activityMediaUrl(asset.id, 'display')} alt={asset.original_name} className="max-h-[60vh] w-full rounded-lg object-contain" />
        )}
        {asset.kind === 'video' && (
          <video
            ref={mediaRef as React.RefObject<HTMLVideoElement>}
            controls
            src={activityMediaUrl(asset.id, 'play')}
            className="max-h-[55vh] w-full rounded-lg bg-black"
          />
        )}
        {asset.kind === 'audio' && (
          <audio ref={mediaRef as React.RefObject<HTMLAudioElement>} controls src={activityInlineUrl(asset.id)} className="w-full" />
        )}
        {asset.kind === 'doc' && (
          <a className="btn-plain" href={activityDownloadUrl(asset.id)}>
            下载 / 打开文件（{fmtSize(asset.size)}）
          </a>
        )}

        <div className="flex flex-wrap items-center gap-3 text-xs text-slate-500">
          <span>{KIND_LABELS[asset.kind]}</span>
          <span>{fmtSize(asset.size)}</span>
          {asset.duration ? <span>{fmtDuration(asset.duration)}</span> : null}
          <span>状态：{ASSET_STATUS_LABELS[asset.status]}</span>
          {asset.status_note && <span className="text-amber-600">{asset.status_note}</span>}
        </div>

        {asset.ai_text && asset.kind === 'image' && (
          <p className="rounded-lg bg-slate-50 px-3 py-2 text-sm text-slate-600">AI 描述：{asset.ai_text}</p>
        )}

        {transcript && (
          <div className="rounded-lg border border-slate-200">
            <div className="flex items-center justify-between border-b border-slate-100 px-3 py-2 text-xs text-slate-500">
              <span>转写（点击时间跳转）</span>
              <span>{transcript.engine || ''}</span>
            </div>
            <div className="max-h-64 overflow-y-auto p-3 text-sm leading-7 text-slate-700">
              {transcript.segments.length ? (
                transcript.segments.map((s, i) => (
                  <p key={i} className="mb-1">
                    <button
                      className="mr-2 rounded bg-slate-100 px-1.5 py-0.5 text-[11px] text-slate-500 hover:bg-slate-200"
                      onClick={() => {
                        if (mediaRef.current) {
                          mediaRef.current.currentTime = s.start;
                          mediaRef.current.play().catch(() => {});
                        }
                      }}
                    >
                      {fmtTs(s.start)}
                    </button>
                    {s.text}
                  </p>
                ))
              ) : (
                <p className="whitespace-pre-wrap">{transcript.text || '暂无转写内容'}</p>
              )}
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}
