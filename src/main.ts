import './style.css';
import { MAX_FILE_SIZE_BYTES, formatFileSize, validatePageCounts } from './validation.ts';
import type { Slot, WorkerRequest, WorkerResponse } from './worker-protocol.ts';

type SlotStatus = 'empty' | 'checking' | 'ready' | 'invalid';

interface SlotState {
  status: SlotStatus;
  file: File | null;
  pageCount: number | null;
  errorMessage: string | null;
  latestRequestId: number;
}

interface PendingInspectRequest {
  kind: 'inspect';
  resolve: (pageCount: number) => void;
  reject: (err: Error) => void;
  timeoutId: number;
}

interface PendingMergeRequest {
  kind: 'merge';
  onProgress: (percent: number, label: string) => void;
  resolve: (result: { pdfBytes: ArrayBuffer; frontPageCount: number; backPageCount: number }) => void;
  reject: (err: Error) => void;
  timeoutId: number;
}

type PendingRequest = PendingInspectRequest | PendingMergeRequest;

// Watchdog limits: pdf-lib has no resource limits of its own, so a pathological
// PDF could keep the worker busy forever. Merges reset the timer on progress.
const INSPECT_TIMEOUT_MS = 60_000;
const MERGE_IDLE_TIMEOUT_MS = 90_000;
const TIMEOUT_MESSAGE = 'Processing the PDF took too long and was stopped.';
const RESTART_MESSAGE = 'The PDF worker was restarted. Please select the file again.';

const DEFAULT_HINT = 'Select or drop a PDF';
const DEFAULT_META = `Max ${formatFileSize(MAX_FILE_SIZE_BYTES)}`;

function getElement<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (el === null) {
    throw new Error(`Missing required element #${id}`);
  }
  return el as T;
}

const form = getElement<HTMLFormElement>('mergeForm');
const mergeBtn = getElement<HTMLButtonElement>('mergeBtn');
const progressContainer = getElement<HTMLDivElement>('progressContainer');
const progressBar = getElement<HTMLProgressElement>('progressBar');
const statusLabel = getElement<HTMLSpanElement>('statusLabel');
const percentText = getElement<HTMLSpanElement>('percentText');
const errorAlert = getElement<HTMLDivElement>('errorAlert');
const statusText = getElement<HTMLParagraphElement>('status');

const slotTitles: Record<Slot, string> = {
  front: 'Front PDF',
  back: 'Back PDF',
};

const slots: Record<
  Slot,
  {
    input: HTMLInputElement;
    dropZone: HTMLDivElement;
    label: HTMLSpanElement;
    meta: HTMLSpanElement;
    state: SlotState;
  }
> = {
  front: {
    input: getElement<HTMLInputElement>('frontFile'),
    dropZone: getElement<HTMLDivElement>('dropZoneFront'),
    label: getElement<HTMLSpanElement>('frontLabel'),
    meta: getElement<HTMLSpanElement>('frontMeta'),
    state: {
      status: 'empty',
      file: null,
      pageCount: null,
      errorMessage: null,
      latestRequestId: 0,
    },
  },
  back: {
    input: getElement<HTMLInputElement>('backFile'),
    dropZone: getElement<HTMLDivElement>('dropZoneBack'),
    label: getElement<HTMLSpanElement>('backLabel'),
    meta: getElement<HTMLSpanElement>('backMeta'),
    state: {
      status: 'empty',
      file: null,
      pageCount: null,
      errorMessage: null,
      latestRequestId: 0,
    },
  },
};

let worker: Worker | null = null;
let nextRequestId = 0;
const pendingRequests = new Map<number, PendingRequest>();

let isMerging = false;
let completedMessage: string | null = null;
let mergeErrorMessage: string | null = null;

function resetWorkerWithError(message: string, culpritRequestId?: number): void {
  if (worker !== null) {
    worker.terminate();
    worker = null;
  }
  for (const [requestId, pending] of pendingRequests) {
    window.clearTimeout(pending.timeoutId);
    const isCulprit = culpritRequestId === undefined || requestId === culpritRequestId;
    pending.reject(new Error(isCulprit ? message : RESTART_MESSAGE));
  }
  pendingRequests.clear();
}

function startWatchdog(requestId: number, ms: number): number {
  return window.setTimeout(() => {
    if (pendingRequests.has(requestId)) {
      resetWorkerWithError(TIMEOUT_MESSAGE, requestId);
    }
  }, ms);
}

