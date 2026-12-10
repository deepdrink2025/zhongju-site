import { mediaMime } from '../fileTypes.js';
import { cloudKey } from '../storage.js';
import fsp from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';

/** 只按解码器识别的栅格格式设置内联响应类型，旧数据走同样的检查。 */
export async function rasterMime(file) {
  const types = { jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', heif: 'image/heif' };
  try {
    const { format } = await sharp(file).metadata();
    return types[format] || null;
  } catch {
    return null;
  }
}

export async function isPdf(file) {
  const handle = await fsp.open(file, 'r');
  try {
    const header = Buffer.alloc(8);
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    return bytesRead === 8 && /^%PDF-[12]\.\d$/.test(header.toString('ascii'));
  } finally {
    await handle.close();
  }
}

export async function localMediaMime(file,kind) {
  const handle = await fsp.open(file,'r');
  try {
    const buf = Buffer.alloc(256);
    const {bytesRead} = await handle.read(buf,0,buf.length,0);
    return mediaMime(buf.subarray(0,bytesRead),kind);
  } finally { await handle.close(); }
}

export async function imageVariant(dir, asset, variant) {
  if (asset.kind !== 'image') return null;
  const name = (variant === 'thumb' ? asset.thumb_name : asset.playback_name) || asset.stored_name;
  if (cloudKey(name)) {
    const mime = name === asset.stored_name ? asset.mime : 'image/jpeg';
    return /^image\/(jpeg|png|gif|webp|heif|heic|bmp)$/.test(mime) ? { key: name, mime } : null;
  }
  const file = path.join(dir, name);
  const mime = await rasterMime(file);
  return mime ? { file, mime } : null;
}
