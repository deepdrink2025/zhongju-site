/**
 * 媒体处理：ffmpeg / ffprobe / sharp 封装
 * - 服务器未安装 ffmpeg 时抛 MediaError(code='ffmpeg_missing')，由队列标记失败并给出可读提示
 * - 所有子进程带超时，避免 2 小时视频卡死 worker
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';

export class MediaError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/**
 * ffmpeg / ffprobe 可执行文件解析，按顺序取第一个能跑的：
 * 1. 环境变量 FFMPEG_PATH / FFPROBE_PATH（显式指定）；
 * 2. 系统 PATH 里的 ffmpeg（生产镜像 apk add ffmpeg）；
 * 3. ffmpeg-static / ffprobe-static 包内静态二进制（仅本地开发装了才生效，
 *    未安装时动态 import 失败会静默跳过，生产 --omit=dev 不打镜像体积）。
 */
async function loadStaticBins() {
  const out = { ffmpeg: null, ffprobe: null };
  try {
    const m = await import('ffmpeg-static');
    if (m.default && fs.existsSync(m.default)) out.ffmpeg = m.default;
  } catch {
    /* 包未安装 */
  }
  try {
    const m = await import('ffprobe-static');
    const p = m.default?.path;
    if (p && fs.existsSync(p)) out.ffprobe = p;
  } catch {
    /* 包未安装 */
  }
  return out;
}

function probeBin(bin) {
  return new Promise((resolve) => {
    let done = false;
    try {
      const p = spawn(bin, ['-version'], { stdio: 'ignore' });
      p.on('error', () => {
        if (!done) {
          done = true;
          resolve(false);
        }
      });
      p.on('close', (code) => {
        if (!done) {
          done = true;
          resolve(code === 0);
        }
      });
    } catch {
      resolve(false);
    }
  });
}

/** null = 还没探测过；false = 都不可用；字符串 = 可用的可执行文件路径 */
let ffmpegBin = null;
let ffprobeBin = null;

async function resolveBin(kind) {
  const cached = kind === 'ffmpeg' ? ffmpegBin : ffprobeBin;
  if (cached !== null) return cached;
  const statics = await loadStaticBins();
  const candidates = [kind === 'ffmpeg' ? process.env.FFMPEG_PATH : process.env.FFPROBE_PATH, kind, kind === 'ffmpeg' ? statics.ffmpeg : statics.ffprobe].filter(
    Boolean
  );
  let found = false;
  for (const c of candidates) {
    if (await probeBin(c)) {
      found = c;
      break;
    }
  }
  if (kind === 'ffmpeg') ffmpegBin = found;
  else ffprobeBin = found;
  return found;
}

export async function hasFfmpeg() {
  return Boolean(await resolveBin('ffmpeg'));
}

function run(cmd, args, timeoutMs = 30 * 60 * 1000) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new MediaError('timeout', `${cmd} 处理超时`));
    }, timeoutMs);
    child.stdout.on('data', (d) => (out += d.toString()));
    child.stderr.on('data', (d) => {
      err += d.toString();
      if (err.length > 8000) err = err.slice(-8000);
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      if (e.code === 'ENOENT') reject(new MediaError('ffmpeg_missing', '服务器未安装 ffmpeg'));
      else reject(new MediaError('spawn_failed', e.message));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve({ out, err });
      else reject(new MediaError('ffmpeg_failed', `${cmd} 退出码 ${code}：${err.slice(-500)}`));
    });
  });
}

async function requireFfmpeg() {
  const bin = await resolveBin('ffmpeg');
  if (!bin) throw new MediaError('ffmpeg_missing', '服务器未安装 ffmpeg，无法处理音视频');
  return bin;
}

async function requireFfprobe() {
  const bin = await resolveBin('ffprobe');
  if (!bin) throw new MediaError('ffmpeg_missing', '服务器未安装 ffprobe');
  return bin;
}

