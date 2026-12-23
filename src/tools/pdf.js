// PDF MCP 工具：调用 02 现有 /pdf/api/v1/*（Stirling-PDF）与 /api/pdf-gate/quota。
// 只做同步小/中文件操作；ocr_pdf 按规划留待异步接入 02 vision/OCR，images_to_pdf 暂由本地工具覆盖小文件场景。
import { z } from 'zod';
import { ToolError } from '../lib/errors.js';
import { sniffBuffer } from '../lib/fileInput.js';

const MAX_PDF_BYTES = 60 * 1024 * 1024;
const MAX_MERGE_TOTAL_BYTES = 80 * 1024 * 1024;
const MAX_MERGE_FILES = 10;

function ensurePdf(input) {
  const head = input.buffer.subarray(0, Math.min(input.buffer.length, 1024));
  if (!head.includes(Buffer.from('%PDF-'))) {
    throw new ToolError('INVALID_PARAM', '输入文件不是 PDF（缺少 %PDF- 文件头）');
  }
  return input;
}

function scrubSecrets(text, secrets = []) {
  let s = String(text || '');
  for (const secret of secrets) {
    const v = String(secret || '');
    if (v) s = s.split(v).join('[REDACTED]');
  }
  return s;
}

const fileJson = {
  type: 'object',
  description: '输入 PDF：公网 URL / 带签名的 OSS URL（url），或 Base64 / Data URL（base64）；二选一，单文件 ≤60MB',
  properties: {
    url: { type: 'string', format: 'uri', description: '公网 http(s) URL 或 OSS 签名 URL（服务端拉取，已做 SSRF 防护）' },
    base64: { type: 'string', description: 'Base64 或 data:<mime>;base64,...（小文件直接传）' },
    filename: { type: 'string', maxLength: 120, description: '可选文件名（建议带 .pdf）' },
  },
  additionalProperties: false,
};

const fileZod = z.object({
  url: z.string().url().optional(),
  base64: z.string().min(1).optional(),
  filename: z.string().max(120).optional(),
}).strict().refine((v) => !!v.url !== !!v.base64, {
  message: 'file.url 与 file.base64 必须且只能提供一个',
});

const fileOutput = {
  type: 'object',
  additionalProperties: true,
  properties: {
    artifact_id: { type: 'string' },
    filename: { type: 'string' },
    mime: { type: 'string' },
    bytes: { type: 'number' },
    sha256: { type: 'string' },
    expires_at: { type: 'string' },
    download_url: { type: 'string' },
    file_path: { type: 'string' },
    base64: { type: 'string' },
  },
};

const outputSchemaBasic = {
  type: 'object',
  additionalProperties: true,
  properties: {
    input: { type: 'object', additionalProperties: true },
    options: { type: 'object', additionalProperties: true },
    output: fileOutput,
  },
};

const ACTION_ANN = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };

function inputMeta(input) {
  return {
    filename: input.filename,
    bytes: input.bytes,
    source: input.source,
    ...(input.finalUrl ? { url: input.finalUrl } : {}),
  };
}

function appendForm(fields) {
  const fd = new FormData();
  for (const [k, v] of fields) {
    if (v === undefined || v === null) continue;
    if (v && typeof v === 'object' && v.__file) {
      fd.append(k, new Blob([v.buffer], { type: v.mime || 'application/pdf' }), v.filename);
    } else {
      fd.append(k, String(v));
    }
  }
  return fd;
}

function pdfFile(input) {
  return { __file: true, buffer: input.buffer, mime: 'application/pdf', filename: input.filename.endsWith('.pdf') ? input.filename : `${input.filename}.pdf` };
}

function baseName(name, fallback = 'document') {
  const n = String(name || fallback);
  const i = n.lastIndexOf('.');
  const stem = i > 0 ? n.slice(0, i) : n;
  return (stem || fallback).replace(/[^\w.-]+/g, '_').slice(0, 80) || fallback;
}

function parseDispositionFilename(res) {
  const raw = String(res.headers?.['content-disposition'] || '');
  const star = /filename\*\s*=\s*(?:UTF-8'')?([^;]+)/i.exec(raw);
  const plain = /filename\s*=\s*"?([^";]+)"?/i.exec(raw);
  const name = (star?.[1] || plain?.[1] || '').trim();
  if (!name) return '';
  try { return decodeURIComponent(name); } catch { return name; }
}

