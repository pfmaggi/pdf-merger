import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument } from 'pdf-lib';
import { inspectPdf, interleavePdfs, PdfMergeError, validatePageCounts } from './pdf.ts';

async function makePdf(pageWidths: number[]): Promise<ArrayBuffer> {
  const doc = await PDFDocument.create();
  for (const width of pageWidths) {
    doc.addPage([width, 400]);
  }
  const bytes = await doc.save();
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function makeZeroPagePdf(): ArrayBuffer {
  const header = '%PDF-1.4\n';
  const obj1 = '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n';
  const obj2 = '2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\n';
  const offset1 = header.length;
  const offset2 = offset1 + obj1.length;
  const xrefOffset = offset2 + obj2.length;
  const xref =
    'xref\n0 3\n' +
    '0000000000 65535 f \n' +
    `${String(offset1).padStart(10, '0')} 00000 n \n` +
    `${String(offset2).padStart(10, '0')} 00000 n \n` +
    `trailer\n<< /Size 3 /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  const encoded = new TextEncoder().encode(header + obj1 + obj2 + xref);
  const copy = new Uint8Array(encoded.byteLength);
  copy.set(encoded);
  return copy.buffer;
}

async function readPageWidths(bytes: Uint8Array): Promise<number[]> {
  const doc = await PDFDocument.load(bytes);
  return doc.getPages().map((page) => page.getSize().width);
}

describe('validatePageCounts', () => {
  it('accepts equal counts and front = back + 1 when both have >= 1 page', () => {
    assert.deepStrictEqual(validatePageCounts(1, 1), { valid: true });
    assert.deepStrictEqual(validatePageCounts(3, 3), { valid: true });
    assert.deepStrictEqual(validatePageCounts(2, 1), { valid: true });
    assert.deepStrictEqual(validatePageCounts(3, 2), { valid: true });
  });

  it('rejects 0-page combinations including 1 + 0', () => {
    for (const [front, back] of [
      [0, 0],
      [1, 0],
      [0, 1],
    ] as const) {
      const res = validatePageCounts(front, back);
      assert.equal(res.valid, false);
      if (!res.valid) {
        assert.equal(res.code, 'EMPTY_PDF');
      }
    }
  });

  it('rejects mismatched counts with a swap hint when back > front', () => {
    const backLonger = validatePageCounts(2, 3);
    assert.equal(backLonger.valid, false);
    if (!backLonger.valid) {
      assert.equal(backLonger.code, 'PAGE_COUNT_MISMATCH');
      assert.match(backLonger.message, /swap/i);
    }

    const tooManyFront = validatePageCounts(4, 2);
    assert.equal(tooManyFront.valid, false);
    if (!tooManyFront.valid) {
      assert.equal(tooManyFront.code, 'PAGE_COUNT_MISMATCH');
    }
  });
});

describe('inspectPdf', () => {
  it('returns exact page count for valid PDFs', async () => {
    const onePage = await makePdf([100]);
    const threePages = await makePdf([100, 200, 300]);

    assert.deepStrictEqual(await inspectPdf(onePage, 'Front PDF'), { pageCount: 1 });
    assert.deepStrictEqual(await inspectPdf(threePages, 'Back PDF'), { pageCount: 3 });
  });

  it('rejects 0-page PDFs with EMPTY_PDF', async () => {
    await assert.rejects(
      () => inspectPdf(makeZeroPagePdf(), 'Front PDF'),
      (err: unknown) => err instanceof PdfMergeError && err.code === 'EMPTY_PDF',
    );
  });

  it('rejects empty 0-byte buffers and invalid bytes with INVALID_PDF', async () => {
    await assert.rejects(
      () => inspectPdf(new ArrayBuffer(0), 'Front PDF'),
      (err: unknown) => err instanceof PdfMergeError && err.code === 'INVALID_PDF',
    );

    const invalid = new TextEncoder().encode('not a pdf document').buffer;
    await assert.rejects(
      () => inspectPdf(invalid, 'Front PDF'),
      (err: unknown) => err instanceof PdfMergeError && err.code === 'INVALID_PDF',
    );
  });

  it('rejects buffers exceeding maxBytes with FILE_TOO_LARGE', async () => {
    const pdf = await makePdf([100]);
    await assert.rejects(
      () => inspectPdf(pdf, 'Front PDF', 16),
      (err: unknown) => err instanceof PdfMergeError && err.code === 'FILE_TOO_LARGE',
    );
  });
});

describe('interleavePdfs', () => {
  it('interleaves single-sheet and even front + reversed back pages', async () => {
    const singleFront = await makePdf([100]);
    const singleBack = await makePdf([200]);
    const singleResult = await interleavePdfs(singleFront, singleBack);
    assert.deepStrictEqual(await readPageWidths(singleResult.pdfBytes), [100, 200]);

    const front = await makePdf([100, 300, 500]);
    const back = await makePdf([600, 400, 200]);
    const result = await interleavePdfs(front, back);
    assert.deepStrictEqual(await readPageWidths(result.pdfBytes), [100, 200, 300, 400, 500, 600]);
    assert.equal(result.frontPageCount, 3);
    assert.equal(result.backPageCount, 3);
  });

  it('handles odd duplex counts (3 front + 2 back)', async () => {
    const front = await makePdf([100, 300, 500]);
    const back = await makePdf([400, 200]);

    const result = await interleavePdfs(front, back);
    const widths = await readPageWidths(result.pdfBytes);

    assert.deepStrictEqual(widths, [100, 200, 300, 400, 500]);
    assert.equal(result.frontPageCount, 3);
    assert.equal(result.backPageCount, 2);
  });

  it('rejects invalid page count combinations with PAGE_COUNT_MISMATCH', async () => {
    const one = await makePdf([100]);
    const two = await makePdf([100, 300]);
    const three = await makePdf([600, 400, 200]);
    const four = await makePdf([100, 300, 500, 700]);

    await assert.rejects(
      () => interleavePdfs(one, three),
      (err: unknown) => err instanceof PdfMergeError && err.code === 'PAGE_COUNT_MISMATCH',
    );

    await assert.rejects(
      () => interleavePdfs(two, three),
      (err: unknown) =>
        err instanceof PdfMergeError &&
        err.code === 'PAGE_COUNT_MISMATCH' &&
        /swap/i.test(err.message),
    );

    await assert.rejects(
      () => interleavePdfs(four, two),
      (err: unknown) => err instanceof PdfMergeError && err.code === 'PAGE_COUNT_MISMATCH',
    );
  });

  it('rejects oversized inputs with FILE_TOO_LARGE', async () => {
    const front = await makePdf([100]);
    const back = await makePdf([200]);

    await assert.rejects(
      () => interleavePdfs(front, back, undefined, 16),
      (err: unknown) => err instanceof PdfMergeError && err.code === 'FILE_TOO_LARGE',
    );
  });

  it('reports monotonically non-decreasing progress ending at 100', async () => {
    const front = await makePdf([100, 300]);
    const back = await makePdf([400, 200]);
    const steps: Array<{ percent: number; label: string }> = [];

    await interleavePdfs(front, back, (percent, label) => {
      steps.push({ percent, label });
    });

    assert.ok(steps.length >= 5);
    for (let i = 1; i < steps.length; i += 1) {
      const prev = steps[i - 1];
      const curr = steps[i];
      assert.ok(prev !== undefined && curr !== undefined);
      assert.ok(curr.percent >= prev.percent);
    }
    assert.equal(steps[steps.length - 1]?.percent, 100);
  });

  it('throws EMPTY_PDF for a 0-page front or back PDF', async () => {
    const empty = makeZeroPagePdf();
    const nonEmpty = await makePdf([100]);

    await assert.rejects(
      () => interleavePdfs(empty, nonEmpty),
      (err: unknown) => err instanceof PdfMergeError && err.code === 'EMPTY_PDF',
    );

    await assert.rejects(
      () => interleavePdfs(nonEmpty, empty),
      (err: unknown) => err instanceof PdfMergeError && err.code === 'EMPTY_PDF',
    );
  });

  it('throws INVALID_PDF for corrupt or non-PDF bytes', async () => {
    const valid = await makePdf([100]);
    const invalid = new TextEncoder().encode('not a pdf document').buffer;

    await assert.rejects(
      () => interleavePdfs(invalid, valid),
      (err: unknown) => err instanceof PdfMergeError && err.code === 'INVALID_PDF',
    );

    await assert.rejects(
      () => interleavePdfs(valid, invalid),
      (err: unknown) => err instanceof PdfMergeError && err.code === 'INVALID_PDF',
    );
  });
});
