import { useEffect, useRef, useState } from 'react';
import { activityApi, activityMediaUrl, needsSensitiveConfirm, uploadActivityFile } from '../api';
import { ASSET_STATUS_LABELS, KIND_LABELS, fmtDuration, fmtSize } from '../activityTypes';
import type { ActivityDetailData, Asset } from '../activityTypes';

const KIND_ICON: Record<string, string> = { image: '图', audio: '音', video: '视', doc: '文', note: '记', link: '链' };

/** 文件格式：取扩展名大写（IMG_001.jpg → JPG），没有扩展名就用 MIME 子类型兜底 */
function fileExt(a: Asset): string {
  const m = /\.([A-Za-z0-9]+)$/.exec(a.original_name || '');
  if (m) return m[1].toUpperCase();
  const sub = a.mime ? a.mime.split('/')[1] : '';
  return sub ? sub.split(';')[0].toUpperCase() : '—';
}

/** 每种类型配一个底色，扫一眼能区分图片/音频/视频/文档 */
const KIND_TINT: Record<string, string> = {
  image: 'bg-emerald-50 text-emerald-600',
  audio: 'bg-violet-50 text-violet-600',
  video: 'bg-sky-50 text-sky-600',
  doc: 'bg-amber-50 text-amber-600',
  note: 'bg-slate-100 text-slate-500',
  link: 'bg-slate-100 text-slate-500',
};

interface Props {
  data: ActivityDetailData;
  reload: () => void;
  canEdit: boolean;
  onPreview: (asset: Asset) => void;
  initialDay?: number;
}