function extFromFilename(name) {
  const m = /\.([a-z0-9]+)$/i.exec(String(name || ''));
  return (m ? m[1] : '').toLowerCase();
}

function extFromResponse(res, fallbackExt) {
  const ct = (res.contentType || '').toLowerCase();
  const cdExt = extFromFilename(parseDispositionFilename(res));
  if (ct.includes('wordprocessingml') || ct.includes('msword')) return cdExt === 'odt' ? 'odt' : 'docx';
  if (ct.includes('opendocument')) return 'odt';
  if (ct.includes('rtf')) return 'rtf';
  if (ct.includes('text/plain')) return 'txt';
  if (cdExt) return cdExt === 'jpeg' ? 'jpg' : cdExt;
  if (ct.includes('zip')) return 'zip';
  if (ct.includes('pdf')) return 'pdf';
  if (ct.includes('png')) return 'png';
  if (ct.includes('jpeg') || ct.includes('jpg')) return 'jpg';
  if (ct.includes('gif')) return 'gif';
  if (ct.includes('webp')) return 'webp';
  if (fallbackExt && ['docx', 'odt', 'txt', 'rtf'].includes(fallbackExt)) return fallbackExt;
  const magic = sniffBuffer(res.buffer).ext;
  if (magic && magic !== 'bin') return magic === 'jpeg' ? 'jpg' : magic;
  return fallbackExt || 'bin';
}

function mimeFromExt(ext, contentType) {
  const ct = String(contentType || '').split(';')[0].trim();
  if (ct && ct !== 'application/octet-stream' && ct !== '*/*') return ct;
  const map = {
    pdf: 'application/pdf', zip: 'application/zip', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
    gif: 'image/gif', webp: 'image/webp', rtf: 'application/rtf', txt: 'text/plain; charset=utf-8',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    odt: 'application/vnd.oasis.opendocument.text',
  };
  return map[ext] || 'application/octet-stream';
}

function deliverResult(ctx, res, { baseName: stem, fallbackExt, defaultMime }) {
  if (res.json && !res.buffer.toString('utf8').startsWith('%PDF-')) {
    const msg = String(res.json.message || res.json.error || 'PDF 上游返回了非文件 JSON').slice(0, 200);
    throw new ToolError('UPSTREAM_ERROR', msg);
  }
  const ext = extFromResponse(res, fallbackExt);
  const mime = mimeFromExt(ext, res.contentType) || defaultMime;
  return ctx.deliver(res.buffer, { mime, filename: `${stem}.${ext}` });
}

async function callPdf(ctx, path, form, timeoutMs = 300_000, secrets = []) {
  try {
    return await ctx.api.request('pdf', `/pdf/api/v1/${path}`, { method: 'POST', body: form, timeoutMs });
  } catch (e) {
    if (e instanceof ToolError && secrets.some(Boolean)) {
      const scrubbed = scrubSecrets(e.message, secrets);
      if (scrubbed !== e.message) throw new ToolError(e.code, scrubbed, e.details);
    }
    throw e;
  }
}

