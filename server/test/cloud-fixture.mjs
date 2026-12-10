import http from 'node:http';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';

// 使用真实 OSS SDK 发出 HTTP 请求。测试端点只模拟本项目用到的数据操作。
export async function cloudFixture() {
  const types = new Map();
  const objects = new Map(),
    uploads = new Map(),
    jobs = new Map(),
    submitted = [];
  const etag = (b) => '"' + createHash('md5').update(b).digest('hex') + '"';
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost'),
        key = decodeURIComponent(url.pathname.slice(1)),
        q = url.searchParams;
      if (req.headers.origin && new URL(req.headers.origin).hostname === '127.0.0.1') {
        res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
        res.setHeader('Access-Control-Allow-Methods', 'GET,HEAD,POST,PUT');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Range');
        res.setHeader('Access-Control-Expose-Headers', 'ETag,Content-Length,Content-Range,Accept-Ranges');
      }
      if (req.method === 'OPTIONS') {
        res.writeHead(204);
        return res.end();
      }
      const chunks = [];
      for await (const b of req) chunks.push(b);
      const body = Buffer.concat(chunks);
      const xml = (tag, fields) => {
        res.setHeader('Content-Type', 'application/xml');
        res.end('<' + tag + '>' + fields + '</' + tag + '>');
      };
      if (req.headers['content-type']?.includes('x-www-form-urlencoded')) {
        const p = new URLSearchParams(body.toString()),
          action = p.get('Action');
        const json = (data) => {
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify(data));
        };
        if (action === 'SubmitSyncMediaInfoJob')
          return json({
            MediaInfoJob: {
              MediaInfoProperty: {
                FileBasicInfo: { Duration: '2', FormatName: 'mov,mp4', Width: '640', Height: '360' },
                VideoStreamInfoList: [{ CodecName: 'h264' }],
                AudioStreamInfoList: [],
              },
            },
          });
        if (action === 'SubmitMediaConvertJob') {
          const c = JSON.parse(p.get('Config')),
            g = c.OutputGroups[0];
          const out =
            new URL(g.GroupConfig.OutputFileBase.Media).pathname.slice(1) + g.Outputs[0].OutputFileName;
          const input = new URL(c.Inputs[0].InputFile.Media).pathname.slice(1);
          objects.set(out, objects.get(input));
          submitted.push(p.get('ClientToken'));
          const id = randomUUID();
          jobs.set(id, { out });
          return json({ Job: { JobId: id } });
        }
        if (action === 'GetMediaConvertJob') return json({ Job: { State: 'Success' } });
        if (action === 'SubmitSnapshotJob') {
          const config = JSON.parse(p.get('TemplateConfig'));
          assert.equal(config.TemplateId, 'poster');
          assert.equal(config.OverwriteParams.Count, 1);
          objects.set(
            new URL(JSON.parse(p.get('Output')).Media).pathname.slice(1),
            Buffer.from('sample poster')
          );
          return json({ JobId: randomUUID() });
        }
        if (action === 'GetSnapshotJob') return json({ SnapshotJob: { Status: 'Success' } });
        throw Error('unknown IMS action ' + action);
      }
      if (req.method === 'POST' && req.headers['content-type']?.startsWith('multipart/form-data')) {
        const form = await new Response(body, {
          headers: { 'Content-Type': req.headers['content-type'] },
        }).formData();
        const policy = JSON.parse(Buffer.from(form.get('policy'), 'base64'));
        assert.ok(form.has('x-oss-signature') && !req.headers.authorization);
        assert.ok(policy.conditions.some((c) => c.key === form.get('key')));
        const data = Buffer.from(await form.get('file').arrayBuffer());
        const range = policy.conditions.find((c) => c[0] === 'content-length-range');
        assert.ok(data.length >= range[1] && data.length <= range[2]);
        objects.set(form.get('key'), data);
        res.writeHead(204);
        return res.end();
      }
      if (req.method === 'POST' && q.has('uploads')) {
        const id = randomUUID();
        uploads.set(id, new Map());
        return xml('InitiateMultipartUploadResult', '<UploadId>' + id + '</UploadId>');
      }
      if (q.has('uploadId')) {
        const parts = uploads.get(q.get('uploadId'));
        if (!parts) {
          res.writeHead(404);
          return res.end();
        }
        if (req.method === 'PUT') {
          parts.set(Number(q.get('partNumber')), body);
          res.setHeader('ETag', etag(body));
          return res.end();
        }
        if (req.method === 'GET')
          return xml(
            'ListPartsResult',
            '<IsTruncated>false</IsTruncated>' +
              [...parts]
                .map(
                  ([n, b]) =>
                    `<Part><PartNumber>${n}</PartNumber><Size>${b.length}</Size><ETag>${etag(b)}</ETag></Part>`
                )
                .join('')
          );
        if (req.method === 'POST') {
          objects.set(key, Buffer.concat([...parts.entries()].sort(([a], [b]) => a - b).map((x) => x[1])));
          uploads.delete(q.get('uploadId'));
          return xml('CompleteMultipartUploadResult', '<ETag>"completed"</ETag>');
        }
        if (req.method === 'DELETE') {
          uploads.delete(q.get('uploadId'));
          res.writeHead(204);
          return res.end();
        }
      }
      if (req.method === 'PUT') {
        types.set(key, req.headers['content-type'] || 'application/octet-stream');
        if (req.headers['x-oss-copy-source']) {
          const source = decodeURIComponent(req.headers['x-oss-copy-source']).split('/').slice(2).join('/');
          assert.ok(objects.has(source));
          objects.set(key, objects.get(source));
          return xml('CopyObjectResult', '<ETag>"copy"</ETag>');
        }
        objects.set(key, body);
        res.setHeader('ETag', etag(body));
        return res.end();
      }
      if (req.method === 'DELETE') {
        objects.delete(key);
        res.writeHead(204);
        return res.end();
      }
      if (!objects.has(key)) {
        res.writeHead(404);
        return res.end();
      }
      const b = objects.get(key);
      if (q.has('response-content-type')) {
        res.writeHead(400);
        return res.end('InvalidRequest');
      }
      res.setHeader('content-type', types.get(key) || 'application/octet-stream');
      if (q.has('response-content-disposition'))
        res.setHeader('content-disposition', q.get('response-content-disposition'));
      const range = req.headers.range?.match(/^bytes=(\d+)-(\d+)$/);
      const data = range ? b.subarray(+range[1], +range[2] + 1) : b;
      res.setHeader('content-length', data.length);
      res.statusCode = range ? 206 : 200;
      res.end(req.method === 'HEAD' ? undefined : data);
    } catch (e) {
      console.error('[cloud fixture]', e.message);
      res.statusCode = 500;
      res.end();
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const origin = 'http://127.0.0.1:' + server.address().port;
  Object.assign(process.env, {
    OSS_PUBLIC_ORIGIN: origin,
    OSS_ENDPOINT: origin,
    OSS_BUCKET: 'fixture-bucket',
    OSS_REGION: 'cn-shanghai',
    IMS_ENDPOINT: origin,
    IMS_VIDEO_TEMPLATE: 'video',
    IMS_AUDIO_TEMPLATE: 'audio',
    IMS_SNAPSHOT_TEMPLATE: 'poster',
    ALIBABA_CLOUD_ACCESS_KEY_ID: 'fixture',
    ALIBABA_CLOUD_ACCESS_KEY_SECRET: 'fixture',
  });
  delete process.env.ALIBABA_CLOUD_SECURITY_TOKEN;
  return {
    objects,
    uploads,
    submitted,
    close: () =>
      new Promise((r) => {
        server.close(r);
        server.closeAllConnections();
      }),
  };
}

export function uploadClient(base, token) {
  const request = async (path, method = 'GET', data) => {
    const res = await fetch(base + '/api/uploads' + path, {
      method,
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: data ? JSON.stringify(data) : undefined,
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const small = async (spec, bytes) => {
    const init = await request('', 'POST', { ...spec, size: bytes.length });
    if (init.status !== 200) return init;
    const path = '/' + init.body.id;
    const {
      body: { form },
    } = await request(path);
    const fd = new FormData();
    for (const [k, v] of Object.entries(form.fields)) fd.append(k, v);
    fd.append('file', new Blob([bytes]), spec.name);
    assert.equal((await fetch(form.url, { method: 'POST', body: fd })).status, 204);
    return request(path + '/complete', 'POST');
  };
  return { request, small };
}
