import { oss } from '../storage.js';
import fs from 'node:fs';
import { safeJson } from './util.js';

// 按生成物自己的版本授权。时间轴保存每个事件的照片，文章只展示封面和最多八张配图。
export function artifactImageIds(art) {
  const content = safeJson(art.content_json, {}) || {};
  let ids = [];
  if (art.kind === 'timeline_page' && Array.isArray(content.events)) {
    ids = content.events.flatMap((event) => Array.isArray(event?.photo_ids) ? event.photo_ids : []);
  } else if (['daily_summary', 'overview'].includes(art.kind) && Array.isArray(content.photo_ids)) {
    const selected = new Set(content.photo_ids.map(Number));
    const images = String(art.html || '').matchAll(/<img\b[^>]*?\bsrc="\/api\/activity\/assets\/(\d+)\/display\?token=__TOKEN__"/g);
    ids = Array.from(images, (match) => Number(match[1])).filter((id) => selected.has(id));
  }
  return new Set(ids.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0));
}

// 只替换文章 img 标签和时间轴照片对象里的原样地址。
export const imageUrlPattern = /(?<=src="|"thumb":"|"full":")\/api\/activity\/assets\/(\d+)\/(thumb|display)\?token=__TOKEN__(?=")/g;

// 逐张流式嵌入，导出长时间轴时只需缓冲当前分块。
export async function* offlineHtml(art, locate) {
  const html = String(art.html || '');
  const allowed = artifactImageIds(art);
  let offset = 0;
  for (const match of html.matchAll(imageUrlPattern)) {
    yield html.slice(offset, match.index);
    const id = Number(match[1]);
    const image = allowed.has(id) ? await locate(id, match[2]) : null;
    if (image) {
      yield `data:${image.mime};base64,`;
      const stream = image.key ? (await (await oss()).getStream(image.key)).stream : fs.createReadStream(image.file);
      yield* stream.setEncoding('base64');
    } else {
      yield 'data:,';
    }
    offset = match.index + match[0].length;
  }
  yield html.slice(offset);
}