export const mergePdfsTool = {
  name: 'merge_pdfs',
  title: '合并多个 PDF 为一个',
  description: '合并 2-10 个 PDF 文件（总大小 ≤80MB），可选按文件名/日期/标题排序、去认证签名、生成书签或目录页。每个文件支持公网/OSS URL 或 Base64；输出带 TTL 的合并 PDF。消耗 1 次 PDF 工具箱日额度（与网页共享）。',
  inputSchema: {
    type: 'object',
    properties: {
      files: {
        type: 'array', minItems: 2, maxItems: MAX_MERGE_FILES,
        items: {
          type: 'object',
          properties: fileJson.properties,
          additionalProperties: false,
        },
        description: '待合并的 PDF 列表（2-10 个）',
      },
      sort_type: { type: 'string', enum: ['orderProvided', 'byFileName', 'byDateModified', 'byDateCreated', 'byPDFTitle'], default: 'orderProvided', description: '合并前排序方式' },
      remove_cert_sign: { type: 'boolean', default: true, description: '是否移除认证签名（默认 true）' },
      generate_bookmarks: { type: 'boolean', default: false, description: '是否为合并结果生成书签' },
      generate_toc_page: { type: 'boolean', default: false, description: '是否生成目录页' },
    },
    required: ['files'],
  },
  outputSchema: {
    type: 'object',
    additionalProperties: true,
    properties: {
      inputs: { type: 'array', items: { type: 'object', additionalProperties: true } },
      options: { type: 'object', additionalProperties: true },
      output: fileOutput,
    },
  },
  zodSchema: z.object({
    files: z.array(fileZod).min(2).max(MAX_MERGE_FILES),
    sort_type: z.enum(['orderProvided', 'byFileName', 'byDateModified', 'byDateCreated', 'byPDFTitle']).optional(),
    remove_cert_sign: z.boolean().optional(),
    generate_bookmarks: z.boolean().optional(),
    generate_toc_page: z.boolean().optional(),
  }).strict(),
  annotations: ACTION_ANN,
  async handler(args, ctx) {
    const resolved = [];
    let total = 0;
    for (const f of args.files) {
      const input = ensurePdf(await ctx.resolveFile(f, MAX_PDF_BYTES));
      total += input.bytes;
      if (total > MAX_MERGE_TOTAL_BYTES) {
        throw new ToolError('PAYLOAD_TOO_LARGE', `合并文件总大小超过 ${(MAX_MERGE_TOTAL_BYTES / 1024 / 1024).toFixed(0)}MB 上限`);
      }
      resolved.push(input);
    }
    const sortType = args.sort_type || 'orderProvided';
    const removeCertSign = args.remove_cert_sign ?? true;
    const generateBookmarks = args.generate_bookmarks ?? false;
    const generateTocPage = args.generate_toc_page ?? false;
    const fields = resolved.map((r) => ['fileInput', pdfFile(r)]);
    fields.push(['sortType', sortType], ['removeCertSign', removeCertSign], ['generateBookmarks', generateBookmarks], ['generateTocPage', generateTocPage]);
    const res = await callPdf(ctx, 'general/merge-pdfs', appendForm(fields));
    const output = deliverResult(ctx, res, { baseName: 'merged', fallbackExt: 'pdf' });
    return {
      tool: 'merge_pdfs',
      inputs: resolved.map(inputMeta),
      options: { sort_type: sortType, remove_cert_sign: removeCertSign, generate_bookmarks: generateBookmarks, generate_toc_page: generateTocPage },
      output,
    };
  },
};

export const splitPdfTool = {
  name: 'split_pdf',
  title: '拆分 PDF 页面',
  description: '按页拆分 PDF：page_numbers 可传 "all"（每页拆成单独文件）或拆分点（如 "2,5" 表示在第 2、5 页后切开，支持范围如 "1-3,5"）。输入支持公网/OSS URL 或 Base64；输出带 TTL 的 PDF 或 ZIP。消耗 1 次 PDF 工具箱日额度。',
  inputSchema: {
    type: 'object',
    properties: {
      file: fileJson,
      page_numbers: { type: 'string', maxLength: 200, default: 'all', description: '拆分点，如 "all"、"2"、"2,5"、"1-3,5"' },
    },
    required: ['file'],
  },
  outputSchema: outputSchemaBasic,
  zodSchema: z.object({ file: fileZod, page_numbers: z.string().max(200).optional() }).strict(),
  annotations: ACTION_ANN,
  async handler(args, ctx) {
    const input = ensurePdf(await ctx.resolveFile(args.file, MAX_PDF_BYTES));
    const pageNumbers = args.page_numbers || 'all';
    const res = await callPdf(ctx, 'general/split-pages', appendForm([
      ['fileInput', pdfFile(input)],
      ['pageNumbers', pageNumbers],
    ]));
    const output = deliverResult(ctx, res, { baseName: `${baseName(input.filename, 'pdf')}-split`, fallbackExt: 'pdf' });
    return { tool: 'split_pdf', input: inputMeta(input), options: { page_numbers: pageNumbers }, output };
  },
};

