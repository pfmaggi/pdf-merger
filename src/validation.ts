export const MAX_FILE_SIZE_BYTES = 25 * 1024 * 1024;

export type PdfMergeErrorCode =
  | 'EMPTY_PDF'
  | 'ENCRYPTED_PDF'
  | 'INVALID_PDF'
  | 'FILE_TOO_LARGE'
  | 'PAGE_COUNT_MISMATCH';

export type PageCountValidation =
  | { valid: true }
  | {
      valid: false;
      code: 'EMPTY_PDF' | 'PAGE_COUNT_MISMATCH';
      message: string;
    };

export function formatFileSize(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  return Number.isInteger(mb) ? `${mb} MB` : `${mb.toFixed(1)} MB`;
}

export function validatePageCounts(
  frontPageCount: number,
  backPageCount: number,
): PageCountValidation {
  if (frontPageCount < 1) {
    return {
      valid: false,
      code: 'EMPTY_PDF',
      message: 'Front PDF contains no pages.',
    };
  }

  if (backPageCount < 1) {
    return {
      valid: false,
      code: 'EMPTY_PDF',
      message: 'Back PDF contains no pages.',
    };
  }

  if (frontPageCount === backPageCount || frontPageCount === backPageCount + 1) {
    return { valid: true };
  }

  if (backPageCount > frontPageCount) {
    return {
      valid: false,
      code: 'PAGE_COUNT_MISMATCH',
      message: `Page counts do not match (Front: ${frontPageCount}, Back: ${backPageCount}). Back PDF has more pages than Front PDF — did you swap the files?`,
    };
  }

  return {
    valid: false,
    code: 'PAGE_COUNT_MISMATCH',
    message: `Page counts do not match (Front: ${frontPageCount}, Back: ${backPageCount}). Front PDF must match Back PDF or have 1 more page.`,
  };
}