function ensureWorker(): Worker {
  if (worker !== null) {
    return worker;
  }

  const instance = new Worker(new URL('./pdf.worker.ts', import.meta.url), { type: 'module' });

  instance.addEventListener('message', (event: MessageEvent<WorkerResponse>) => {
    const msg = event.data;
    const pending = pendingRequests.get(msg.requestId);
    if (pending === undefined) {
      return;
    }

    if (msg.type === 'progress') {
      if (pending.kind === 'merge') {
        window.clearTimeout(pending.timeoutId);
        pending.timeoutId = startWatchdog(msg.requestId, MERGE_IDLE_TIMEOUT_MS);
        pending.onProgress(msg.percent, msg.label);
      }
      return;
    }

    window.clearTimeout(pending.timeoutId);
    pendingRequests.delete(msg.requestId);

    if (msg.type === 'error') {
      pending.reject(new Error(msg.message));
      return;
    }

    if (msg.type === 'inspectResult' && pending.kind === 'inspect') {
      pending.resolve(msg.pageCount);
      return;
    }

    if (msg.type === 'mergeResult' && pending.kind === 'merge') {
      pending.resolve({
        pdfBytes: msg.pdfBytes,
        frontPageCount: msg.frontPageCount,
        backPageCount: msg.backPageCount,
      });
    }
  });

  instance.addEventListener('error', () => {
    resetWorkerWithError('PDF worker failed unexpectedly. Please try again.');
  });

  instance.addEventListener('messageerror', () => {
    resetWorkerWithError('Failed to communicate with PDF worker. Please try again.');
  });

  worker = instance;
  return instance;
}

function inspectInWorker(slot: Slot, label: string, bytes: ArrayBuffer): Promise<number> {
  const instance = ensureWorker();
  nextRequestId += 1;
  const requestId = nextRequestId;

  return new Promise<number>((resolve, reject) => {
    pendingRequests.set(requestId, {
      kind: 'inspect',
      resolve,
      reject,
      timeoutId: startWatchdog(requestId, INSPECT_TIMEOUT_MS),
    });
    const req: WorkerRequest = { type: 'inspect', requestId, slot, label, bytes };
    instance.postMessage(req, [bytes]);
  });
}

function mergeInWorker(
  frontBytes: ArrayBuffer,
  backBytes: ArrayBuffer,
  onProgress: (percent: number, label: string) => void,
): Promise<{ pdfBytes: ArrayBuffer; frontPageCount: number; backPageCount: number }> {
  const instance = ensureWorker();
  nextRequestId += 1;
  const requestId = nextRequestId;

  return new Promise((resolve, reject) => {
    pendingRequests.set(requestId, {
      kind: 'merge',
      onProgress,
      resolve,
      reject,
      timeoutId: startWatchdog(requestId, MERGE_IDLE_TIMEOUT_MS),
    });
    const req: WorkerRequest = { type: 'merge', requestId, frontBytes, backBytes };
    instance.postMessage(req, [frontBytes, backBytes]);
  });
}

function isPdfFile(file: File): boolean {
  return file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');
}

function setMergeEnabled(enabled: boolean): void {
  if (enabled) {
    mergeBtn.removeAttribute('aria-disabled');
  } else {
    mergeBtn.setAttribute('aria-disabled', 'true');
  }
}

function showFeedbackError(message: string): void {
  const formatted = message.startsWith('Error:') ? message : `Error: ${message}`;
  errorAlert.textContent = formatted;
  errorAlert.classList.remove('invisible');
  errorAlert.removeAttribute('aria-hidden');

  statusText.textContent = '';
  statusText.classList.add('invisible');
  statusText.setAttribute('aria-hidden', 'true');
}

function showFeedbackStatus(message: string): void {
  errorAlert.textContent = '';
  errorAlert.classList.add('invisible');
  errorAlert.setAttribute('aria-hidden', 'true');

  statusText.textContent = message;
  statusText.classList.remove('invisible');
  statusText.removeAttribute('aria-hidden');
}

function setSlotVisual(
  slot: Slot,
  labelText: string,
  metaText: string,
  tone: 'neutral' | 'ready' | 'error',
): void {
  const { label, meta } = slots[slot];
  label.textContent = labelText;
  meta.textContent = metaText;

  label.classList.remove('text-slate-600', 'text-blue-700', 'text-red-700', 'font-medium');
  meta.classList.remove('text-slate-600', 'text-red-700', 'font-medium');

  if (tone === 'ready') {
    label.classList.add('text-blue-700', 'font-medium');
    meta.classList.add('text-slate-600', 'font-medium');
  } else if (tone === 'error') {
    label.classList.add('text-red-700', 'font-medium');
    meta.classList.add('text-red-700', 'font-medium');
  } else {
    label.classList.add('text-slate-600');
    meta.classList.add('text-slate-600');
  }
}

