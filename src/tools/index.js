import {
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
} from './pdf.js';

export {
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