export default function AssetsTab({ data, reload, canEdit, onPreview, initialDay = 0 }: Props) {
  const { days, assets } = data;
  const [dayFilter, setDayFilter] = useState<number>(initialDay);
  const [uploads, setUploads] = useState<{ name: string; ratio: number }[]>([]);
  const [pending, setPending] = useState<{ key: string; file: File; note: string }[]>([]);
  const [highlight, setHighlight] = useState('');
  const [highlightMsg, setHighlightMsg] = useState('');
  const [msg, setMsg] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);
  const photoRef = useRef<HTMLInputElement>(null);
  const recordRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (initialDay) setDayFilter(initialDay);
  }, [initialDay]);

  const shown = dayFilter ? assets.filter((a) => a.day_id === dayFilter) : assets;
  const dayName = (dayId: number | null) => days.find((d) => d.id === dayId)?.label || '未分组';
  const highlightDay = days.find((d) => d.id === dayFilter) || (days.length === 1 ? days[0] : null);

  useEffect(() => {
    setHighlight(highlightDay?.highlight || '');
    setHighlightMsg('');
    // 只在切换日期时回填，避免处理中的自动刷新冲掉正在写的内容
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [highlightDay?.id]);

  function needsNote(file: File) {
    const type = file.type || '';
    const name = file.name.toLowerCase();
    return type.startsWith('image/') || type.startsWith('audio/') || type.startsWith('video/')
      || /\.(jpe?g|png|gif|webp|heic|mp3|m4a|wav|aac|mp4|mov|webm)$/.test(name);
  }

  function queueFiles(files: FileList | null) {
    if (!files || !files.length) return;
    setMsg('');
    const next = Array.from(files).map((file) => ({
      key: `${file.name}-${file.size}-${file.lastModified}-${Math.random().toString(36).slice(2, 6)}`,
      file,
      note: '',
    }));
    setPending((list) => [...list, ...next]);
  }

  async function startUpload() {
    if (!pending.length) return;
    const missing = pending.filter((item) => needsNote(item.file) && !item.note.trim());
    if (missing.length) {
      setMsg(`请先为${missing.map((item) => item.file.name).join('、')}填写说明。人物照片要写上是谁、在什么场合。`);
      return;
    }
    setMsg('');
    const batch = pending;
    setPending([]);
    for (const item of batch) {
      setUploads((u) => [...u, { name: item.file.name, ratio: 0 }]);
      try {
        await uploadActivityFile(data.activity.id, item.file, {
          dayId: dayFilter || highlightDay?.id || null,
          note: item.note.trim(),
          onProgress: (ratio) => setUploads((u) => u.map((x) => (x.name === item.file.name ? { ...x, ratio } : x))),
        });
      } catch (e) {
        setPending(list => [...list,item]);
        setMsg(`${item.file.name}：${(e as Error).message}`);
      } finally {
        setUploads((u) => u.filter((x) => x.name !== item.file.name));
      }
    }
    reload();
  }

  async function saveHighlight() {
    if (!highlightDay) return;
    const next = highlight.trim();
    if (next === (highlightDay.highlight || '')) return;
    setHighlightMsg('');
    try {
      await activityApi(`/activities/${data.activity.id}/days/${highlightDay.id}/highlight`, {
        method: 'PUT',
        body: JSON.stringify({ highlight: next }),
      });
      setHighlightMsg('当日重点已保存');
      reload();
    } catch (e) {
      setHighlightMsg((e as Error).message);
    }
  }

  async function setPublic(asset: Asset, on: boolean, confirmSensitive = false) {
    try {
      await activityApi(`/assets/${asset.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ pub_visible: on, confirm_sensitive: confirmSensitive }),
      });
      reload();
    } catch (e) {
      if (on && !confirmSensitive && needsSensitiveConfirm(e) && window.confirm((e as Error).message)) {
        return setPublic(asset, true, true);
      }
      setMsg((e as Error).message);
    }
  }

  async function saveCaption(asset: Asset, note: string, confirmSensitive = false) {
    const next = note.trim();
    if (next === (asset.note || '')) return;
    try {
      await activityApi(`/assets/${asset.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ note: next, confirm_sensitive: confirmSensitive }),
      });
      reload();
    } catch (e) {
      if (!confirmSensitive && needsSensitiveConfirm(e) && window.confirm((e as Error).message)) {
        return saveCaption(asset, note, true);
      }
      setMsg((e as Error).message);
    }
  }

  async function removeAsset(asset: Asset) {
    if (!confirm(`删除「${asset.original_name}」？删除后不可恢复。`)) return;
    try {
      await activityApi(`/assets/${asset.id}`, { method: 'DELETE' });
      reload();
    } catch (e) {
      setMsg((e as Error).message);
    }
  }

  return (
    <div className="space-y-4">
      {canEdit && (
        <div
          className="card border-2 border-dashed border-slate-200"
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            queueFiles(e.dataTransfer.files);
          }}
        >
          <div className="flex flex-wrap items-center gap-2">
            <div className="mr-auto">
              <div className="text-sm font-medium text-slate-700">上传素材</div>
              <div className="text-xs text-slate-400">
                图片、音频、视频必须填写说明后再上传，人物照片请写上是谁、在什么场合。文档可以不写。
                {dayFilter ? `（归入 ${dayName(dayFilter)}）` : ''}
              </div>
            </div>
            <input ref={photoRef} type="file" accept="image/*,video/*" capture="environment" className="hidden" onChange={(e) => { queueFiles(e.target.files); e.target.value = ''; }} />
            <input ref={recordRef} type="file" accept="audio/*" capture className="hidden" onChange={(e) => { queueFiles(e.target.files); e.target.value = ''; }} />
            <input ref={fileRef} type="file" multiple className="hidden" onChange={(e) => { queueFiles(e.target.files); e.target.value = ''; }} />
            <button className="btn-plain" onClick={() => photoRef.current?.click()}>
              拍照 / 录像
            </button>
            <button className="btn-plain" onClick={() => recordRef.current?.click()}>
              录音
            </button>
            <button className="btn-primary" onClick={() => fileRef.current?.click()}>
              选择文件
            </button>
          </div>
          {pending.length > 0 && (
            <div className="mt-3 space-y-3">
              {pending.map((item) => (
                <div key={item.key} className="rounded-lg bg-slate-50 px-3 py-2">
                  <div className="flex items-center gap-2">
                    <div className="min-w-0 flex-1 truncate text-sm text-slate-700">{item.file.name}</div>
                    <button className="text-xs text-slate-400 hover:text-red-500" onClick={() => setPending((list) => list.filter((x) => x.key !== item.key))}>
                      移除
                    </button>
                  </div>
                  <textarea
                    className="input mt-2 h-16 text-sm"
                    placeholder={needsNote(item.file) ? '必填：这段素材是什么。人物照片写上是谁、在什么场合、在做什么' : '可选：这份文件是什么'}
                    value={item.note}
                    onChange={(e) => setPending((list) => list.map((x) => (x.key === item.key ? { ...x, note: e.target.value } : x)))}
                  />
                </div>
              ))}
              <button className="btn-primary" onClick={startUpload}>开始上传</button>
            </div>
          )}
          {uploads.length > 0 && (
            <div className="mt-3 space-y-2">
              {uploads.map((u) => (
                <div key={u.name}>
                  <div className="flex items-center justify-between text-xs text-slate-500">
                    <span className="truncate">{u.name}</span>
                    <span>{Math.round(u.ratio * 100)}%</span>
                  </div>
                  <div className="mt-1 h-1.5 w-full rounded bg-slate-100">
                    <div className="h-1.5 rounded bg-ad-600 transition-all" style={{ width: `${u.ratio * 100}%` }} />
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {msg && <div className="rounded-lg bg-red-50 px-4 py-2 text-sm text-red-600">{msg}</div>}

      {canEdit && highlightDay && (
        <div className="card">
          <div className="text-sm font-medium text-slate-700">当日重点 · {highlightDay.label}</div>
          <p className="mt-1 text-xs text-slate-400">选填。写这一天真正要突出的事。生成总结、宣传文案、政府汇报和时间轴时都会优先参考。</p>
          <textarea
            className="input mt-2 h-24"
            placeholder="例如：上午签到后强调了合规底线，下午闭卷考核，80 分及格。"
            value={highlight}
            onChange={(e) => setHighlight(e.target.value)}
          />
          <div className="mt-2 flex items-center gap-3">
            <button className="btn-primary" onClick={saveHighlight}>保存当日重点</button>
            {highlightMsg && <span className={`text-sm ${highlightMsg === '当日重点已保存' ? 'text-emerald-600' : 'text-red-600'}`}>{highlightMsg}</span>}
          </div>
        </div>
      )}
      {canEdit && !highlightDay && days.length > 1 && (
        <p className="text-xs text-slate-400">先选择某一天，再写这一天的重点。</p>
      )}

      <div className="card">
        <div className="flex flex-wrap items-center gap-2">
          {days.length <= 6 ? (
            <>
              <button
                className={`rounded-lg px-3 py-1.5 text-sm ${dayFilter === 0 ? 'bg-blue-600 text-white' : 'text-slate-600 hover:bg-slate-100'}`}
                onClick={() => setDayFilter(0)}
              >
                全部（{assets.length}）
              </button>
              {days.map((d) => {
                const n = assets.filter((a) => a.day_id === d.id).length;
                return (
                  <button
                    key={d.id}
                    className={`rounded-lg px-3 py-1.5 text-sm ${dayFilter === d.id ? 'bg-blue-600 text-white' : 'text-slate-600 hover:bg-slate-100'}`}
                    onClick={() => setDayFilter(d.id)}
                  >
                    {d.label}（{n}）
                  </button>
                );
              })}
            </>
          ) : (
            // 天数多的时候按钮会排成好几行，改成下拉
            <div className="flex flex-wrap items-center gap-2">
              <select className="select w-64" value={dayFilter} onChange={(e) => setDayFilter(Number(e.target.value))}>
                <option value={0}>全部（{assets.length}）</option>
                {days.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.label}（{assets.filter((a) => a.day_id === d.id).length}）
                  </option>
                ))}
              </select>
              <span className="text-xs text-slate-400">共 {days.length} 天，按天筛选</span>
            </div>
          )}
        </div>

        {shown.length === 0 ? (
          <p className="mt-6 text-center text-sm text-slate-400">这一天还没有素材，上传后 AI 会自动处理。</p>
        ) : (
          <div className="mt-4 overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-slate-100 text-left text-xs text-slate-400">
                  <th className="py-2 pr-3 font-normal">文件</th>
                  <th className="py-2 pr-3 font-normal">格式</th>
                  <th className="hidden py-2 pr-3 font-normal sm:table-cell">大小</th>
                  <th className="hidden py-2 pr-3 font-normal sm:table-cell">所属分段</th>
                  <th className="py-2 pr-3 font-normal">状态</th>
                  <th className="py-2 pr-3 font-normal">公开</th>
                  <th className="py-2 font-normal">操作</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((a) => (
                  <tr key={a.id} className="border-b border-slate-50 hover:bg-slate-50">
                    <td className="py-2 pr-3">
                      <button className="flex items-center gap-2.5 text-left" onClick={() => onPreview(a)} title={a.original_name}>
                        <span className={`flex h-9 w-9 shrink-0 items-center justify-center overflow-hidden rounded-lg ${KIND_TINT[a.kind] || 'bg-slate-100 text-slate-500'}`}>
                          {a.kind === 'image' && a.has_thumb ? (
                            <img src={activityMediaUrl(a.id, 'thumb')} alt="" className="h-full w-full object-cover" loading="lazy" />
                          ) : (
                            <span className="text-xs font-bold">{KIND_ICON[a.kind]}</span>
                          )}
                        </span>
                        <span className="min-w-0">
                          <span className="block max-w-[240px] truncate text-slate-700 sm:max-w-[360px]">{a.original_name}</span>
                          <span className="block text-[11px] text-slate-400">
                            {KIND_LABELS[a.kind]}
                            {a.duration ? ` · ${fmtDuration(a.duration)}` : ''}
                            {a.note ? ` · ${a.note}` : ''}
                          </span>
                        </span>
                      </button>
                    </td>
                    <td className="py-2 pr-3">
                      <span className="inline-block rounded bg-slate-100 px-1.5 py-0.5 text-[11px] font-medium tabular-nums text-slate-600">{fileExt(a)}</span>
                    </td>
                    <td className="hidden py-2 pr-3 tabular-nums text-slate-500 sm:table-cell">{fmtSize(a.size)}</td>
                    <td className="hidden max-w-[140px] truncate py-2 pr-3 text-slate-500 sm:table-cell">{dayName(a.day_id)}</td>
                    <td className="py-2 pr-3">
                      {a.status === 'ready' ? (
                        <span className="text-xs text-slate-400">就绪</span>
                      ) : (
                        <span
                          className={`inline-block rounded px-1.5 py-0.5 text-[11px] text-white ${
                            a.status === 'failed' ? 'bg-red-600' : a.status === 'processing' ? 'bg-amber-500' : 'bg-slate-500'
                          }`}
                          title={a.status_note || undefined}
                        >
                          {ASSET_STATUS_LABELS[a.status]}
                        </span>
                      )}
                    </td>
                    <td className="py-2 pr-3">
                      {a.kind === 'image' ? (
                        <div className="flex flex-col gap-1">
                          <label className="flex items-center gap-1 text-xs text-slate-600">
                            <input
                              type="checkbox"
                              checked={Boolean(a.pub_visible)}
                              disabled={!canEdit}
                              onChange={(e) => setPublic(a, e.target.checked)}
                            />
                            公开
                          </label>
                        </div>
                      ) : (
                        <span className="text-xs text-slate-300">—</span>
                      )}
                    </td>
                    <td className="py-2">
                      <div className="flex items-center gap-2">
                        <button className="text-xs text-blue-700 hover:underline" onClick={() => onPreview(a)}>
                          预览
                        </button>
                        {canEdit && ['image', 'audio', 'video', 'doc'].includes(a.kind) && (
                          <input
                            className="input h-7 w-40 text-xs"
                            defaultValue={a.note || ''}
                            key={`note-${a.id}-${a.note || ''}`}
                            placeholder={a.kind === 'doc' ? '文件说明，可选' : '素材说明'}
                            onBlur={(e) => saveCaption(a, e.target.value)}
                          />
                        )}
                        {canEdit && (
                          <button className="text-xs text-slate-400 hover:text-red-500 hover:underline" onClick={() => removeAsset(a)}>
                            删除
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