function syncUiState(): void {
  if (isMerging) {
    setMergeEnabled(false);
    showFeedbackStatus('Merging PDFs...');
    return;
  }

  const front = slots.front.state;
  const back = slots.back.state;

  if (front.status === 'invalid' || back.status === 'invalid') {
    setMergeEnabled(false);
    const messages = [front.errorMessage, back.errorMessage].filter(
      (msg): msg is string => msg !== null,
    );
    showFeedbackError(messages.join(' '));
    return;
  }

  if (front.status === 'checking' || back.status === 'checking') {
    setMergeEnabled(false);
    showFeedbackStatus('Checking PDF pages...');
    return;
  }

  if (front.status === 'empty' && back.status === 'empty') {
    setMergeEnabled(false);
    showFeedbackStatus('Select Front and Back PDFs to merge.');
    return;
  }

  if (front.status === 'empty') {
    setMergeEnabled(false);
    showFeedbackStatus('No Front PDF loaded. Select the Front Pages PDF to continue.');
    return;
  }

  if (back.status === 'empty') {
    setMergeEnabled(false);
    showFeedbackStatus('No Back PDF loaded. Select the Back Pages PDF to continue.');
    return;
  }

  const frontPages = front.pageCount;
  const backPages = back.pageCount;
  if (frontPages === null || backPages === null) {
    setMergeEnabled(false);
    return;
  }

  const validation = validatePageCounts(frontPages, backPages);
  if (!validation.valid) {
    setMergeEnabled(false);
    showFeedbackError(validation.message);
    return;
  }

  if (mergeErrorMessage !== null) {
    setMergeEnabled(true);
    showFeedbackError(mergeErrorMessage);
    return;
  }

  setMergeEnabled(true);
  if (completedMessage !== null) {
    showFeedbackStatus(completedMessage);
    return;
  }

  showFeedbackStatus(
    `Ready to merge (${frontPages} front + ${backPages} back = ${frontPages + backPages} pages).`,
  );
}

function setProgressVisible(visible: boolean): void {
  progressContainer.classList.toggle('invisible', !visible);
  progressContainer.classList.toggle('opacity-0', !visible);
  progressContainer.classList.toggle('pointer-events-none', !visible);
  if (visible) {
    progressContainer.removeAttribute('aria-hidden');
  } else {
    progressContainer.setAttribute('aria-hidden', 'true');
  }
}

function updateProgress(percent: number, label: string): void {
  const clamped = Math.max(0, Math.min(100, Math.round(percent)));
  progressBar.value = clamped;
  percentText.textContent = `${clamped}%`;
  statusLabel.textContent = label;
}

function resetProgress(): void {
  progressBar.value = 0;
  percentText.textContent = '0%';
  statusLabel.textContent = 'Merging...';
}