/** 探测时长/分辨率，失败返回 null 而不抛错 */
export async function probe(file) {
  try {
    const bin = await requireFfprobe();
    const { out } = await run(
      bin,
      ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-show_entries', 'format=duration', '-of', 'json', file],
      60000
    );
    const data = JSON.parse(out || '{}');
    const v = (data.streams || [])[0] || {};
    const duration = Number(data.format?.duration);
    return {
      duration: Number.isFinite(duration) ? Math.round(duration * 100) / 100 : null,
      width: v.width || null,
      height: v.height || null,
    };
  } catch {
    // 纯音频没有视频流时 ffprobe 可能返回空，再试一次只取时长
    try {
      const bin = await requireFfprobe();
      const { out } = await run(bin, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'json', file], 60000);
      const duration = Number(JSON.parse(out || '{}').format?.duration);
      return { duration: Number.isFinite(duration) ? Math.round(duration * 100) / 100 : null, width: null, height: null };
    } catch {
      return null;
    }
  }
}

/** 生成 720p H.264 播放版：浏览器可直接播放，移动端流量友好 */
export async function toPlayback(input, output, onProgress) {
  const bin = await requireFfmpeg();
  await run(bin, [
    '-y', '-i', input,
    '-vf', "scale='min(1280,iw)':-2",
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '26',
    '-c:a', 'aac', '-b:a', '96k',
    '-movflags', '+faststart',
    output,
  ], 60 * 60 * 1000);
  onProgress?.();
  return output;
}

/** 抽音轨转 16k 单声道 mp3：ASR 最省成本、最稳的输入形态 */
export async function toAudio(input, output) {
  const bin = await requireFfmpeg();
  await run(bin, ['-y', '-i', input, '-vn', '-ac', '1', '-ar', '16000', '-b:a', '64k', output], 40 * 60 * 1000);
  return output;
}

/**
 * 长音频切片（默认 10 分钟/片）：云端 ASR 对单次时长有上限，切片后并行转写再按时间轴合并。
 * 返回 [{ file, offset }]，offset 为该片在原音频中的起始秒数。
 */
export async function sliceAudio(input, outDir, seconds = 600) {
  const bin = await requireFfmpeg();
  await fsp.mkdir(outDir, { recursive: true });
  const pattern = path.join(outDir, 'part-%03d.mp3');
  await run(bin, [
    '-y', '-i', input,
    '-f', 'segment', '-segment_time', String(seconds),
    '-c', 'copy', pattern,
  ], 20 * 60 * 1000);
  const names = (await fsp.readdir(outDir)).filter((n) => n.endsWith('.mp3')).sort();
  return names.map((n, i) => ({ file: path.join(outDir, n), offset: i * seconds }));
}

/**
 * 压缩结果明显更小才留下，并删掉更大的那一份。
 * 图片、录音、视频都只保留一份主文件，避免原片和压缩版叠在磁盘上。
 */
export async function adoptSmallerFile(dir, originalName, smallerName) {
  const original = path.join(dir, originalName);
  const smaller = path.join(dir, smallerName);
  const [rawStat, smallStat] = await Promise.all([fsp.stat(original), fsp.stat(smaller)]);
  if (!smallStat.size || smallStat.size >= rawStat.size) {
    if (smallerName !== originalName) await fsp.unlink(smaller).catch(() => {});
    return { replaced: false, size: rawStat.size, name: originalName };
  }
  await fsp.unlink(original);
  return { replaced: true, size: smallStat.size, name: smallerName };
}

/** 图片两档尺寸：缩略图 / 展示图。展示图更小则替换原图 */
export async function makeImageDerivatives(inputPath, outDir, baseName) {
  await fsp.mkdir(outDir, { recursive: true });
  const thumb = path.join(outDir, `t_${baseName}.jpg`);
  const display = path.join(outDir, `d_${baseName}.jpg`);
  const img = sharp(inputPath, { failOn: 'none' }).rotate();
  const meta = await img.metadata();
  await img.clone().resize({ width: 480, withoutEnlargement: true }).jpeg({ quality: 80 }).toFile(thumb);
  await img.clone().resize({ width: 1600, withoutEnlargement: true }).jpeg({ quality: 82 }).toFile(display);
  return {
    thumb: path.basename(thumb),
    display: path.basename(display),
    width: meta.width || null,
    height: meta.height || null,
  };
}

/** 视频封面：取第 1 秒一帧作为占位缩略图（M1 用；M2 换成关键帧打分） */
export async function videoPoster(input, output) {
  const bin = await requireFfmpeg();
  await run(bin, ['-y', '-ss', '1', '-i', input, '-frames:v', '1', '-vf', 'scale=480:-2', output], 120000);
  return output;
}

/** 清理临时目录，忽略错误 */
export async function rmQuiet(target) {
  await fsp.rm(target, { recursive: true, force: true }).catch(() => {});
}
