import { PDFDocument } from 'pdf-lib';
import {
  MAX_FILE_SIZE_BYTES,
  formatFileSize,
  validatePageCounts,
  type PageCountValidation,
  type PdfMergeErrorCode,
} from './validation.ts';

export {
  MAX_FILE_SIZE_BYTES,
  formatFileSize,
  validatePageCounts,
  type PageCountValidation,
  type PdfMergeErrorCode,
};

export class PdfMergeError extends Error {
  readonly code: PdfMergeErrorCode;

  constructor(code: PdfMergeErrorCode, message: string) {
    super(message);
    this.name = 'PdfMergeError';
    this.code = code;
  }
}

export type ProgressCallback = (percent: number, label: string) => void | Promise<void>;

export interface InterleaveResult {
  pdfBytes: Uint8Array;
  frontPageCount: number;
  backPageCount: number;
}

function validateBufferSize(bytes: ArrayBuffer, label: string, maxBytes: number): void {
  if (bytes.byteLength === 0) {
    throw new PdfMergeError('INVALID_PDF', `${label} is empty.`);
  }
  if (bytes.byteLength > maxBytes) {
    throw new PdfMergeError(
      'FILE_TOO_LARGE',
      `${label} exceeds the ${formatFileSize(maxBytes)} limit (${formatFileSize(bytes.byteLength)}).`,
    );
  }
}

async function loadPdf(bytes: ArrayBuffer, label: string, maxBytes: number): Promise<PDFDocument> {
  validateBufferSize(bytes, label, maxBytes);

  let doc: PDFDocument;
  try {
    doc = await PDFDocument.load(bytes);
  } catch (err) {
    const detail = err instanceof Error ? err.message : '';
    if (/encrypt/i.test(detail)) {
      throw new PdfMergeError(
        'ENCRYPTED_PDF',
        `${label} is password-protected or encrypted and cannot be merged.`,
      );
    }
    throw new PdfMergeError('INVALID_PDF', `${label} could not be read as a valid PDF file.`);
  }

  if (doc.getPageCount() === 0) {
    throw new PdfMergeError('EMPTY_PDF', `${label} contains no pages.`);
  }

  return doc;
}

export async function inspectPdf(
  bytes: ArrayBuffer,
  label: string,
  maxBytes: number = MAX_FILE_SIZE_BYTES,
): Promise<{ pageCount: number }> {
  const doc = await loadPdf(bytes, label, maxBytes);
  return { pageCount: doc.getPageCount() };
}

export async function interleavePdfs(
  frontBytes: ArrayBuffer,
  backBytes: ArrayBuffer,
  onProgress?: ProgressCallback,
  maxBytes: number = MAX_FILE_SIZE_BYTES,
): Promise<InterleaveResult> {
  validateBufferSize(frontBytes, 'Front PDF', maxBytes);
  validateBufferSize(backBytes, 'Back PDF', maxBytes);

  await onProgress?.(10, 'Reading Front PDF...');
  const frontDoc = await loadPdf(frontBytes, 'Front PDF', maxBytes);

  await onProgress?.(20, 'Reading Back PDF...');
  const backDoc = await loadPdf(backBytes, 'Back PDF', maxBytes);

  const validation = validatePageCounts(frontDoc.getPageCount(), backDoc.getPageCount());
  if (!validation.valid) {
    throw new PdfMergeError(validation.code, validation.message);
  }

  const mergedDoc = await PDFDocument.create();
  const frontPages = await mergedDoc.copyPages(frontDoc, frontDoc.getPageIndices());
  const backPages = await mergedDoc.copyPages(backDoc, backDoc.getPageIndices());
  backPages.reverse();

  const maxLen = Math.max(frontPages.length, backPages.length);

  for (let i = 0; i < maxLen; i += 1) {
    const frontPage = frontPages[i];
    if (frontPage !== undefined) {
      mergedDoc.addPage(frontPage);
    }

    const backPage = backPages[i];
    if (backPage !== undefined) {
      mergedDoc.addPage(backPage);
    }

    const progress = 20 + ((i + 1) / maxLen) * 70;
    await onProgress?.(progress, `Interleaving page ${i + 1}...`);
  }

  await onProgress?.(95, 'Generating final file...');
  const pdfBytes = await mergedDoc.save();
  await onProgress?.(100, 'Done!');

  return {
    pdfBytes,
    frontPageCount: frontPages.length,
    backPageCount: backPages.length,
  };
}
