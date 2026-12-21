import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { QRCodeCanvas } from 'qrcode.react';
import { activityApi, downloadActivityFile } from '../api';
import { fmtDateCN } from '../activityTypes';
import type { PlanPromos } from '../activityTypes';
import Modal from './Modal';
import SignupEditor from './SignupEditor';
import {
  SIGNUP_STATE_CLASS,
  SIGNUP_STATE_LABELS,
  confirmSignupDeadline,
  draftFromForm,
  draftPayload,
  emptyDraft,
  fmtDateTimeCN,
} from '../signupTypes';
import type { SignupConfig, SignupDraft, SignupForm } from '../signupTypes';

/** 小操作按钮：带边框比纯文字明显，颜色区分风险等级（普通/警示/主色/危险） */
const chipBase =
  'inline-flex items-center rounded-lg border bg-white px-2.5 py-1.5 text-xs font-medium transition disabled:opacity-50 disabled:cursor-not-allowed';
const chipNeutral = `${chipBase} border-slate-200 text-slate-600 hover:bg-slate-50`;
const chipWarn = `${chipBase} border-amber-200 text-amber-700 hover:bg-amber-50`;
const chipGo = `${chipBase} border-blue-200 text-blue-700 hover:bg-blue-50`;
const chipDanger = `${chipBase} border-red-200 text-red-600 hover:bg-red-50`;

/** 宫格功能按钮（生成海报/复制话术/查看名单/报名设置）：比 chip 大一号，颜色区分动作 */
const tile =
  'inline-flex items-center justify-center rounded-lg border px-3 py-2 text-sm font-medium transition disabled:opacity-50 disabled:cursor-not-allowed';
const tileNeutral = `${tile} border-slate-200 bg-white text-slate-600 hover:bg-slate-50`;
const tileBrand = `${tile} border-blue-200 bg-blue-50 text-blue-700 hover:bg-blue-100`;
const tileSolid = `${tile} border-transparent bg-blue-600 text-white hover:bg-blue-700`;

interface Props {
  activityId: number;
  activityTitle: string;
  activityDate: string;
  canEdit: boolean;
  onChanged?: () => void;
}