export const compressPdfTool = {
  name: 'compress_pdf',
  title: '压缩/优化 PDF',
  description: '压缩优化 PDF：optimize_level 1（最轻）到 9（最强），或指定目标大小 expected_output_size（如 "200KB"、"1MB"）；可选灰度、线性化、规范化、线稿化。输入支持公网/OSS URL 或 Base64；输出带 TTL 的压缩 PDF。消耗 1 次 PDF 工具箱日额度。',
  inputSchema: {
    type: 'object',
    properties: {
      file: fileJson,
      optimize_level: { type: 'integer', minimum: 1, maximum: 9, default: 5, description: '压缩等级 1-9' },
      expected_output_size: { type: 'string', maxLength: 20, description: '可选目标大小，如 "200KB"、"1MB"（设置后优先于等级）' },
      grayscale: { type: 'boolean', default: false, description: '转灰度' },
      linearize: { type: 'boolean', default: false, description: '线性化（利于网页快速查看）' },
      normalize: { type: 'boolean', default: false, description: '规范化内容以提升兼容性' },
      line_art: { type: 'boolean', default: false, description: '图片转高对比度线稿' },
      line_art_threshold: { type: 'number', minimum: 0, maximum: 100, description: '线稿阈值 0-100' },
      line_art_edge_level: { type: 'integer', minimum: 1, maximum: 3, description: '线稿边缘强度 1-3' },
    },
    required: ['file'],
  },
  outputSchema: outputSchemaBasic,
  zodSchema: z.object({
    file: fileZod,
    optimize_level: z.number().int().min(1).max(9).optional(),
    expected_output_size: z.string().max(20).optional(),
    grayscale: z.boolean().optional(),
    linearize: z.boolean().optional(),
    normalize: z.boolean().optional(),
    line_art: z.boolean().optional(),
    line_art_threshold: z.number().min(0).max(100).optional(),
    line_art_edge_level: z.number().int().min(1).max(3).optional(),
  }).strict(),
  annotations: ACTION_ANN,
  async handler(args, ctx) {
    const input = ensurePdf(await ctx.resolveFile(args.file, MAX_PDF_BYTES));
    const optimizeLevel = args.optimize_level ?? 5;
    const grayscale = args.grayscale ?? false;
    const linearize = args.linearize ?? false;
    const normalize = args.normalize ?? false;
    const lineArt = args.line_art ?? false;
    const fields = [
      ['fileInput', pdfFile(input)],
      ['optimizeLevel', optimizeLevel],
      ['grayscale', grayscale],
      ['linearize', linearize],
      ['normalize', normalize],
      ['lineArt', lineArt],
    ];
    if (args.expected_output_size) fields.push(['expectedOutputSize', args.expected_output_size]);
    if (args.line_art_threshold !== undefined) fields.push(['lineArtThreshold', args.line_art_threshold]);
    if (args.line_art_edge_level !== undefined) fields.push(['lineArtEdgeLevel', args.line_art_edge_level]);
    const res = await callPdf(ctx, 'misc/compress-pdf', appendForm(fields));
    const output = deliverResult(ctx, res, { baseName: `${baseName(input.filename, 'pdf')}-compressed`, fallbackExt: 'pdf' });
    return {
      tool: 'compress_pdf',
      input: inputMeta(input),
      options: {
        optimize_level: optimizeLevel,
        expected_output_size: args.expected_output_size || null,
        grayscale, linearize, normalize, line_art: lineArt,
        line_art_threshold: args.line_art_threshold ?? null,
        line_art_edge_level: args.line_art_edge_level ?? null,
      },
      output,
    };
  },
};

export const rotatePdfTool = {
  name: 'rotate_pdf',
  title: '旋转 PDF 页面',
  description: '将 PDF 所有页面顺时针旋转 0/90/180/270 度。输入支持公网/OSS URL 或 Base64；输出带 TTL 的 PDF。消耗 1 次 PDF 工具箱日额度。',
  inputSchema: {
    type: 'object',
    properties: {
      file: fileJson,
      angle: { type: 'integer', enum: [0, 90, 180, 270], default: 90, description: '顺时针旋转角度' },
    },
    required: ['file'],
  },
  outputSchema: outputSchemaBasic,
  zodSchema: z.object({ file: fileZod, angle: z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]).optional() }).strict(),
  annotations: ACTION_ANN,
  async handler(args, ctx) {
    const input = ensurePdf(await ctx.resolveFile(args.file, MAX_PDF_BYTES));
    const angle = args.angle ?? 90;
    const res = await callPdf(ctx, 'general/rotate-pdf', appendForm([
      ['fileInput', pdfFile(input)],
      ['angle', angle],
    ]));
    const output = deliverResult(ctx, res, { baseName: `${baseName(input.filename, 'pdf')}-rotated`, fallbackExt: 'pdf' });
    return { tool: 'rotate_pdf', input: inputMeta(input), options: { angle }, output };
  },
};