async function handleFileSelection(slot: Slot, file: File | null, focusOnError: boolean): Promise<void> {
  const entry = slots[slot];
  const state = entry.state;
  state.latestRequestId += 1;
  const reqId = state.latestRequestId;

  completedMessage = null;
  mergeErrorMessage = null;
  setProgressVisible(false);
  resetProgress();

  if (file === null) {
    state.status = 'empty';
    state.file = null;
    state.pageCount = null;
    state.errorMessage = null;
    setSlotVisual(slot, DEFAULT_HINT, DEFAULT_META, 'neutral');
    syncUiState();
    return;
  }

  const label = slotTitles[slot];

  if (!isPdfFile(file)) {
    state.status = 'invalid';
    state.file = null;
    state.pageCount = null;
    state.errorMessage = `${label} must be a valid PDF file.`;
    setSlotVisual(slot, file.name, 'Invalid file type', 'error');
    syncUiState();
    if (focusOnError) {
      entry.input.focus();
    }
    return;
  }

  if (file.size === 0) {
    state.status = 'invalid';
    state.file = null;
    state.pageCount = null;
    state.errorMessage = `${label} is empty.`;
    setSlotVisual(slot, file.name, 'Empty file', 'error');
    syncUiState();
    if (focusOnError) {
      entry.input.focus();
    }
    return;
  }

  if (file.size > MAX_FILE_SIZE_BYTES) {
    state.status = 'invalid';
    state.file = null;
    state.pageCount = null;
    state.errorMessage = `${label} exceeds the ${formatFileSize(MAX_FILE_SIZE_BYTES)} limit (${formatFileSize(file.size)}).`;
    setSlotVisual(slot, file.name, `Too large (${formatFileSize(file.size)})`, 'error');
    syncUiState();
    if (focusOnError) {
      entry.input.focus();
    }
    return;
  }

  state.status = 'checking';
  state.file = file;
  state.pageCount = null;
  state.errorMessage = null;
  setSlotVisual(slot, file.name, 'Checking PDF...', 'ready');
  syncUiState();

  try {
    const buffer = await file.arrayBuffer();
    if (reqId !== state.latestRequestId) {
      return;
    }

    const pageCount = await inspectInWorker(slot, label, buffer);
    if (reqId !== state.latestRequestId) {
      return;
    }

    state.status = 'ready';
    state.pageCount = pageCount;
    state.errorMessage = null;
    setSlotVisual(slot, file.name, `${pageCount} ${pageCount === 1 ? 'page' : 'pages'}`, 'ready');
    syncUiState();
  } catch (err) {
    if (reqId !== state.latestRequestId) {
      return;
    }

    state.status = 'invalid';
    state.file = null;
    state.pageCount = null;
    state.errorMessage =
      err instanceof Error ? err.message : `${label} could not be read as a valid PDF file.`;
    setSlotVisual(slot, file.name, 'Invalid PDF', 'error');
    syncUiState();
    if (focusOnError) {
      entry.input.focus();
    }
  }
}

function wireSlot(slot: Slot): void {
  const { input, dropZone } = slots[slot];
  let dragDepth = 0;

  input.addEventListener('change', () => {
    const file = input.files?.[0] ?? null;
    void handleFileSelection(slot, file, true);
  });

  dropZone.addEventListener('dragenter', (event) => {
    event.preventDefault();
    dragDepth += 1;
    dropZone.classList.add('drop-zone--over');
  });

  dropZone.addEventListener('dragover', (event) => {
    event.preventDefault();
    if (event.dataTransfer !== null) {
      event.dataTransfer.dropEffect = 'copy';
    }
  });

  dropZone.addEventListener('dragleave', (event) => {
    event.preventDefault();
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) {
      dropZone.classList.remove('drop-zone--over');
    }
  });

  dropZone.addEventListener('drop', (event) => {
    event.preventDefault();
    dragDepth = 0;
    dropZone.classList.remove('drop-zone--over');

    const file = event.dataTransfer?.files[0] ?? null;
    if (file === null) {
      return;
    }

    input.value = '';
    void handleFileSelection(slot, file, true);
  });
}

function triggerDownload(pdfBuffer: ArrayBuffer): void {
  const blob = new Blob([pdfBuffer], { type: 'application/pdf' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `merged_${Date.now()}.pdf`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 1000);
}

wireSlot('front');
wireSlot('back');
syncUiState();

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (isMerging) {
    return;
  }

  const frontState = slots.front.state;
  const backState = slots.back.state;

  if (mergeBtn.getAttribute('aria-disabled') === 'true') {
    syncUiState();
    if (frontState.status === 'empty' || frontState.status === 'invalid') {
      slots.front.input.focus();
    } else if (backState.status === 'empty' || backState.status === 'invalid') {
      slots.back.input.focus();
    } else {
      slots.front.input.focus();
    }
    return;
  }

  const frontFile = frontState.file;
  const backFile = backState.file;
  if (frontFile === null || backFile === null) {
    syncUiState();
    return;
  }

  isMerging = true;
  completedMessage = null;
  mergeErrorMessage = null;
  form.setAttribute('aria-busy', 'true');
  resetProgress();
  setProgressVisible(true);
  syncUiState();

  try {
    const [frontBuffer, backBuffer] = await Promise.all([
      frontFile.arrayBuffer(),
      backFile.arrayBuffer(),
    ]);

    const result = await mergeInWorker(frontBuffer, backBuffer, updateProgress);
    triggerDownload(result.pdfBytes);
    completedMessage = `Processing complete! Downloaded ${result.frontPageCount + result.backPageCount} interleaved pages.`;
  } catch (err) {
    setProgressVisible(false);
    resetProgress();
    mergeErrorMessage =
      err instanceof Error ? err.message : 'An unexpected error occurred while merging the PDFs.';
  } finally {
    isMerging = false;
    form.removeAttribute('aria-busy');
    syncUiState();
  }
});