export default function SignupPanel({ activityId, activityTitle, activityDate, canEdit, onChanged }: Props) {
  const [cfg, setCfg] = useState<SignupConfig | null>(null);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<SignupDraft>(() => emptyDraft(activityDate));
  const [originalKeys, setOriginalKeys] = useState<string[]>([]);
  const [showPoster, setShowPoster] = useState(false);
  // 海报文案来源：优先取「对外文案」的公众号标题 + 报名页介绍，没有则回落活动标题/报名须知
  const [posterCopy, setPosterCopy] = useState<{ headline: string; intro: string } | null>(null);
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState('');
  // 海报画布（1080×1440）与隐藏的二维码源画布
  const posterRef = useRef<HTMLCanvasElement>(null);
  const qrBoxRef = useRef<HTMLDivElement>(null);

  const load = useCallback(async () => {
    try {
      const d = await activityApi<SignupConfig>(`/activities/${activityId}/signup`);
      setCfg(d);
    } catch (e) {
      setMsg((e as Error).message);
    }
  }, [activityId]);

  useEffect(() => {
    load();
  }, [load]);

  function openEditor(form?: SignupForm | null) {
    if (form) {
      setDraft(draftFromForm(form));
      setOriginalKeys((form.fields || []).map((f) => f.key));
    } else {
      setDraft(emptyDraft(activityDate));
      setOriginalKeys([]);
    }
    setMsg('');
    setEditing(true);
  }

  async function save() {
    if (!confirmSignupDeadline(draft.close_at)) return;
    setBusy(true);
    setMsg('');
    try {
      const r = await activityApi<{ form: SignupForm; stats: SignupConfig['stats']; token: string; url: string }>(
        `/activities/${activityId}/signup`,
        { method: 'POST', body: JSON.stringify(draftPayload(draft)) }
      );
      setCfg((prev) => ({
        enabled: true,
        form: r.form,
        stats: r.stats,
        token: r.token,
        url: r.url,
        can_edit: prev?.can_edit ?? true,
      }));
      setEditing(false);
      onChanged?.();
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function changeStatus(status: 'open' | 'closed') {
    if (status === 'open' && cfg?.form?.close_at && Date.parse(cfg.form.close_at) <= Date.now()) {
      openEditor(cfg.form);
      setMsg('报名截止时间已过，请修改或清空截止时间后再开放报名。');
      return;
    }
    setBusy(true);
    setMsg('');
    try {
      const r = await activityApi<{ form: SignupForm; stats: SignupConfig['stats'] }>(
        `/activities/${activityId}/signup/status`,
        { method: 'POST', body: JSON.stringify({ status }) }
      );
      setCfg((prev) => (prev ? { ...prev, form: r.form, stats: r.stats } : prev));
      onChanged?.();
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function resetToken() {
    if (!window.confirm('重置后旧链接和旧二维码立即失效，已报名的记录不受影响。确定重置？')) return;
    setBusy(true);
    try {
      const r = await activityApi<{ token: string; url: string }>(`/activities/${activityId}/signup/token`, {
        method: 'POST',
      });
      setCfg((prev) => (prev ? { ...prev, token: r.token, url: r.url } : prev));
      setCopied('');
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function disable() {
    if (!window.confirm('关闭后报名链接立即失效，已收集的报名记录会保留。确定关闭？')) return;
    setBusy(true);
    try {
      await activityApi(`/activities/${activityId}/signup`, { method: 'DELETE' });
      await load();
      onChanged?.();
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function copy(text: string, tag: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(tag);
      setTimeout(() => setCopied(''), 2000);
    } catch {
      // 非 https 或未授权时用兜底方案
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
      setCopied(tag);
      setTimeout(() => setCopied(''), 2000);
    }
  }

  /* ---------- 报名海报：canvas 1080×1440，活动信息 + 说明 + 报名二维码 ---------- */

  const POSTER_FONT = 'system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif';
  /** 中文换行：逐字测量宽度折行（canvas 没有 text wrap） */
  function wrapPosterText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
    const lines: string[] = [];
    for (const para of text.split('\n')) {
      let line = '';
      for (const ch of para) {
        if (line && ctx.measureText(line + ch).width > maxWidth) {
          lines.push(line);
          line = ch;
        } else {
          line += ch;
        }
      }
      lines.push(line);
    }
    return lines;
  }

  /** 圆角矩形路径（canvas 原生 roundRect 兼容性不一，手写更稳） */
  function roundRectPath(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  /** 超长截断加省略号（至少留 2 个字再替换） */
  function ellipsize(line: string) {
    return line.length > 2 ? line.replace(/.{2}$/, '…') : '…';
  }

  function drawPoster() {
    const cv = posterRef.current;
    const qrCanvas = qrBoxRef.current?.querySelector('canvas');
    if (!cv || !qrCanvas || !cfg) return;
    const ctx = cv.getContext('2d');
    if (!ctx) return;
    const W = 1080;
    const H = 1440;
    cv.width = W;
    cv.height = H;
    const PAD = 90;
    const BRAND = '#0e7c66';

    ctx.textBaseline = 'top';
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, W, H);

    /* ---------- 头版：品牌渐变色块 + 装饰圆 + 白色胶囊标签 + 大标题 ---------- */
    const grad = ctx.createLinearGradient(0, 0, W, 360);
    grad.addColorStop(0, '#0b6552');
    grad.addColorStop(1, '#17997e');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, W, 360);
    // 半透明装饰圆（右上、左下溢出裁掉）
    ctx.save();
    ctx.globalAlpha = 0.1;
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.arc(W - 60, 40, 190, 0, Math.PI * 2);
    ctx.fill();
    ctx.beginPath();
    ctx.arc(30, 360, 130, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    // 「活动报名」白色胶囊标签
    ctx.fillStyle = '#ffffff';
    roundRectPath(ctx, PAD, 66, 172, 52, 26);
    ctx.fill();
    ctx.fillStyle = BRAND;
    ctx.font = `bold 30px ${POSTER_FONT}`;
    ctx.fillText('活动报名', PAD + 28, 80);

    // 标题：优先公众号文案标题，回落活动名（最多 2 行）
    const headline = posterCopy?.headline || activityTitle;
    ctx.font = `bold 58px ${POSTER_FONT}`;
    ctx.fillStyle = '#ffffff';
    const allTitle = wrapPosterText(ctx, headline, W - PAD * 2);
    const titleLines = allTitle.slice(0, 2);
    if (allTitle.length > 2 && titleLines[1]) titleLines[1] = ellipsize(titleLines[1]);
    let ty = titleLines.length === 1 ? 190 : 156;
    for (const line of titleLines) {
      ctx.fillText(line, PAD, ty);
      ty += 78;
    }

    /* ---------- 正文：时间、报名页介绍 ---------- */
    // 时间行：品牌色圆点 + 灰字
    ctx.fillStyle = BRAND;
    ctx.beginPath();
    ctx.arc(PAD + 8, 428, 7, 0, Math.PI * 2);
    ctx.fill();
    ctx.font = `36px ${POSTER_FONT}`;
    ctx.fillStyle = '#334155';
    ctx.fillText(`活动时间：${fmtDateCN(activityDate)}`, PAD + 30, 410);
    // 分隔细线
    ctx.strokeStyle = '#e2e8f0';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(PAD, 478);
    ctx.lineTo(W - PAD, 478);
    ctx.stroke();

    // 报名介绍：优先对外文案的「报名页介绍」，回落报名表单的报名须知（最多 5 行）
    const intro = posterCopy?.intro || (cfg.form?.intro || '').trim();
    if (intro) {
      ctx.font = `32px ${POSTER_FONT}`;
      ctx.fillStyle = '#475569';
      const introLines = wrapPosterText(ctx, intro, W - PAD * 2);
      const shown = introLines.slice(0, 5);
      if (introLines.length > 5 && shown[4]) shown[4] = ellipsize(shown[4]);
      let iy = 516;
      for (const line of shown) {
        ctx.fillText(line, PAD, iy);
        iy += 52;
      }
    }

    /* ---------- 二维码卡片 + 扫码提示 ---------- */
    const cardX = 290;
    const cardY = 800;
    const cardW = 500;
    const cardH = 450;
    ctx.fillStyle = '#f8fafc';
    roundRectPath(ctx, cardX, cardY, cardW, cardH, 28);
    ctx.fill();
    ctx.strokeStyle = '#e2e8f0';
    ctx.lineWidth = 2;
    ctx.stroke();
    const qrSize = 380;
    const qx = Math.round((W - qrSize) / 2);
    ctx.drawImage(qrCanvas, qx, cardY + 45, qrSize, qrSize);

    ctx.textAlign = 'center';
    ctx.font = `bold 42px ${POSTER_FONT}`;
    ctx.fillStyle = BRAND;
    ctx.fillText('扫描 / 长按识别二维码 · 立即报名', W / 2, cardY + cardH + 32);

    // 名额 / 截止（有才显示）
    ctx.font = `28px ${POSTER_FONT}`;
    ctx.fillStyle = '#94a3b8';
    const tips: string[] = [];
    if (cfg.stats.capacity != null) tips.push(`名额 ${cfg.stats.capacity} 人`);
    if (cfg.form?.close_at) tips.push(`报名截止 ${fmtDateTimeCN(cfg.form.close_at)}`);
    if (tips.length) ctx.fillText(tips.join('      '), W / 2, cardY + cardH + 92);
    ctx.textAlign = 'left';

    // 底部品牌条
    ctx.fillStyle = BRAND;
    ctx.fillRect(0, H - 16, W, 16);
  }

  // 弹窗打开后等二维码画布渲染完再绘制海报；对外文案到达后重绘一次。
  // 注意依赖里不能用 shareUrl——它在下方才声明，闭包依赖会在 TDZ 阶段报错；
  // cfg?.token 从组件一开始就存在，语义等价（链接由 token 拼出）。
  useEffect(() => {
    if (!showPoster) return;
    const t = window.setTimeout(drawPoster, 80);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showPoster, cfg?.token, posterCopy]);

  /** 打开海报弹窗时拉取对外文案，取公众号标题 + 报名页介绍 */
  useEffect(() => {
    if (!showPoster || posterCopy) return;
    let alive = true;
    activityApi<{ plan: { promos: PlanPromos } | null }>(`/activities/${activityId}/plan`)
      .then((d) => {
        if (!alive) return;
        const promos = d.plan?.promos || {};
        const af = promos.article_full;
        const headline = af && typeof af === 'object' && af.title?.trim() ? af.title.trim() : '';
        setPosterCopy({ headline, intro: String(promos.signup || '').trim() });
      })
      .catch(() => alive && setPosterCopy({ headline: '', intro: '' }));
    return () => {
      alive = false;
    };
  }, [showPoster, posterCopy, activityId]);

  function downloadPoster() {
    const cv = posterRef.current;
    if (!cv) return;
    const a = document.createElement('a');
    a.href = cv.toDataURL('image/png');
    a.download = `${activityTitle}_报名海报.png`;
    a.click();
  }
  async function exportFile(kind: 'entries' | 'blank' | 'full') {
    setMsg('');
    try {
      if (kind === 'full' && !window.confirm('导出的表格含完整手机号，属于个人信息，请仅在活动组织内部使用。继续？')) return;
      const path =
        kind === 'entries'
          ? `/activities/${activityId}/entries/export`
          : kind === 'full'
            ? `/activities/${activityId}/entries/export?reveal=1`
            : `/activities/${activityId}/entries/blank`;
      const name = kind === 'blank' ? `${activityTitle}_报名表.xlsx` : `${activityTitle}_报名名单.xlsx`;
      await downloadActivityFile(path, name);
    } catch (e) {
      setMsg((e as Error).message);
    }
  }

  if (!cfg) {
    return (
      <div className="card text-xs text-slate-400">报名信息加载中…</div>
    );
  }

  const state = cfg.stats.state;
  const open = state === 'open';
  // 链接按当前浏览器地址拼，避免经过反向代理后拿到内网 host
  const shareUrl = cfg.token ? `${window.location.origin}/signup/${cfg.token}` : '';

  return (
    <div className="card">
      <div className="flex items-center gap-2">
        <span className="text-sm font-medium text-slate-700">报名</span>
        <span className={`badge ${SIGNUP_STATE_CLASS[state]}`}>{SIGNUP_STATE_LABELS[state]}</span>
        {cfg.enabled && (
          <span className="ml-auto text-xs tabular-nums text-slate-500">
            {cfg.stats.used}
            {cfg.stats.capacity != null ? ` / ${cfg.stats.capacity}` : ''} 人
            <span className="ml-1 text-slate-400">（{cfg.stats.entries} 条）</span>
          </span>
        )}
      </div>

      {!cfg.enabled ? (
        <>
          <p className="mt-2 text-xs text-slate-400">
            开启后自动生成报名页链接、二维码和可打印的空白报名表。字段默认「姓名 + 手机号」，全部可以改。
          </p>
          <button className="btn-primary mt-3 w-full" disabled={!canEdit} onClick={() => openEditor(null)}>
            开启报名
          </button>
        </>
      ) : (
        <>
          {cfg.form?.close_at && (
            <div className="mt-1.5 text-xs text-slate-400">截止 {fmtDateTimeCN(cfg.form.close_at)}</div>
          )}

          <div className="mt-3 flex items-center gap-1 rounded-lg bg-slate-50 px-2 py-1.5">
            <span className="min-w-0 flex-1 truncate text-xs text-slate-500" title={shareUrl}>
              {shareUrl || '—'}
            </span>
            <button
              className="inline-flex shrink-0 items-center rounded-lg border border-blue-200 bg-white px-2 py-1 text-xs font-medium text-blue-700 hover:bg-blue-50"
              onClick={() => copy(shareUrl, 'link')}
            >
              {copied === 'link' ? '已复制' : '复制'}
            </button>
          </div>

          <div className="mt-2 grid grid-cols-2 gap-2">
            <button
              className={tileSolid}
              title="生成带活动说明和报名二维码的分享海报"
              onClick={() => {
                setPosterCopy(null); // 每次打开都重新取最新对外文案
                setShowPoster(true);
              }}
            >
              生成海报
            </button>
            <button
              className={tileNeutral}
              onClick={() => copy(`${activityTitle} 报名：${shareUrl}`, 'msg')}
            >
              {copied === 'msg' ? '已复制话术' : '复制话术'}
            </button>
            <Link className={tileBrand} to={`/admin/activities/${activityId}/entries`}>
              查看名单
            </Link>
            <button className={tileNeutral} disabled={!canEdit} onClick={() => openEditor(cfg.form)}>
              报名设置
            </button>
          </div>

          <div className="mt-3 space-y-2 border-t border-slate-100 pt-3">
            <div className="flex flex-wrap gap-2">
              <button className={chipNeutral} onClick={() => exportFile('entries')}>
                导出名单
              </button>
              <button
                className={chipWarn}
                title="含完整手机号，属个人信息，导出会记入操作日志"
                onClick={() => exportFile('full')}
              >
                导出完整号码
              </button>
              <button className={chipNeutral} onClick={() => exportFile('blank')}>
                空白报名表
              </button>
            </div>
            <div className="flex flex-wrap gap-2">
              {open ? (
                <button className={chipWarn} disabled={!canEdit || busy} onClick={() => changeStatus('closed')}>
                  暂停报名
                </button>
              ) : (
                <button className={chipGo} disabled={!canEdit || busy} onClick={() => changeStatus('open')}>
                  重新开放
                </button>
              )}
              <button className={chipNeutral} disabled={!canEdit || busy} onClick={resetToken}>
                重置链接
              </button>
              <button className={chipDanger} disabled={!canEdit || busy} onClick={disable}>
                关闭报名入口
              </button>
            </div>
            {cfg.stats.pending > 0 && (
              <div className="text-xs text-amber-600">有 {cfg.stats.pending} 条待审核</div>
            )}
            {cfg.stats.checked_in > 0 && (
              <div className="text-xs text-slate-400">已签到 {cfg.stats.checked_in} 人</div>
            )}
          </div>
        </>
      )}

      {msg && <p className="mt-2 text-xs text-red-600">{msg}</p>}

      {editing && (
        <Modal title={cfg.enabled ? '报名设置' : '开启报名'} onClose={() => setEditing(false)} wide>
          <div className="space-y-4">
            <SignupEditor
              draft={draft}
              onChange={setDraft}
              locked={cfg.stats.entries > 0}
              originalKeys={originalKeys}
              disabled={!canEdit}
            />
            {msg && <p className="text-sm text-red-600">{msg}</p>}
            <div className="flex justify-end gap-2">
              <button className="btn-plain" onClick={() => setEditing(false)}>
                取消
              </button>
              <button className="btn-primary" disabled={busy} onClick={save}>
                {busy ? '保存中…' : '保存并生成链接'}
              </button>
            </div>
          </div>
        </Modal>
      )}

      {showPoster && shareUrl && (
        <Modal title="报名海报" onClose={() => setShowPoster(false)} wide>
          <div className="space-y-3 text-center">
            {/* 隐藏的二维码源画布：海报从这里取图 */}
            <div ref={qrBoxRef} className="hidden">
              <QRCodeCanvas value={shareUrl} size={480} level="M" includeMargin />
            </div>
            <canvas
              ref={posterRef}
              className="mx-auto block max-h-[62vh] w-auto rounded-lg border border-slate-200"
            />
            <div className="flex justify-center gap-2">
              <button className="btn-plain" onClick={() => copy(`${activityTitle} 报名：${shareUrl}`, 'poster-msg')}>
                {copied === 'poster-msg' ? '已复制话术' : '复制话术'}
              </button>
              <button className="btn-primary" onClick={downloadPoster}>
                下载海报 PNG
              </button>
            </div>
            <p className="text-[11px] leading-5 text-slate-400">
              海报为 1080×1440（3:4 竖版）。标题和正文取自「对外文案」的公众号标题与报名页介绍（没有则用活动名和报名须知），
              可直接发到群里或打印张贴。
            </p>
          </div>
        </Modal>
      )}
    </div>
  );
}
