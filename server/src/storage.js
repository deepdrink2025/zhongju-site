import OSS from 'ali-oss';
import credentials from '@alicloud/credentials';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { PassThrough, Transform } from 'node:stream';

export const cloudKey = (key) => typeof key === 'string' && key.startsWith('objects/');
export const configured = () => Boolean(process.env.OSS_BUCKET && process.env.OSS_REGION);
export const problem = (status, message) => Object.assign(new Error(message), { status });
let provider;
export async function cloudCredentials() {
  provider ??= new credentials.default();
  return provider.getCredential();
}

export async function oss(publicEndpoint = false) {
  if (!configured()) throw problem(503, '请配置 OSS 存储');
  const c = await cloudCredentials();
  const endpoint = publicEndpoint ? process.env.OSS_PUBLIC_ORIGIN : process.env.OSS_ENDPOINT;
  return new OSS({
    bucket: process.env.OSS_BUCKET,
    region: 'oss-' + process.env.OSS_REGION,
    secure: true,
    authorizationV4: true,
    accessKeyId: c.accessKeyId,
    accessKeySecret: c.accessKeySecret,
    stsToken: c.securityToken || undefined,
    ...(endpoint && { endpoint, cname: publicEndpoint || endpoint === process.env.OSS_PUBLIC_ORIGIN }),
    ...(!publicEndpoint &&
      !endpoint &&
      process.env.OSS_PUBLIC_ORIGIN && { endpoint: process.env.OSS_PUBLIC_ORIGIN, cname: true }),
  });
}

export async function postGrant(key, size) {
  const client = await oss(true);
  const now = new Date();
  const date = now.toISOString().replace(/[-:]|\.\d{3}/g, '');
  const credential = [
    client.options.accessKeyId,
    date.slice(0, 8),
    process.env.OSS_REGION,
    'oss',
    'aliyun_v4_request',
  ].join('/');
  const fields = {
    key,
    'x-oss-signature-version': 'OSS4-HMAC-SHA256',
    'x-oss-date': date,
    'x-oss-credential': credential,
    'x-oss-content-type': 'application/octet-stream',
  };
  if (client.options.stsToken) fields['x-oss-security-token'] = client.options.stsToken;
  const policy = JSON.stringify({
    expiration: new Date(+now + 300000).toISOString(),
    conditions: [
      { bucket: client.options.bucket },
      ...Object.entries(fields).map(([k, v]) => ({ [k]: v })),
      ['content-length-range', size, size],
    ],
  });
  return {
    url: new URL(process.env.OSS_PUBLIC_ORIGIN || client.generateObjectUrl(key)).origin,
    fields: {
      ...fields,
      policy: Buffer.from(policy).toString('base64'),
      'x-oss-signature': client.signPostObjectPolicyV4(policy, now),
    },
  };
}

export async function readUrl(key, mime, name, disposition = 'attachment', ttl = 300) {
  const client = await oss(true);
  const encoded = encodeURIComponent(name || 'file').replace(
    /['()*]/g,
    (c) => '%' + c.charCodeAt(0).toString(16)
  );
  return client.signatureUrlV4(
    'GET',
    ttl,
    {
      queries: {
        'response-content-type': mime || 'application/octet-stream',
        'response-content-disposition': disposition + '; filename="file"; filename*=UTF-8\'\'' + encoded,
        'response-cache-control': 'private, no-store',
      },
    },
    key
  );
}

export async function sendObject(res, ...args) {
  const url = await readUrl(...args);
  res.set('Cache-Control', 'private, no-store').set('Referrer-Policy', 'no-referrer');
  if (res.req.get('X-File-Location') === '1' || res.req.get('X-Media-Location') === '1')
    return res.json({ url, expiresAt: Date.now() + 1000 * (args[4] || 300) });
  return res.redirect(302, url);
}

export async function sendExport(res, content, mime, name) {
  const key = 'exports/' + randomUUID();
  const client = await oss();
  if (Buffer.isBuffer(content)) await client.put(key, content, { mime });
  else await client.putStream(key, content, { mime });
  res.removeHeader('Content-Type');
  res.removeHeader('Content-Disposition');
  res.removeHeader('Content-Length');
  return sendObject(res, key, mime, name);
}

export async function sendWorkbook(res, workbook, name) {
  const stream = new PassThrough();
  try {
    await Promise.all([
      sendExport(res, stream, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', name),
      workbook.xlsx.write(stream),
    ]);
  } finally {
    stream.destroy();
  }
}

export async function objectHead(client, key) {
  try {
    return (await client.head(key)).res.headers;
  } catch (e) {
    if (e.status === 404) return null;
    throw e;
  }
}

export async function withLocalInput(key, legacyPath, maxBytes, callback) {
  if (!cloudKey(key)) return callback(legacyPath);
  const client = await oss();
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'zj-input-'));
  const file = path.join(dir, 'input' + path.extname(key));
  try {
    const { stream } = await client.getStream(key);
    let bytes = 0;
    const limit = new Transform({
      transform(chunk, _, done) {
        bytes += chunk.length;
        done(bytes > maxBytes ? problem(413, '处理文件超过上限') : null, chunk);
      },
    });
    await pipeline(stream, limit, createWriteStream(file, { flags: 'wx' }));
    return await callback(file);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

export async function queueRemove(db, keys) {
  for (const key of new Set(keys.filter(cloudKey))) {
    await db.query('INSERT IGNORE INTO oss_deletions (object_key) VALUES (?)', [key]);
  }
}
