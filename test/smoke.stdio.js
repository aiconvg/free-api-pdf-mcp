#!/usr/bin/env node
// stdio 冒烟：真实拉起 MCP 子进程 + mock 上游，走 SDK initialize/tools/list/tools/call。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { startMockPdfUpstream, MIN_PDF } from './mockPdfUpstream.js';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-mcp-stdio-'));
const mock = await startMockPdfUpstream();
const transport = new StdioClientTransport({
  command: process.execPath,
  args: ['src/index.js'],
  cwd: new URL('..', import.meta.url).pathname,
  env: {
    ...process.env,
    MCP_TRANSPORT: 'stdio',
    FREE_API_BASE_URL: mock.url,
    FREE_API_TOKEN: 'good-token',
    MCP_ARTIFACT_DIR: tmpDir,
    MCP_ARTIFACT_TTL_SEC: '60',
    MCP_INLINE_MAX_BYTES: '1048576',
    LOG_LEVEL: 'error',
  },
  stderr: 'pipe',
});

let failed = 0;
const check = (name, ok, detail = '') => {
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}\n`);
  if (!ok) failed += 1;
};

const client = new Client({ name: 'pdf-stdio-smoke', version: '0.0.1' });
try {
  await client.connect(transport);
  const listed = await client.listTools();
  const tools = listed.tools || [];
  check('tools/list 返回 11 个工具', tools.length === 11, `got ${tools.length}`);
  check('工具名唯一且 schema/注解齐全', new Set(tools.map((t) => t.name)).size === tools.length
    && tools.every((t) => t.inputSchema?.type === 'object' && t.outputSchema && t.annotations));
  check('工具描述非空', tools.every((t) => typeof t.description === 'string' && t.description.length > 20));

  const res = await client.callTool({
    name: 'split_pdf',
    arguments: { file: { base64: MIN_PDF.toString('base64'), filename: 'a.pdf' }, page_numbers: 'all' },
  });
  const out = JSON.parse(res.content?.[0]?.text || '{}');
  check('split_pdf 正常调用返回纯 JSON', !res.isError && out.output?.filename === 'a-split.zip'
    && out.output?.mime === 'application/zip' && out.output?.expires_at
    && res.structuredContent?.output?.artifact_id === out.output.artifact_id);
  check('stdio 产物落盘且小文件返回 Base64', out.output?.file_path && fs.existsSync(out.output.file_path)
    && out.output?.base64 === out.output?.base64 && Buffer.from(out.output.base64, 'base64').equals(Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00, 0x08, 0x00])));

  const q = await client.callTool({ name: 'get_quota', arguments: {} });
  const qj = JSON.parse(q.content?.[0]?.text || '{}');
  check('get_quota 正常调用', !q.isError && qj.identity === 'u' && qj.limit === 50 && qj.quotaPack?.remaining === 7);

  const bad = await client.callTool({ name: 'merge_pdfs', arguments: { files: [{ base64: MIN_PDF.toString('base64') }] } });
  check('merge_pdfs 少于 2 个文件返回 [INVALID_PARAM]', bad.isError === true && (bad.content?.[0]?.text || '').includes('[INVALID_PARAM]'));
  const nonPdf = await client.callTool({
    name: 'split_pdf',
    arguments: { file: { base64: Buffer.from('not a pdf').toString('base64'), filename: 'x.pdf' } },
  });
  check('非 PDF 输入返回 [INVALID_PARAM]', nonPdf.isError === true && (nonPdf.content?.[0]?.text || '').includes('[INVALID_PARAM]'));
  const ssrf = await client.callTool({ name: 'split_pdf', arguments: { file: { url: 'http://127.0.0.1:3001/a.pdf' } } });
  check('内网 URL 返回 [URL_NOT_ALLOWED]', ssrf.isError === true && (ssrf.content?.[0]?.text || '').includes('[URL_NOT_ALLOWED]'));
  const unknown = await client.callTool({ name: 'no_such_tool', arguments: {} });
  check('未知工具返回 [INVALID_PARAM]', unknown.isError === true && (unknown.content?.[0]?.text || '').includes('未知工具'));
} catch (e) {
  check('stdio 冒烟异常', false, e?.stack || String(e));
} finally {
  await client.close().catch(() => {});
  await mock.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
