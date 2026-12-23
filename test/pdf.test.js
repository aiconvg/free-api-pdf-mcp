#!/usr/bin/env node
// PDF MCP 单测（离线 mock 上游）：10 个 PDF 工具 + 额度、multipart 契约、错误映射、鉴权、安全与 TTL。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { startMockPdfUpstream, MIN_PDF, TINY_PNG } from './mockPdfUpstream.js';
import { createContext } from '../src/context.js';
import { createArtifactStore } from '../src/lib/artifacts.js';
import { isPrivateIp, fetchPublicUrl } from '../src/lib/ssrf.js';
import { resolveFileInput } from '../src/lib/fileInput.js';
import { ToolError } from '../src/lib/errors.js';
import {
  TOOLS,
  mergePdfsTool,
  splitPdfTool,
  compressPdfTool,
  rotatePdfTool,
  convertPdfToTextTool,
  convertPdfToWordTool,
  convertPdfToImagesTool,
  watermarkPdfTool,
  protectPdfTool,
  unprotectPdfTool,
  getQuotaTool,
} from '../src/tools/index.js';

let passed = 0;
let failed = 0;
const check = (name, ok, detail = '') => {
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}\n`);
  if (ok) passed++; else failed++;
};
const expectCode = async (fn, code) => {
  try {
    await fn();
    return { ok: false, detail: '未抛错' };
  } catch (e) {
    return { ok: e instanceof ToolError && e.code === code, detail: `${e?.name}:${e?.code}:${e?.message}` };
  }
};

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-mcp-test-'));
const mock = await startMockPdfUpstream();
try {
  const b64 = MIN_PDF.toString('base64');
  const pdfFile = (filename = 'doc.pdf') => ({ base64: b64, filename });
  const makeCtx = (extra = {}) => createContext({
    transport: 'stdio',
    env: {
      FREE_API_BASE_URL: mock.url,
      MCP_ARTIFACT_DIR: tmpDir,
      MCP_ARTIFACT_TTL_SEC: '60',
      MCP_INLINE_MAX_BYTES: '1048576',
      ...(extra.env || {}),
    },
    token: extra.token !== undefined ? extra.token : 'good-token',
    allowGuest: extra.allowGuest,
    fetchUrlImpl: extra.fetchUrlImpl,
  });
  const fieldsOf = (pathname) => mock.state.requests.filter((r) => r.path === `/pdf/api/v1/${pathname}`).pop()?.multipart.fields || {};
  const filesOf = (pathname) => mock.state.requests.filter((r) => r.path === `/pdf/api/v1/${pathname}`).pop()?.multipart.files || [];

  // 1) 文件输入与 SSRF
  const data = await resolveFileInput({ base64: `data:application/pdf;base64,${b64}` });
  check('PDF Data URL 解析并识别 %PDF- 魔数', data.detected.ext === 'pdf' && data.mime === 'application/pdf');
  const rPrivate = await expectCode(() => fetchPublicUrl('http://127.0.0.1:3001/a.pdf'), 'URL_NOT_ALLOWED');
  check('PDF URL 拉取拒绝 loopback', rPrivate.ok, rPrivate.detail);
  const mappedCases = ['::ffff:7f00:1', '::ffff:a9fe:a9fe', '::ffff:a00:1', '::7f00:1', '64:ff9b::7f00:1', '2002:7f00:1::', '2001:0:4136:e378::1'];
  check('PDF SSRF 拒绝 IPv4-mapped/NAT64/6to4/Teredo', mappedCases.every((ip) => isPrivateIp(ip))
    && ['2606:4700:4700::1111', '2001:4860:4860::8888'].every((ip) => !isPrivateIp(ip)));
  const rMapped = await expectCode(() => fetchPublicUrl('http://[::ffff:7f00:1]/a.pdf'), 'URL_NOT_ALLOWED');
  check('PDF URL IPv4-mapped IPv6 回环地址被拒', rMapped.ok, rMapped.detail);
  const rMeta = await expectCode(() => fetchPublicUrl('http://169.254.169.254/latest/meta-data'), 'URL_NOT_ALLOWED');
  check('PDF URL 拉取拒绝云元数据地址', rMeta.ok, rMeta.detail);
  const rUrlDns = await expectCode(
    () => fetchPublicUrl('http://evil.example/a.pdf', { lookupImpl: async () => [{ address: '192.168.1.2', family: 4 }] }),
    'URL_NOT_ALLOWED',
  );
  check('PDF URL DNS 解析到内网被拒', rUrlDns.ok, rUrlDns.detail);

  // 2) 工具注册表
  check('注册 11 个工具且名称唯一', TOOLS.length === 11 && new Set(TOOLS.map((t) => t.name)).size === 11
    && TOOLS.every((t) => t.inputSchema?.type === 'object' && t.outputSchema && t.annotations));
  check('merge_pdfs schema 拒绝少于 2 个文件', mergePdfsTool.zodSchema.safeParse({ files: [pdfFile()] }).success === false);
  check('merge_pdfs schema 拒绝超过 10 个文件', mergePdfsTool.zodSchema.safeParse({ files: Array.from({ length: 11 }, () => pdfFile()) }).success === false);
  check('rotate_pdf schema 仅接受 0/90/180/270', rotatePdfTool.zodSchema.safeParse({ file: pdfFile(), angle: 45 }).success === false);
  check('protect_pdf schema 限制颜色无关字段严格校验', protectPdfTool.zodSchema.safeParse({ file: pdfFile(), extra: 1 }).success === false);

  // 3) merge_pdfs
  const merged = await mergePdfsTool.handler({
    files: [pdfFile('a.pdf'), pdfFile('b.pdf')],
    sort_type: 'byFileName',
    remove_cert_sign: false,
    generate_bookmarks: true,
    generate_toc_page: true,
  }, makeCtx());
  const mf = fieldsOf('general/merge-pdfs');
  const mfiles = filesOf('general/merge-pdfs');
  check('merge_pdfs multipart 上传 2 个 fileInput 文件', mfiles.filter((f) => f.name === 'fileInput').length === 2
    && mfiles.every((f) => f.filename && f.filename.endsWith('.pdf') && f.data.includes(Buffer.from('%PDF-1.4'))));
  check('merge_pdfs 字段映射正确', mf.sortType === 'byFileName' && mf.removeCertSign === 'false'
    && mf.generateBookmarks === 'true' && mf.generateTocPage === 'true');
  check('merge_pdfs 返回 PDF 产物', merged.output.mime === 'application/pdf' && merged.output.filename === 'merged.pdf'
    && merged.output.bytes === MIN_PDF.length && merged.inputs.length === 2);

  // 4) split_pdf（非 PDF 输入在调用上游前拒绝）
  const beforeCalls = mock.state.processingCalls;
  const badInput = await expectCode(
    () => splitPdfTool.handler({ file: { base64: Buffer.from('hello world').toString('base64'), filename: 'fake.pdf' } }, makeCtx()),
    'INVALID_PARAM',
  );
  check('split_pdf 非 PDF 输入被拒且不消耗上游额度', badInput.ok && mock.state.processingCalls === beforeCalls, badInput.detail);
  const split = await splitPdfTool.handler({ file: pdfFile(), page_numbers: '2,5' }, makeCtx());
  check('split_pdf 字段与 ZIP 产物正确', fieldsOf('general/split-pages').pageNumbers === '2,5'
    && split.output.filename === 'doc-split.zip' && split.output.mime === 'application/zip');

  // 5) compress_pdf
  const compressed = await compressPdfTool.handler({
    file: pdfFile(),
    optimize_level: 8,
    expected_output_size: '200KB',
    grayscale: true,
    linearize: true,
    normalize: true,
    line_art: true,
    line_art_threshold: 42,
    line_art_edge_level: 2,
  }, makeCtx());
  const cf = fieldsOf('misc/compress-pdf');
  check('compress_pdf 字段映射正确', cf.optimizeLevel === '8' && cf.expectedOutputSize === '200KB'
    && cf.grayscale === 'true' && cf.linearize === 'true' && cf.normalize === 'true'
    && cf.lineArt === 'true' && cf.lineArtThreshold === '42' && cf.lineArtEdgeLevel === '2');
  check('compress_pdf 返回 PDF 产物', compressed.output.filename === 'doc-compressed.pdf' && compressed.options.optimize_level === 8);

  // 6) rotate_pdf
  const rotated = await rotatePdfTool.handler({ file: pdfFile(), angle: 270 }, makeCtx());
  check('rotate_pdf 字段与产物正确', fieldsOf('general/rotate-pdf').angle === '270'
    && rotated.output.filename === 'doc-rotated.pdf' && rotated.output.mime === 'application/pdf');

  // 7) convert_pdf_to_text
  const txt = await convertPdfToTextTool.handler({ file: pdfFile('tiny.pdf'), output_format: 'txt' }, makeCtx());
  check('convert_pdf_to_text 字段与文本返回正确', fieldsOf('convert/pdf/text').outputFormat === 'txt'
    && txt.text === 'Hello PDF\n' && txt.text_truncated === false && txt.output.filename === 'tiny.txt'
    && txt.output.mime.startsWith('text/plain'));
  const rtf = await convertPdfToTextTool.handler({ file: pdfFile('tiny.pdf'), output_format: 'rtf' }, makeCtx());
  check('convert_pdf_to_text rtf 不返回 text 字段', rtf.text === undefined && rtf.output.filename === 'tiny.rtf'
    && rtf.output.mime.includes('rtf'));

  // 8) convert_pdf_to_word（ZIP 魔数的 docx 必须靠上游文件名/格式识别，不能误判为 zip）
  const word = await convertPdfToWordTool.handler({ file: pdfFile('tiny.pdf'), output_format: 'docx' }, makeCtx());
  check('convert_pdf_to_word 字段正确', fieldsOf('convert/pdf/word').outputFormat === 'docx');
  check('convert_pdf_to_word docx 产物识别正确（非 zip）', word.output.filename === 'tiny.docx'
    && word.output.mime.includes('wordprocessingml') && !word.output.filename.endsWith('.zip'));
  const odt = await convertPdfToWordTool.handler({ file: pdfFile('tiny.pdf'), output_format: 'odt' }, makeCtx());
  check('convert_pdf_to_word odt 产物识别正确', odt.output.filename === 'tiny.odt', odt.output.filename);

  // 9) convert_pdf_to_images
  const imgs = await convertPdfToImagesTool.handler({
    file: pdfFile('pic.pdf'),
    image_format: 'png',
    dpi: 120,
    single_or_multiple: 'multiple',
    page_numbers: '1,3-5',
    color_type: 'greyscale',
    include_annotations: true,
  }, makeCtx());
  const imf = fieldsOf('convert/pdf/img');
  check('convert_pdf_to_images 字段映射正确', imf.imageFormat === 'png' && imf.dpi === '120'
    && imf.singleOrMultiple === 'multiple' && imf.pageNumbers === '1,3-5'
    && imf.colorType === 'greyscale' && imf.includeAnnotations === 'true');
  check('convert_pdf_to_images 多页返回 ZIP', imgs.output.filename === 'pic-images.zip' && imgs.output.mime === 'application/zip');
  const single = await convertPdfToImagesTool.handler({
    file: pdfFile('pic.pdf'), single_or_multiple: 'single', page_numbers: '1',
  }, makeCtx());
  check('convert_pdf_to_images 单页返回 PNG', single.output.filename === 'pic-images.png'
    && single.output.mime === 'image/png' && single.output.bytes === TINY_PNG.length);

  // 10) watermark_pdf
  const wm = await watermarkPdfTool.handler({
    file: pdfFile(),
    text: '内部资料',
    font_size: 36,
    rotation: 30,
    opacity: 0.3,
    color: '#112233',
    convert_pdf_to_image: true,
    width_spacer: 80,
    height_spacer: 60,
  }, makeCtx());
  const wf = fieldsOf('security/add-watermark');
  check('watermark_pdf 中文自动选 chinese 字体并映射字段', wf.watermarkType === 'text' && wf.watermarkText === '内部资料'
    && wf.alphabet === 'chinese' && wf.fontSize === '36' && wf.rotation === '30'
    && wf.opacity === '0.3' && wf.customColor === '#112233' && wf.convertPDFToImage === 'true'
    && wf.widthSpacer === '80' && wf.heightSpacer === '60');
  check('watermark_pdf 返回 PDF 产物', wm.output.filename === 'doc-watermarked.pdf' && wm.options.alphabet === 'chinese');
  const wmEn = await watermarkPdfTool.handler({ file: pdfFile(), text: 'DRAFT' }, makeCtx());
  check('watermark_pdf 英文默认 roman 字体', fieldsOf('security/add-watermark').alphabet === 'roman' && wmEn.options.alphabet === 'roman');

  // 11) protect_pdf / unprotect_pdf
  const noPwd = await expectCode(() => protectPdfTool.handler({ file: pdfFile() }, makeCtx()), 'INVALID_PARAM');
  check('protect_pdf 无密码被拒', noPwd.ok, noPwd.detail);
  const secret = 'p@ss-九宫格-1';
  const owner = 'owner-秘密-2';
  const protectedRes = await protectPdfTool.handler({
    file: pdfFile(),
    password: secret,
    owner_password: owner,
    key_length: 128,
    prevent_printing: true,
    prevent_modify: true,
    prevent_extract_content: true,
  }, makeCtx());
  const pf = fieldsOf('security/add-password');
  check('protect_pdf 字段映射正确', pf.password === secret && pf.ownerPassword === owner && pf.keyLength === '128'
    && pf.preventPrinting === 'true' && pf.preventModify === 'true' && pf.preventExtractContent === 'true'
    && pf.preventAssembly === 'false');
  check('protect_pdf 返回结果不回显密码', protectedRes.options.password_protected === true
    && protectedRes.options.owner_password_set === true
    && !JSON.stringify(protectedRes).includes(secret) && !JSON.stringify(protectedRes).includes(owner)
    && protectedRes.output.filename === 'doc-protected.pdf');

  const unNoPwd = await expectCode(() => unprotectPdfTool.handler({ file: pdfFile(), remove_all: false }, makeCtx()), 'INVALID_PARAM');
  check('unprotect_pdf remove_all=false 且无密码被拒', unNoPwd.ok, unNoPwd.detail);
  const unprotected = await unprotectPdfTool.handler({ file: pdfFile(), password: secret, owner_password: owner }, makeCtx());
  const uf = fieldsOf('security/remove-password');
  check('unprotect_pdf 字段与返回正确且不回显密码', uf.removeAll === 'true' && uf.password === secret
    && uf.ownerPassword === owner && !JSON.stringify(unprotected).includes(secret)
    && !JSON.stringify(unprotected).includes(owner) && unprotected.output.filename === 'doc-unprotected.pdf');

  // 上游报错回显密码时必须脱敏
  mock.state.fail = { status: 400, body: { error: `password ${secret} is wrong` } };
  const leakErr = await expectCode(() => unprotectPdfTool.handler({ file: pdfFile(), password: secret }, makeCtx()), 'INVALID_PARAM');
  check('protect/unprotect 上游错误消息中的密码被脱敏', leakErr.ok
    && leakErr.detail.includes('[REDACTED]') && !leakErr.detail.includes(secret), leakErr.detail);
  mock.state.fail = null;

  // 12) URL 输入（注入 fetchUrlImpl 验证完整分支；SSRF 已在上方单独验证）
  const fromUrl = await splitPdfTool.handler({
    file: { url: 'https://cdn.example.com/tiny.pdf', filename: 'from-url.pdf' },
    page_numbers: 'all',
  }, makeCtx({
    fetchUrlImpl: async (url) => ({ buffer: MIN_PDF, contentType: 'application/pdf', filename: 'tiny.pdf', finalUrl: url }),
  }));
  check('split_pdf 支持 URL 输入', fromUrl.input.source === 'url' && fromUrl.input.bytes === MIN_PDF.length
    && fromUrl.output.filename === 'from-url-split.zip');

  // 13) 鉴权与访客模式
  const beforeAuth = mock.state.processingCalls;
  const noTok = await expectCode(() => splitPdfTool.handler({ file: pdfFile() }, makeCtx({ token: '' })), 'AUTH_REQUIRED');
  check('未带令牌默认 AUTH_REQUIRED', noTok.ok, noTok.detail);
  const badTok = await expectCode(() => splitPdfTool.handler({ file: pdfFile() }, makeCtx({ token: 'bad-token' })), 'AUTH_INVALID');
  check('无效令牌 AUTH_INVALID 且不降级游客、不调用处理端点', badTok.ok && mock.state.processingCalls === beforeAuth, badTok.detail);
  const guestQuota = await getQuotaTool.handler({}, makeCtx({ token: '', allowGuest: true }));
  check('显式游客模式可查游客额度', guestQuota.identity === 'ip' && guestQuota.tier === 'guest' && guestQuota.limit === 10);
  const guestSplit = await splitPdfTool.handler({ file: pdfFile() }, makeCtx({ token: '', allowGuest: true }));
  const lastReq = mock.state.requests.filter((r) => r.path.startsWith('/pdf/api/v1/')).pop();
  check('显式游客模式可调用且不带 Authorization', guestSplit.output.bytes > 0 && !lastReq.headers.authorization);

  // 14) 额度与错误映射
  const q = await getQuotaTool.handler({}, makeCtx());
  check('get_quota 返回身份/额度/共享额度包', q.capability === 'pdf' && q.identity === 'u'
    && q.limit === 50 && q.remaining === 48 && q.quotaPack?.remaining === 7);
  mock.state.fail = { status: 429, body: { error: '今日免费额度已用完', capability: 'pdf', used: 50, limit: 50, action: 'recharge' } };
  const r429 = await expectCode(() => splitPdfTool.handler({ file: pdfFile() }, makeCtx()), 'QUOTA_EXCEEDED');
  check('上游 429 映射 QUOTA_EXCEEDED', r429.ok && r429.detail.includes('今日免费额度已用完'), r429.detail);
  for (const [status, code, label] of [
    [413, 'PAYLOAD_TOO_LARGE', '413 → PAYLOAD_TOO_LARGE'],
    [503, 'SERVICE_UNAVAILABLE', '503 → SERVICE_UNAVAILABLE'],
    [400, 'INVALID_PARAM', '400 → INVALID_PARAM'],
    [500, 'UPSTREAM_ERROR', '500 → UPSTREAM_ERROR'],
  ]) {
    mock.state.fail = { status, body: { error: 'mock failure' } };
    const r = await expectCode(() => splitPdfTool.handler({ file: pdfFile() }, makeCtx()), code);
    check(`上游 ${label}`, r.ok, r.detail);
  }
  mock.state.fail = null;

  // 15) 产物 TTL / 签名下载
  const store = createArtifactStore({ namespace: 'pdf-ttl-test', ttlMs: 1000, inlineMaxBytes: 0, exposeFilePath: false, secret: 'test-secret' });
  const a = store.put(Buffer.from('hello'), { mime: 'application/pdf', filename: 'a.pdf' }, { baseUrl: 'https://m.example' });
  const u = new URL(a.download_url);
  const exp = u.searchParams.get('exp');
  const sig = u.searchParams.get('sig');
  const rec = store.download(a.artifact_id, exp, sig);
  check('PDF 产物签名下载可用且带 TTL 字段', rec.bytes === 5 && a.ttl_seconds >= 1 && a.expires_at);
  const badSig = await expectCode(() => Promise.resolve().then(() => store.download(a.artifact_id, exp, '0'.repeat(64))), 'AUTH_INVALID');
  check('PDF 产物下载篡改签名被拒', badSig.ok, badSig.detail);
  await new Promise((r) => setTimeout(r, 1100));
  const expired = await expectCode(() => Promise.resolve().then(() => store.download(a.artifact_id, exp, sig)), 'INVALID_PARAM');
  check('PDF 产物过期后不可下载', expired.ok, expired.detail);
  store.close();
  void assert;
} catch (e) {
  check('单测未捕获异常', false, e?.stack || String(e));
} finally {
  await mock.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
