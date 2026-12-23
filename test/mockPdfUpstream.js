// 测试用 mock 02 PDF 上游（Stirling-PDF 路径 /pdf/api/v1/*）与 /api/pdf-gate/quota。
// 只做离线契约校验，不访问真实服务。
import http from 'node:http';

export const MIN_PDF = Buffer.from(
  '%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n' +
  '2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\n' +
  'trailer\n<< /Root 1 0 R >>\n%%EOF\n',
  'ascii',
);

export const ZIP_BYTES = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00, 0x08, 0x00]);
export const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

function parseMultipart(body, contentType) {
  const bm = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(String(contentType || ''));
  if (!bm || !body?.length) return { fields: {}, files: [] };
  const boundary = bm[1] || bm[2];
  const text = body.toString('latin1');
  const fields = {};
  const files = [];
  for (const raw of text.split(`--${boundary}`)) {
    if (!raw || raw === '--\r\n' || raw.startsWith('--')) continue;
    const part = raw.replace(/^\r\n/, '').replace(/\r\n$/, '');
    const sep = part.indexOf('\r\n\r\n');
    if (sep < 0) continue;
    const head = part.slice(0, sep);
    const dataStr = part.slice(sep + 4);
    const name = /name="([^"]*)"/i.exec(head)?.[1] || '';
    const filename = /filename="([^"]*)"/i.exec(head)?.[1];
    const partType = /content-type:\s*([^\r\n]+)/i.exec(head)?.[1] || '';
    if (filename !== undefined) {
      files.push({ name, filename, contentType: partType, data: Buffer.from(dataStr, 'latin1') });
    } else {
      fields[name] = Buffer.from(dataStr, 'latin1').toString('utf8');
    }
  }
  return { fields, files };
}

export async function startMockPdfUpstream(opts = {}) {
  const state = {
    requests: [],
    quotaCalls: 0,
    processingCalls: 0,
    validTokens: opts.validTokens || ['good-token'],
    fail: null,
  };

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const url = new URL(req.url, 'http://127.0.0.1');
      const contentType = String(req.headers['content-type'] || '');
      const auth = String(req.headers.authorization || '');
      const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
      const tokenValid = state.validTokens.includes(token);
      const multipart = req.method === 'POST' ? parseMultipart(body, contentType) : { fields: {}, files: [] };
      state.requests.push({
        method: req.method,
        path: url.pathname,
        headers: { ...req.headers },
        body,
        multipart,
        tokenValid,
      });

      const json = (status, obj) => {
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(obj));
      };
      const file = (mime, buf, filename) => {
        const headers = {
          'Content-Type': mime,
          'Content-Length': String(buf.length),
          'Content-Disposition': `form-data; name="attachment"; filename="${filename}"`,
        };
        res.writeHead(200, headers);
        res.end(buf);
      };

      if (req.method === 'GET' && url.pathname === '/api/pdf-gate/quota') {
        state.quotaCalls += 1;
        if (tokenValid) {
          return json(200, {
            success: true,
            identity: 'u',
            tier: 'free',
            used: 2,
            limit: 50,
            remaining: 48,
            quotaPack: { remaining: 7 },
            packConfig: { credits: 20, calls: 10, maxPacks: 100 },
            resetAt: '2026-12-24T00:00:00.000Z',
          });
        }
        return json(200, { success: true, identity: 'ip', tier: 'guest', used: 1, limit: 10, remaining: 9 });
      }

      if (req.method === 'POST' && url.pathname.startsWith('/pdf/api/v1/')) {
        state.processingCalls += 1;
        if (state.fail) return json(state.fail.status, state.fail.body);
        const ep = url.pathname.slice('/pdf/api/v1/'.length);
        const f = multipart.fields;
        if (ep === 'general/merge-pdfs') return file('application/pdf', MIN_PDF, 'merged.pdf');
        if (ep === 'general/split-pages') return file('application/octet-stream', ZIP_BYTES, 'tiny_split.zip');
        if (ep === 'general/rotate-pdf') return file('application/pdf', MIN_PDF, 'tiny_rotated.pdf');
        if (ep === 'misc/compress-pdf') return file('application/pdf', MIN_PDF, 'tiny_compressed.pdf');
        if (ep === 'convert/pdf/text') {
          if (f.outputFormat === 'rtf') return file('application/rtf', Buffer.from('{\\rtf1 Hello PDF}'), 'tiny.rtf');
          return file('text/plain', Buffer.from('Hello PDF\n'), 'tiny.txt');
        }
        if (ep === 'convert/pdf/word') {
          const ext = f.outputFormat === 'odt' ? 'odt' : 'docx';
          return file('application/octet-stream', Buffer.concat([ZIP_BYTES, Buffer.from(`mock-${ext}`)]), `tiny.${ext}`);
        }
        if (ep === 'convert/pdf/img') {
          if (f.singleOrMultiple === 'single') return file('image/png', TINY_PNG, 'tiny_1.png');
          return file('application/octet-stream', ZIP_BYTES, 'tiny.zip');
        }
        if (ep === 'security/add-watermark') return file('application/pdf', MIN_PDF, 'tiny_watermarked.pdf');
        if (ep === 'security/add-password') return file('application/pdf', MIN_PDF, 'tiny_protected.pdf');
        if (ep === 'security/remove-password') return file('application/pdf', MIN_PDF, 'tiny_unprotected.pdf');
        return json(404, { error: `unknown mock endpoint: ${ep}` });
      }

      return json(404, { error: 'not found' });
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    state,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