export const convertPdfToTextTool = {
  name: 'convert_pdf_to_text',
  title: 'PDF 转文本/RTF',
  description: '把 PDF 转为纯文本（txt）或 RTF。输入支持公网/OSS URL 或 Base64；输出带 TTL 的产物，txt 且内容不超过 50 万字符时同时在 JSON 的 text 字段返回文本。消耗 1 次 PDF 工具箱日额度。',
  inputSchema: {
    type: 'object',
    properties: {
      file: fileJson,
      output_format: { type: 'string', enum: ['txt', 'rtf'], default: 'txt', description: '输出格式' },
    },
    required: ['file'],
  },
  outputSchema: {
    type: 'object',
    additionalProperties: true,
    properties: {
      input: { type: 'object', additionalProperties: true },
      options: { type: 'object', additionalProperties: true },
      text: { type: 'string' },
      text_truncated: { type: 'boolean' },
      output: fileOutput,
    },
  },
  zodSchema: z.object({ file: fileZod, output_format: z.enum(['txt', 'rtf']).optional() }).strict(),
  annotations: ACTION_ANN,
  async handler(args, ctx) {
    const input = ensurePdf(await ctx.resolveFile(args.file, MAX_PDF_BYTES));
    const outputFormat = args.output_format || 'txt';
    const res = await callPdf(ctx, 'convert/pdf/text', appendForm([
      ['fileInput', pdfFile(input)],
      ['outputFormat', outputFormat],
    ]));
    const output = deliverResult(ctx, res, { baseName: baseName(input.filename, 'pdf'), fallbackExt: outputFormat });
    const result = { tool: 'convert_pdf_to_text', input: inputMeta(input), options: { output_format: outputFormat }, output };
    if (outputFormat === 'txt') {
      const all = res.buffer.toString('utf8');
      const limit = 500_000;
      result.text = all.slice(0, limit);
      result.text_truncated = all.length > limit;
    }
    return result;
  },
};

export const convertPdfToWordTool = {
  name: 'convert_pdf_to_word',
  title: 'PDF 转 Word/ODT',
  description: '把 PDF 转为可编辑 Word（docx）或 OpenDocument（odt）。输入支持公网/OSS URL 或 Base64；输出带 TTL 的文档。消耗 1 次 PDF 工具箱日额度。',
  inputSchema: {
    type: 'object',
    properties: {
      file: fileJson,
      output_format: { type: 'string', enum: ['docx', 'odt'], default: 'docx', description: '输出格式' },
    },
    required: ['file'],
  },
  outputSchema: outputSchemaBasic,
  zodSchema: z.object({ file: fileZod, output_format: z.enum(['docx', 'odt']).optional() }).strict(),
  annotations: ACTION_ANN,
  async handler(args, ctx) {
    const input = ensurePdf(await ctx.resolveFile(args.file, MAX_PDF_BYTES));
    const outputFormat = args.output_format || 'docx';
    const res = await callPdf(ctx, 'convert/pdf/word', appendForm([
      ['fileInput', pdfFile(input)],
      ['outputFormat', outputFormat],
    ]));
    const output = deliverResult(ctx, res, { baseName: baseName(input.filename, 'pdf'), fallbackExt: outputFormat });
    return { tool: 'convert_pdf_to_word', input: inputMeta(input), options: { output_format: outputFormat }, output };
  },
};

