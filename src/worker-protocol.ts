import type { PdfMergeErrorCode } from './validation.ts';

export type Slot = 'front' | 'back';

export type WorkerRequest =
  | {
      type: 'inspect';
      requestId: number;
      slot: Slot;
      label: string;
      bytes: ArrayBuffer;
    }
  | {
      type: 'merge';
      requestId: number;
      frontBytes: ArrayBuffer;
      backBytes: ArrayBuffer;
    };

export type WorkerResponse =
  | {
      type: 'inspectResult';
      requestId: number;
      slot: Slot;
      pageCount: number;
    }
  | {
      type: 'progress';
      requestId: number;
      percent: number;
      label: string;
    }
  | {
      type: 'mergeResult';
      requestId: number;
      pdfBytes: ArrayBuffer;
      frontPageCount: number;
      backPageCount: number;
    }
  | {
      type: 'error';
      requestId: number;
      slot?: Slot;
      code: PdfMergeErrorCode | 'UNKNOWN';
      message: string;
    };
