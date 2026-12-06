import { inspectPdf, interleavePdfs, PdfMergeError } from './pdf.ts';
import type { WorkerRequest, WorkerResponse } from './worker-protocol.ts';

interface WorkerScope {
  postMessage(message: WorkerResponse, transfer?: Transferable[]): void;
  addEventListener(type: 'message', listener: (event: MessageEvent<WorkerRequest>) => void): void;
}

const workerScope = globalThis as unknown as WorkerScope;

workerScope.addEventListener('message', (event) => {
  const msg = event.data;

  void (async () => {
    try {
      if (msg.type === 'inspect') {
        const { pageCount } = await inspectPdf(msg.bytes, msg.label);
        workerScope.postMessage({
          type: 'inspectResult',
          requestId: msg.requestId,
          slot: msg.slot,
          pageCount,
        });
        return;
      }

      const result = await interleavePdfs(msg.frontBytes, msg.backBytes, (percent, label) => {
        workerScope.postMessage({
          type: 'progress',
          requestId: msg.requestId,
          percent,
          label,
        });
      });

      const out = new Uint8Array(result.pdfBytes.byteLength);
      out.set(result.pdfBytes);
      workerScope.postMessage(
        {
          type: 'mergeResult',
          requestId: msg.requestId,
          pdfBytes: out.buffer,
          frontPageCount: result.frontPageCount,
          backPageCount: result.backPageCount,
        },
        [out.buffer],
      );
    } catch (err) {
      const code = err instanceof PdfMergeError ? err.code : 'UNKNOWN';
      const message =
        err instanceof PdfMergeError
          ? err.message
          : 'An unexpected error occurred while processing the PDF.';

      if (msg.type === 'inspect') {
        workerScope.postMessage({
          type: 'error',
          requestId: msg.requestId,
          slot: msg.slot,
          code,
          message,
        });
        return;
      }

      workerScope.postMessage({
        type: 'error',
        requestId: msg.requestId,
        code,
        message,
      });
    }
  })();
});