export const convertPdfToImagesTool = {
  name: 'convert_pdf_to_images',
  title: 'PDF 转图片',
  description: '把 PDF 指定页转为图片（png/jpeg/gif/webp）：可选择单页/多页、页码（如 "1,3-5" 或 "all"）、DPI、彩色/灰度/黑白、是否包含批注。多页输出 ZIP。输入支持公网/OSS URL 或 Base64；输出带 TTL 的产物。消耗 1 次 PDF 工具箱日额度。',
  inputSchema: {
    type: 'object',
    properties: {
      file: fileJson,
      image_format: { type: 'string', enum: ['png', 'jpeg', 'jpg', 'gif', 'webp'], default: 'png', description: '图片格式' },
      dpi: { type: 'integer', minimum: 50, maximum: 600, default: 150, description: '输出 DPI（50-600）' },
      single_or_multiple: { type: 'string', enum: ['single', 'multiple'], default: 'multiple', description: 'single=所有页拼成一张图；multiple=每页单独图片（多页为 ZIP）' },
      page_numbers: { type: 'string', maxLength: 200, default: 'all', description: '页码，如 "1,3-5" 或 "all"' },
      color_type: { type: 'string', enum: ['color', 'greyscale', 'blackwhite'], default: 'color', description: '颜色模式' },
      include_annotations: { type: 'boolean', default: false, description: '是否包含批注' },
    },
    required: ['file'],
  },
  outputSchema: outputSchemaBasic,
  zodSchema: z.object({
    file: fileZod,
    image_format: z.enum(['png', 'jpeg', 'jpg', 'gif', 'webp']).optional(),
    dpi: z.number().int().min(50).max(600).optional(),
    single_or_multiple: z.enum(['single', 'multiple']).optional(),
    page_numbers: z.string().max(200).optional(),
    color_type: z.enum(['color', 'greyscale', 'blackwhite']).optional(),
    include_annotations: z.boolean().optional(),
  }).strict(),
  annotations: ACTION_ANN,
  async handler(args, ctx) {
    const input = ensurePdf(await ctx.resolveFile(args.file, MAX_PDF_BYTES));
    const imageFormat = args.image_format || 'png';
    const dpi = args.dpi ?? 150;
    const singleOrMultiple = args.single_or_multiple || 'multiple';
    const pageNumbers = args.page_numbers || 'all';
    const colorType = args.color_type || 'color';
    const includeAnnotations = args.include_annotations ?? false;
    const res = await callPdf(ctx, 'convert/pdf/img', appendForm([
      ['fileInput', pdfFile(input)],
      ['imageFormat', imageFormat],
      ['dpi', dpi],
      ['singleOrMultiple', singleOrMultiple],
      ['pageNumbers', pageNumbers],
      ['colorType', colorType],
      ['includeAnnotations', includeAnnotations],
    ]));
    const output = deliverResult(ctx, res, { baseName: `${baseName(input.filename, 'pdf')}-images`, fallbackExt: imageFormat === 'jpeg' ? 'jpg' : imageFormat });
    return {
      tool: 'convert_pdf_to_images',
      input: inputMeta(input),
      options: { image_format: imageFormat, dpi, single_or_multiple: singleOrMultiple, page_numbers: pageNumbers, color_type: colorType, include_annotations: includeAnnotations },
      output,
    };
  },
};

export const watermarkPdfTool = {
  name: 'watermark_pdf',
  title: '给 PDF 添加文字水印',
  description: '给 PDF 添加文字水印，可设置字体脚本（中文文本会自动用 chinese）、字号、旋转角度、不透明度、颜色、间距，以及是否把页面转图片以增强水印强度。输入支持公网/OSS URL 或 Base64；输出带 TTL 的 PDF。消耗 1 次 PDF 工具箱日额度。',
  inputSchema: {
    type: 'object',
    properties: {
      file: fileJson,
      text: { type: 'string', minLength: 1, maxLength: 200, description: '水印文字' },
      alphabet: { type: 'string', enum: ['roman', 'arabic', 'japanese', 'korean', 'chinese', 'thai'], description: '字体脚本；省略时按文字自动选择 roman/chinese' },
      font_size: { type: 'number', minimum: 4, maximum: 200, default: 24, description: '字号（pt）' },
      rotation: { type: 'number', minimum: -360, maximum: 360, default: 45, description: '旋转角度（度）' },
      opacity: { type: 'number', minimum: 0.05, maximum: 1, default: 0.5, description: '不透明度 0.05-1' },
      color: { type: 'string', pattern: '^#[0-9a-fA-F]{6}$', default: '#d3d3d3', description: '十六进制颜色，如 #d3d3d3' },
      convert_pdf_to_image: { type: 'boolean', default: false, description: '是否把页面转图片后再加水印（更难去除，但文字不可选）' },
      width_spacer: { type: 'integer', minimum: 0, maximum: 500, default: 50, description: '水印水平间距' },
      height_spacer: { type: 'integer', minimum: 0, maximum: 500, default: 50, description: '水印垂直间距' },
    },
    required: ['file', 'text'],
  },
  outputSchema: outputSchemaBasic,
  zodSchema: z.object({
    file: fileZod,
    text: z.string().min(1).max(200),
    alphabet: z.enum(['roman', 'arabic', 'japanese', 'korean', 'chinese', 'thai']).optional(),
    font_size: z.number().min(4).max(200).optional(),
    rotation: z.number().min(-360).max(360).optional(),
    opacity: z.number().min(0.05).max(1).optional(),
    color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
    convert_pdf_to_image: z.boolean().optional(),
    width_spacer: z.number().int().min(0).max(500).optional(),
    height_spacer: z.number().int().min(0).max(500).optional(),
  }).strict(),
  annotations: ACTION_ANN,
  async handler(args, ctx) {
    const input = ensurePdf(await ctx.resolveFile(args.file, MAX_PDF_BYTES));
    const alphabet = args.alphabet || (/[\u3400-\u9fff]/.test(args.text) ? 'chinese' : 'roman');
    const fontSize = args.font_size ?? 24;
    const rotation = args.rotation ?? 45;
    const opacity = args.opacity ?? 0.5;
    const color = args.color || '#d3d3d3';
    const convertPdfToImage = args.convert_pdf_to_image ?? false;
    const widthSpacer = args.width_spacer ?? 50;
    const heightSpacer = args.height_spacer ?? 50;
    const res = await callPdf(ctx, 'security/add-watermark', appendForm([
      ['fileInput', pdfFile(input)],
      ['watermarkType', 'text'],
      ['watermarkText', args.text],
      ['alphabet', alphabet],
      ['fontSize', fontSize],
      ['rotation', rotation],
      ['opacity', opacity],
      ['customColor', color],
      ['convertPDFToImage', convertPdfToImage],
      ['widthSpacer', widthSpacer],
      ['heightSpacer', heightSpacer],
    ]));
    const output = deliverResult(ctx, res, { baseName: `${baseName(input.filename, 'pdf')}-watermarked`, fallbackExt: 'pdf' });
    return {
      tool: 'watermark_pdf',
      input: inputMeta(input),
      options: { text: args.text, alphabet, font_size: fontSize, rotation, opacity, color, convert_pdf_to_image: convertPdfToImage, width_spacer: widthSpacer, height_spacer: heightSpacer },
      output,
    };
  },
};

