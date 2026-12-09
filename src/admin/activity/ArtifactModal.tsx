import { useEffect, useRef, useState } from 'react';
import Modal from '../components/Modal';
import { activityApi, artifactDocxUrl, artifactPdfUrl, artifactPublicUrl, needsSensitiveConfirm } from '../api';

interface ArtifactPreview {
  html: string;
  title: string;
  id: number;
  status: string;
  kind: string;
  activity_id: number;
  version: number;
  day_label: string | null;
  public_token: string | null;
}

interface JobRow {
  id: number;
  kind: string;
  status: 'queued' | 'running' | 'done' | 'failed';
  error: string | null;
  result: { step?: string; artifact_id?: number } | null;
}

/** 支持 AI 调整的生成物类型（时间轴主体是照片，暂不支持） */
const REVISABLE_KINDS = ['daily_summary', 'overview', 'gov_report', 'media_summary'];

/**
 * 生成物预览：对外展示页效果（手机宽度渲染）+ 发布状态切换 + 下载 + AI 调整。
 * AI 调整基于当前版本定向修改，产出新版本（version+1）；弹层自动切到新版本，原版本保留在列表里。
 */
export default function ArtifactModal({
  artifactId,
  onClose,
  onChanged,
  canEdit,
}: {
  artifactId: number;
  onClose: () => void;
  onChanged?: () => void;
  canEdit?: boolean;
}) {
  // 调整完成后切到新版本的 id；初始为打开时的那一条
  const [currentId, setCurrentId] = useState(artifactId);
  const [artifact, setArtifact] = useState<ArtifactPreview | null>(null);
  const [msg, setMsg] = useState('');
  const [instruction, setInstruction] = useState('');
  const [revJobId, setRevJobId] = useState<number | null>(null);
  const [revStep, setRevStep] = useState('');
  const [pdfOk, setPdfOk] = useState(false);
  const pollRef = useRef<number | null>(null);

  useEffect(() => {
    let alive = true;
    setArtifact(null);
    setMsg('');
    activityApi<{ html: string; artifact: Omit<ArtifactPreview, 'html'> }>(`/artifacts/${currentId}`)
      .then((r) => alive && setArtifact({ html: r.html, ...r.artifact }))
      .catch((e) => alive && setMsg((e as Error).message));
    return () => {
      alive = false;
    };
  }, [currentId]);

  useEffect(() => {
    if (artifact?.kind !== 'gov_report') return;
    let alive = true;
    activityApi<{ available: boolean }>(`/artifacts/${artifact.id}/pdf-check`)
      .then((r) => alive && setPdfOk(Boolean(r.available)))
      .catch(() => alive && setPdfOk(false));
    return () => {
      alive = false;
    };
  }, [artifact?.id, artifact?.kind]);

  // AI 调整任务轮询：done 后切到新版本，failed 如实报错
  useEffect(() => {
    if (revJobId == null || !artifact) return;
    let alive = true;
    const tick = async () => {
      try {
        const r = await activityApi<{ jobs: JobRow[] }>(`/activities/${artifact.activity_id}/jobs`);
        if (!alive) return;
        const j = r.jobs.find((x) => x.id === revJobId);
        if (!j) return;
        if (j.status === 'done') {
          const newId = j.result?.artifact_id;
          stopPoll();
          setRevJobId(null);
          setRevStep('');
          setInstruction('');
          if (newId) setCurrentId(newId);
          setMsg('已生成新版本，可继续调整或到列表查看历史版本');
          onChanged?.();
        } else if (j.status === 'failed') {
          stopPoll();
          setRevJobId(null);
          setRevStep('');
          setMsg(`调整失败：${j.error || '请稍后重试'}`);
        } else {
          setRevStep(j.result?.step || '处理中…');
        }
      } catch {
        /* 网络抖动下一轮继续 */
      }
    };
    tick();
    pollRef.current = window.setInterval(tick, 2500);
    return () => {
      alive = false;
      stopPoll();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revJobId, artifact?.activity_id]);

  function stopPoll() {
    if (pollRef.current != null) {
      window.clearInterval(pollRef.current);
      pollRef.current = null;
    }
  }

  useEffect(() => stopPoll, []);

  async function toggle(confirmSensitive = false) {
    if (!artifact) return;
    const next = artifact.status === 'published' ? 'draft' : 'published';
    try {
      const saved = await activityApi<{ status: string; public_token: string | null }>(`/artifacts/${artifact.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ status: next, confirm_sensitive: confirmSensitive }),
      });
      setArtifact({
        ...artifact,
        status: next,
        public_token: artifact.kind === 'gov_report' ? null : saved.public_token ?? artifact.public_token,
      });
      onChanged?.();
    } catch (e) {
      if (next === 'published' && !confirmSensitive && needsSensitiveConfirm(e) && window.confirm((e as Error).message)) {
        return toggle(true);
      }
      setMsg((e as Error).message);
    }
  }

  /** 把整页 HTML 存成本地文件：宣传页可直接发群/挂官网，汇报材料可打印附报 */
  function downloadHtml() {
    if (!artifact) return;
    const blob = new Blob([artifact.html], { type: 'text/html;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${artifact.title}.html`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  /** 复制公开分享链接：免登录可访问，下架后自动失效（gov_report 只做下载，不提供公开链接） */
  async function copyPublicLink() {
    if (!artifact?.public_token) return;
    const url = artifactPublicUrl(artifact.public_token);
    try {
      await navigator.clipboard.writeText(url);
      setMsg('公开链接已复制，可直接发给普通用户（下架后链接自动失效）');
    } catch {
      // 剪贴板 API 失败（如非 https 环境）退回手动选择
      window.prompt('复制以下链接：', url);
    }
  }

  /** gov_report 专用：Word / PDF 下载（后端原生生成，新窗口直下） */
  function downloadFile(url: string) {
    window.open(url, '_blank');
  }

  /** AI 调整：基于当前版本按指令定向修改，产出新版本 */
  async function revise() {
    if (!artifact || !instruction.trim()) return;
    setMsg('');
    try {
      const r = await activityApi<{ job_id: number }>(`/artifacts/${artifact.id}/revise`, {
        method: 'POST',
        body: JSON.stringify({ instruction: instruction.trim() }),
      });
      setRevJobId(r.job_id);
      setRevStep('排队中…');
    } catch (e) {
      setMsg((e as Error).message);
    }
  }

  const isGov = artifact?.kind === 'gov_report';
  const canShare = artifact?.status === 'published' && !!artifact?.public_token && !isGov;
  const canRevise = Boolean(canEdit && artifact && REVISABLE_KINDS.includes(artifact.kind));

  return (
    <Modal title={artifact?.title || '生成物'} onClose={onClose} wide>
      {msg && <p className="mb-2 text-sm text-slate-600">{msg}</p>}
      {!artifact ? (
        <p className="text-sm text-slate-400">加载中…</p>
      ) : (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className={`badge ${artifact.status === 'published' ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-100 text-slate-500'}`}>
              {artifact.status === 'published' ? '已发布' : '草稿'}
            </span>
            {artifact.day_label && <span className="badge bg-ct-50 text-ct-700">{artifact.day_label}</span>}
            <span className="text-xs text-slate-400">v{artifact.version} · 以下为对外展示页效果（手机宽度渲染）</span>
            <div className="ml-auto flex items-center gap-2">
              {canShare && (
                <button className="btn-plain" onClick={copyPublicLink} title="免登录的固定链接，下架后自动失效">
                  复制公开链接
                </button>
              )}
              {isGov && (
                <>
                  <button className="btn-plain" onClick={() => downloadFile(artifactDocxUrl(artifact.id))} title="生成 Word 版汇报材料（公文排版）">
                    下载 Word
                  </button>
                  {pdfOk && (
                    <button className="btn-plain" onClick={() => downloadFile(artifactPdfUrl(artifact.id))} title="生成 PDF 版汇报材料">
                      下载 PDF
                    </button>
                  )}
                </>
              )}
              <button className="btn-plain" onClick={downloadHtml} title="保存为本地 HTML 文件，可直接发群、挂官网或打印">
                下载 HTML
              </button>
              {canEdit && (
                <button className="btn-primary" onClick={() => toggle()}>
                  {artifact.status === 'published' ? '撤回为草稿' : '标记为已发布'}
                </button>
              )}
            </div>
          </div>
          {/* allow-scripts：时间轴宣传页由 JS 渲染；不给 allow-same-origin，保持隔离 origin，预览页拿不到父页 storage */}
          <iframe title="预览" srcDoc={artifact.html} className="h-[55vh] w-full rounded-lg border border-slate-200 bg-white" sandbox="allow-scripts" />
          {canRevise && (
            <div className="rounded-lg border border-slate-100 bg-slate-50 p-3">
              <div className="flex items-center gap-2">
                <span className="text-sm font-medium text-slate-700">AI 调整</span>
                <span className="text-xs text-slate-400">在当前版本（v{artifact.version}）基础上按指令修改，生成新版本；原版本保留</span>
              </div>
              {revJobId != null ? (
                <p className="mt-2 flex items-center gap-2 text-sm text-ct-700">
                  <span className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-ct-600 border-t-transparent" />
                  {revStep || '处理中…'}
                </p>
              ) : (
                <div className="mt-2 flex gap-2">
                  <input
                    className="input flex-1"
                    value={instruction}
                    placeholder="例如：语气更正式一些 / 突出学员反馈 / 压缩到 500 字以内"
                    maxLength={500}
                    onChange={(e) => setInstruction(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && instruction.trim()) revise();
                    }}
                  />
                  <button className="btn-primary" disabled={!instruction.trim()} onClick={revise}>
                    AI 调整
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}