export const protectPdfTool = {
  name: 'protect_pdf',
  title: '给 PDF 加打开密码/权限限制',
  description: '给 PDF 设置打开密码（password）、权限密码（owner_password）与打印/修改/复制等限制。password 与 owner_password 至少提供一个；不会在返回结果或日志中回显密码。输入支持公网/OSS URL 或 Base64；输出带 TTL 的加密 PDF。消耗 1 次 PDF 工具箱日额度。',
  inputSchema: {
    type: 'object',
    properties: {
      file: fileJson,
      password: { type: 'string', maxLength: 128, description: '打开密码（可选，但 password 与 owner_password 至少一个）' },
      owner_password: { type: 'string', maxLength: 128, description: '权限密码（可选）' },
      key_length: { type: 'integer', enum: [40, 128, 256], default: 256, description: '加密密钥长度' },
      prevent_printing: { type: 'boolean', default: false, description: '禁止打印' },
      prevent_printing_faithful: { type: 'boolean', default: false, description: '禁止高质量打印' },
      prevent_modify: { type: 'boolean', default: false, description: '禁止修改内容' },
      prevent_modify_annotations: { type: 'boolean', default: false, description: '禁止修改批注' },
      prevent_extract_content: { type: 'boolean', default: false, description: '禁止复制/提取内容' },
      prevent_extract_for_accessibility: { type: 'boolean', default: false, description: '禁止无障碍提取' },
      prevent_fill_in_form: { type: 'boolean', default: false, description: '禁止填写表单' },
      prevent_assembly: { type: 'boolean', default: false, description: '禁止文档组装' },
    },
    required: ['file'],
  },
  outputSchema: outputSchemaBasic,
  zodSchema: z.object({
    file: fileZod,
    password: z.string().min(1).max(128).optional(),
    owner_password: z.string().min(1).max(128).optional(),
    key_length: z.union([z.literal(40), z.literal(128), z.literal(256)]).optional(),
    prevent_printing: z.boolean().optional(),
    prevent_printing_faithful: z.boolean().optional(),
    prevent_modify: z.boolean().optional(),
    prevent_modify_annotations: z.boolean().optional(),
    prevent_extract_content: z.boolean().optional(),
    prevent_extract_for_accessibility: z.boolean().optional(),
    prevent_fill_in_form: z.boolean().optional(),
    prevent_assembly: z.boolean().optional(),
  }).strict(),
  annotations: ACTION_ANN,
  async handler(args, ctx) {
    if (!args.password && !args.owner_password) {
      throw new ToolError('INVALID_PARAM', 'password 与 owner_password 至少提供一个');
    }
    const input = ensurePdf(await ctx.resolveFile(args.file, MAX_PDF_BYTES));
    const keyLength = args.key_length ?? 256;
    const perms = {
      preventAssembly: args.prevent_assembly ?? false,
      preventExtractContent: args.prevent_extract_content ?? false,
      preventExtractForAccessibility: args.prevent_extract_for_accessibility ?? false,
      preventFillInForm: args.prevent_fill_in_form ?? false,
      preventModify: args.prevent_modify ?? false,
      preventModifyAnnotations: args.prevent_modify_annotations ?? false,
      preventPrinting: args.prevent_printing ?? false,
      preventPrintingFaithful: args.prevent_printing_faithful ?? false,
    };
    const fields = [['fileInput', pdfFile(input)], ['keyLength', keyLength]];
    if (args.password) fields.push(['password', args.password]);
    if (args.owner_password) fields.push(['ownerPassword', args.owner_password]);
    for (const [k, v] of Object.entries(perms)) fields.push([k, v]);
    const res = await callPdf(ctx, 'security/add-password', appendForm(fields), 300_000, [args.password, args.owner_password]);
    const output = deliverResult(ctx, res, { baseName: `${baseName(input.filename, 'pdf')}-protected`, fallbackExt: 'pdf' });
    return {
      tool: 'protect_pdf',
      input: inputMeta(input),
      options: { password_protected: !!args.password, owner_password_set: !!args.owner_password, key_length: keyLength, permissions: perms },
      output,
    };
  },
};

export const unprotectPdfTool = {
  name: 'unprotect_pdf',
  title: '移除 PDF 密码/权限限制',
  description: '移除 PDF 的打开密码或权限限制。remove_all 默认 true 表示尝试移除所有密码与限制；若只移除权限密码可设 remove_all=false 并提供 owner_password。密码不会在返回结果或日志中回显。输入支持公网/OSS URL 或 Base64；输出带 TTL 的 PDF。消耗 1 次 PDF 工具箱日额度。',
  inputSchema: {
    type: 'object',
    properties: {
      file: fileJson,
      password: { type: 'string', maxLength: 128, description: 'PDF 打开密码（如已加密）' },
      owner_password: { type: 'string', maxLength: 128, description: 'PDF 权限密码（选择性移除权限时使用）' },
      remove_all: { type: 'boolean', default: true, description: '是否移除所有密码与限制' },
    },
    required: ['file'],
  },
  outputSchema: outputSchemaBasic,
  zodSchema: z.object({
    file: fileZod,
    password: z.string().min(1).max(128).optional(),
    owner_password: z.string().min(1).max(128).optional(),
    remove_all: z.boolean().optional(),
  }).strict(),
  annotations: ACTION_ANN,
  async handler(args, ctx) {
    const removeAll = args.remove_all ?? true;
    if (!removeAll && !args.password && !args.owner_password) {
      throw new ToolError('INVALID_PARAM', 'remove_all=false 时需提供 password 或 owner_password');
    }
    const input = ensurePdf(await ctx.resolveFile(args.file, MAX_PDF_BYTES));
    const fields = [['fileInput', pdfFile(input)], ['removeAll', removeAll]];
    if (args.password) fields.push(['password', args.password]);
    if (args.owner_password) fields.push(['ownerPassword', args.owner_password]);
    const res = await callPdf(ctx, 'security/remove-password', appendForm(fields), 300_000, [args.password, args.owner_password]);
    const output = deliverResult(ctx, res, { baseName: `${baseName(input.filename, 'pdf')}-unprotected`, fallbackExt: 'pdf' });
    return {
      tool: 'unprotect_pdf',
      input: inputMeta(input),
      options: { remove_all: removeAll, password_supplied: !!args.password, owner_password_supplied: !!args.owner_password },
      output,
    };
  },
};

export const getQuotaTool = {
  name: 'get_quota',
  title: '查询 PDF 额度与共享额度包',
  description: '只读查询当前令牌身份在 PDF 工具箱能力的当日已用、剩余额度、账号档位与共享额度包余额。不消耗额度。',
  inputSchema: { type: 'object', properties: {} },
  outputSchema: { type: 'object', additionalProperties: true },
  zodSchema: z.object({}).strict(),
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  async handler(_args, ctx) {
    const q = await ctx.api.quota('pdf');
    return {
      capability: 'pdf',
      identity: q.identity,
      tier: q.tier,
      used: q.used,
      limit: q.limit,
      remaining: q.remaining,
      quotaPack: q.quotaPack || null,
      packConfig: q.packConfig || null,
      resetAt: q.resetAt || null,
    };
  },
};

export const TOOLS = [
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
];
export const TOOL_COUNT = TOOLS.length;
