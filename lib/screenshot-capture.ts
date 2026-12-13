import { billListInstruction, dateFromScreenshotName, indexedScreenshotInstruction, readIndexedScreenshotResponse, readScreenshotResponse, screenshotInstruction, screenshotRowKey, type ScreenshotCandidate, type ScreenshotCard, type ScreenshotDateHint } from './screenshot-bills';
import { hasUnfinishedRecognition, keepRecognitionImage, markInvalidRecognition, readRecognitionImage, recognizeOnce, recognitionRequests, RecognitionRequestError } from './screenshot-request-cache';

export const MAX_SCREENSHOTS = 8;
const MAX_IMAGE_BYTES = 24 * 1024 * 1024;
const SUPPORTED = /^image\/(png|jpeg|webp)$/;
const IMAGE_EXTENSION = /\.(png|jpe?g|webp)$/i;

type Share = { id: string; name: string; mime: string };
type CaptureProblem = { message: string; uncertain: boolean; transferBackfill?: boolean };
type CaptureResult = {
  cards: ScreenshotCard[];
  skipped: number;
  hints?: ScreenshotDateHint[];
  duplicateImages?: number;
  problems?: CaptureProblem[];
  billTransfersScanned?: boolean;
  reviewedNullRows?: boolean;
  backfilledImages?: string[];
  backfillRows?: string[];
  transferRevision?: boolean;
};
export type ScreenshotJob = {
  id: string;
  created: number;
  files: File[];
  status: 'queued' | 'failed' | 'done' | 'undone';
  pending: ScreenshotCandidate[];
  dismissed?: string[];
  skipped: number;
  duplicates?: number;
  timeMatches?: { id: string; clock: string; notification: boolean }[];
  error?: string;
  uncertain?: boolean;
  transferBackfill?: boolean;
  recognizesTransferBackfill?: boolean;
  allowRetry?: boolean;
  shares: string[];
  analysis?: CaptureResult;
};

export interface ScreenshotBridge {
  openPicker?(): void;
  isConfigured(): boolean;
  hasShared(): boolean;
  saveKey(key: string): string;
  takeShared(): string;
  releaseShared(ids: string): void;
  recognize(id: string, prompt: string, dataUrl: string, thinking: boolean): void;
  setBusy(busy: boolean): void;
  announce(message: string): void;
}
declare global {
  interface Window {
    AndroidScreenshots?: ScreenshotBridge;
    YouyuScreenshotsAvailable?: () => void;
    YouyuScreenshotBack?: () => boolean;
    YouyuScreenshotResult?: (id: string, result: { text?: string; error?: string; rejected?: boolean }) => void;
  }
}

function openJobs(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('youyu-screenshots', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('jobs', { keyPath: 'id' });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(Error('无法打开截图记账记录'));
  });
}

async function withJobs<T>(mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest<T>) {
  const db = await openJobs();
  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = db.transaction('jobs', mode);
      const request = work(transaction.objectStore('jobs'));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onabort = () => reject(Error('无法保存截图任务，请检查本机存储'));
    });
  } finally { db.close(); }
}

export const getScreenshotJobs = () => withJobs<ScreenshotJob[]>('readonly', store => store.getAll());
export const putScreenshotJob = (job: ScreenshotJob) => withJobs('readwrite', store => store.put(job));
export const removeScreenshotJob = (id: string) => withJobs('readwrite', store => store.delete(id));

export function validateScreenshotFiles(files: File[]) {
  if (!files.length || files.length > MAX_SCREENSHOTS) throw Error(`一次请选择 1–${MAX_SCREENSHOTS} 张截图`);
  for (const file of files) {
    if (!SUPPORTED.test(file.type) && (file.type || !IMAGE_EXTENSION.test(file.name))) throw Error('请选择 PNG、JPG 或 WebP 截图');
    if (!file.size || file.size > MAX_IMAGE_BYTES) throw Error('单张截图请控制在 24 MB 以内');
  }
}

export async function readSharedScreenshots(bridge: ScreenshotBridge, known: Set<string>) {
  const shared = (JSON.parse(bridge.takeShared()) as Share[]).filter(file => !known.has(file.id)).slice(0, MAX_SCREENSHOTS);
  if (!shared.length) return { files: [], ids: [] };
  const results = await Promise.allSettled(shared.map(async ({ id, name, mime }) => {
    const response = await fetch(`/__shared_screenshots/${encodeURIComponent(id)}`);
    if (!response.ok) throw Error('无法读取分享过来的截图');
    const image = await response.blob();
    return new File([image], name, { type: SUPPORTED.test(image.type) ? image.type : mime });
  }));
  const files = results.flatMap(result => result.status === 'fulfilled' ? [result.value] : []);
  return { files, ids: shared.map(file => file.id), missing: shared.length - files.length };
}

function jpeg(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(Error('无法读取截图像素')), 'image/jpeg', 0.91));
}

function asDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(Error('读取截图失败'));
    reader.readAsDataURL(blob);
  });
}

async function crop(image: ImageBitmap, from: number, height: number, maxWidth: number) {
  const width = Math.min(image.width, maxWidth);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = Math.max(1, Math.round(height * width / image.width));
  const context = canvas.getContext('2d');
  if (!context) throw Error('无法读取截图像素');
  context.fillStyle = '#fff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(image, 0, from, image.width, height, 0, 0, canvas.width, canvas.height);
  try { return await jpeg(canvas); } finally { canvas.width = 1; canvas.height = 1; }
}

export async function previewScreenshotCard(file: File, card: ScreenshotCard) {
  const image = await createImageBitmap(file);
  try {
    const from = Math.max(0, Math.floor(image.height * card.top / 1000) - 16);
    const end = Math.min(image.height, Math.ceil(image.height * card.bottom / 1000) + 16);
    return await crop(image, from, Math.max(1, end - from), 650);
  } finally { image.close(); }
}

type BridgeReply = { text?: string; error?: string; rejected?: boolean };
const bridgeCallbacks = new Map<string, (result: BridgeReply) => void>();
const problem = (error: unknown): CaptureProblem => ({ message: error instanceof Error ? error.message : '有截图分段暂时无法识别', uncertain: error instanceof RecognitionRequestError && error.kind === 'uncertain' });

async function digest(bytes: BufferSource) {
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}

// Resume the original batch so that a previous partial success does not make
// an unfinished image look like a fully imported duplicate.
export async function unfinishedJobFor(file: File, jobs: ScreenshotJob[]) {
  const unfinished = jobs.filter(job => job.status === 'failed' && job.files.some(old => old.size === file.size));
  if (!unfinished.length) return;
  const hash = await digest(await file.arrayBuffer());
  for (const job of unfinished) {
    for (const old of job.files) {
      if (old.size === file.size && await digest(await old.arrayBuffer()) === hash) return job;
    }
  }
}

function requestRecognition(bridge: ScreenshotBridge, key: string, prompt: string, dataUrl: string, thinking: boolean, allowRetry: boolean) {
  return recognizeOnce(key, () => new Promise<string>((resolve, reject) => {
    window.YouyuScreenshotResult = (id, result) => bridgeCallbacks.get(id)?.(result);
    const id = crypto.randomUUID();
    const timeout = window.setTimeout(() => {
      bridgeCallbacks.delete(id);
      reject(new RecognitionRequestError('识别等待超时，已有结果会保留。', 'uncertain'));
    }, 95000);
    const finish = (result: BridgeReply) => {
      clearTimeout(timeout);
      bridgeCallbacks.delete(id);
      if (result.text) resolve(result.text);
      else reject(new RecognitionRequestError(result.error || '截图识别未完成', result.rejected ? 'rejected' : 'uncertain'));
    };
    bridgeCallbacks.set(id, finish);
    try { bridge.recognize(id, prompt, dataUrl, thinking); }
    catch { finish({ error: '无法启动截图识别，请重试', rejected: true }); }
  }), allowRetry);
}

async function readRecognition<T>(bridge: ScreenshotBridge, key: string, prompt: string, input: string, thinking: boolean, allowRetry: boolean, parse: (text: string) => T) {
  const text = await requestRecognition(bridge, key, prompt, input, thinking, allowRetry);
  try { return parse(text); }
  catch {
    await markInvalidRecognition(key);
    throw new RecognitionRequestError('有分段返回的内容不完整，已有结果会保留。');
  }
}

type Panel = { top: number; bottom: number; header?: { top: number; bottom: number } };

function scanColumns(image: ImageBitmap, positions: number[], onRow: (y: number, pixels: Uint8ClampedArray, offset: number) => void) {
  const canvas = document.createElement('canvas');
  canvas.width = positions.length;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) return;
  const columns = positions.map(proportion => Math.round(image.width * proportion));
  for (let start = 0; start < image.height; start += 4096) {
    const length = Math.min(4096, image.height - start);
    canvas.height = length;
    columns.forEach((x, i) => context.drawImage(image, x, start, 1, length, i, 0, 1, length));
    const pixels = context.getImageData(0, 0, canvas.width, length).data;
    for (let row = 0; row < length; row++) onRow(start + row, pixels, row * canvas.width * 4);
  }
  canvas.height = 1;
}

function billListPanels(image: ImageBitmap): Panel[] {
  if (image.height < image.width * 1.3) return [];
  const separators: number[] = [];
  const headings: Panel[] = [];
  let grayStart = -1;
  let ruleStart = -1;
  function finishRule(y: number) {
    if (ruleStart >= 0 && y - ruleStart <= Math.max(5, image.width * 0.014)) separators.push(ruleStart);
    ruleStart = -1;
  }
  scanColumns(image, [0.018, 0.17, 0.24, 0.48, 0.77, 0.98], (y, p, i) => {
    const gray = p[i] < 245 && p[i + 20] < 245;
    const rule = !gray && p[i + 4] >= 248 && [8, 12, 16, 20].every(offset => p[i + offset] < 248);
    if (gray) {
      if (grayStart < 0) grayStart = y;
    } else if (grayStart >= 0) {
      if (y - grayStart > image.width * 0.057) headings.push({ top: grayStart, bottom: y });
      grayStart = -1;
    }
    if (rule) { if (ruleStart < 0) ruleStart = y; }
    else finishRule(y);
  });
  if (!headings.length) return [];
  const gaps = separators.slice(1).map((y, i) => y - separators[i]).filter(delta => delta >= image.width * 0.10 && delta <= image.width * 0.32).sort((a, b) => a - b);
  if (gaps.length < 3) return [];
  const step = gaps[Math.floor(gaps.length / 2)];
  if (gaps.filter(gap => Math.abs(gap - step) <= step * 0.12).length < 3) return [];
  const panels: Panel[] = [];
  for (const [index, heading] of headings.entries()) {
    const end = headings[index + 1]?.top ?? image.height;
    const header = { top: Math.max(heading.top, heading.bottom - Math.round(step * 0.8)), bottom: heading.bottom };
    const edges = separators.filter(y => y > heading.bottom && y < end);
    let top = heading.bottom;
    for (const bottom of [...edges, end]) {
      if (bottom - top < step * 0.18) continue;
      if (bottom - top >= step * 0.67 && bottom - top <= step * 1.32) panels.push({ top, bottom, header });
      top = bottom;
    }
  }
  return panels.length >= 4 && panels.length <= 75 ? panels : [];
}

function notificationPanels(image: ImageBitmap): Panel[] {
  if (image.height < image.width * 4) return [];
  const maxGap = Math.max(4, Math.round(image.width / 100));
  const panels: Panel[] = [];
  let top = -1;
  let last = -1;
  function finish() {
    if (top >= 0 && last - top >= image.width * 0.16 && last - top <= image.width * 2.6) panels.push({ top, bottom: last + 1 });
    top = -1;
  }
  scanColumns(image, [0.018, 0.07, 0.93], (y, pixels, i) => {
    if (pixels[i] < 240 && [4, 5, 6, 8, 9, 10].every(offset => pixels[i + offset] >= 245)) {
      if (top < 0) top = y;
      last = y;
    } else if (top >= 0 && y - last > maxGap) finish();
  });
  finish();
  const coverage = panels.reduce((total, panel) => total + panel.bottom - panel.top, 0) / image.height;
  return panels.length >= 4 && panels.length <= 60 && coverage > 0.6 ? panels : [];
}

async function renderPanels(image: ImageBitmap, panels: Panel[], slots: number[]) {
  const width = Math.min(image.width, 900);
  const scale = width / image.width;
  const fragments = slots.map(slot => {
    const panel = panels[slot - 1];
    const start = panel.header ? panel.top : Math.max(panels[slot - 2]?.bottom ?? 0, panel.top - Math.round(image.width * 0.18));
    return { slot, start, length: panel.bottom - start, height: Math.round((panel.bottom - start) * scale) };
  });
  const labelHeight = Math.max(26, Math.round(width * 0.052));
  const header = panels[slots[0] - 1].header;
  const headerSize = header ? Math.round((header.bottom - header.top) * scale) : 0;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = fragments.reduce((height, panel) => height + panel.height + labelHeight, headerSize);
  const context = canvas.getContext('2d');
  if (!context) throw Error('无法读取截图像素');
  if (header) context.drawImage(image, 0, header.top, image.width, header.bottom - header.top, 0, 0, width, headerSize);
  let y = headerSize;
  for (const part of fragments) {
    context.fillStyle = '#194169';
    context.fillRect(0, y, width, labelHeight);
    context.fillStyle = '#fff';
    context.font = `bold ${Math.floor(labelHeight * 0.64)}px sans-serif`;
    context.fillText(`CARD ${part.slot}`, 12, y + Math.floor(labelHeight * 0.76));
    y += labelHeight;
    context.drawImage(image, 0, part.start, image.width, part.length, 0, y, width, part.height);
    y += part.height;
  }
  try { return await jpeg(canvas); } finally { canvas.height = 1; }
}

type RecognizedSlots = ReturnType<typeof readIndexedScreenshotResponse>;

function unreadRow(slot: number, panel: Panel, height: number, image: number, imageHash: string): ScreenshotCard {
  return {
    source: 'bill-list', unreadSlot: slot, image, imageHash,
    top: panel.top * 1000 / height, bottom: panel.bottom * 1000 / height,
    channel: '微信支付', type: 'unknown', amount: '', date: '', time: '', merchant: '',
    dayLabel: '', status: '', category: '', tradeId: '', originalTradeId: '',
  };
}

function cardsFromSlots(output: RecognizedSlots, panels: Panel[], height: number, index: number, imageHash: string, list: boolean) {
  const result = { cards: [] as ScreenshotCard[], skipped: 0, hints: [] as ScreenshotDateHint[] };
  let dayLabel = '';
  let lastSlot = 0;
  for (const item of output) {
    if (item.slot !== lastSlot + 1) dayLabel = '';
    lastSlot = item.slot;
    if (item.dateHint) {
      result.hints.push({ ...item.dateHint, image: index });
      if (item.dateHint.label) dayLabel = item.dateHint.label;
    }
    if (!item.card) {
      if (list && !item.ignored) result.cards.push(unreadRow(item.slot, panels[item.slot - 1], height, index, imageHash));
      else result.skipped++;
      continue;
    }
    const card = item.card;
    if (card.dayLabel) dayLabel = card.dayLabel;
    const panel = panels[item.slot - 1];
    result.cards.push({ ...card, dayLabel: card.dayLabel || dayLabel, image: index, imageHash, source: list ? 'bill-list' : undefined, top: panel.top * 1000 / height, bottom: panel.bottom * 1000 / height });
  }
  return result;
}

async function recognizePanels(bridge: ScreenshotBridge, image: ImageBitmap, panels: Panel[], anchor: string, index: number, imageHash: string,
  allowRetry: boolean, list = false, onlySlots?: number[], recovery = false): Promise<CaptureResult> {
  const slotGroups: number[][] = [];
  let lastHeader: Panel['header'];
  for (const slot of onlySlots ?? panels.map((_, index) => index + 1)) {
    const panel = panels[slot - 1];
    const group = slotGroups.at(-1);
    if (group && group.length < (list ? 6 : 4) && lastHeader === panel.header) group.push(slot);
    else slotGroups.push([slot]);
    lastHeader = panel.header;
  }
  async function read(expected: number[]): Promise<RecognizedSlots> {
    const input = await asDataUrl(await renderPanels(image, panels, expected));
    const dense = expected.some(slot => panels[slot - 1].bottom - panels[slot - 1].top >= image.width * 1.1);
    const format = list ? (recovery ? 'bill-transfer-backfill' : 'bill-transfers') : 'cards';
    return readRecognition(bridge, `${imageHash}:flash:${format}:${expected.join(',')}`, list ? billListInstruction(expected) : indexedScreenshotInstruction(anchor, expected), input, dense, allowRetry, text => readIndexedScreenshotResponse(text, expected));
  }
  const output: Awaited<ReturnType<typeof read>> = [];
  const problems: CaptureProblem[] = [];
  for (let offset = 0; offset < slotGroups.length; offset += 2) {
    const results = await Promise.allSettled(slotGroups.slice(offset, offset + 2).map(read));
    for (const result of results) {
      if (result.status === 'fulfilled') output.push(...result.value);
      else problems.push(problem(result.reason));
    }
  }
  return { ...cardsFromSlots(output, panels, image.height, index, imageHash, list), problems };
}

const duplicateImage = () => ({ cards: [], skipped: 1, duplicateImages: 1 });

function withImageIndex(cached: CaptureResult, index: number): CaptureResult {
  return { ...cached, cards: cached.cards.map(card => ({ ...card, image: index })), hints: cached.hints?.map(hint => ({ ...hint, image: index })) };
}

async function recoverBillRows(bridge: ScreenshotBridge, image: ImageBitmap, panels: Panel[], index: number, imageHash: string,
  previous: CaptureResult, alreadyKnown: boolean, allowRetry: boolean): Promise<CaptureResult> {
  const saved = withImageIndex(previous, index);
  const missing = panels.flatMap((panel, i) => {
    const top = panel.top * 1000 / image.height;
    const bottom = panel.bottom * 1000 / image.height;
    const exists = saved.cards.some(card => Math.min(card.bottom, bottom) - Math.max(card.top, top) > (bottom - top) * 0.65);
    return exists ? [] : [i + 1];
  });
  if (!missing.length) {
    await keepRecognitionImage(imageHash, { ...saved, billTransfersScanned: true, reviewedNullRows: true });
    return alreadyKnown ? duplicateImage() : saved;
  }
  if (saved.billTransfersScanned) {
    // 0.2.5 cached a count for nulls but no row previews. Reconstruct them
    // locally only if the original layout can be accounted for exactly.
    if (missing.length !== saved.skipped) throw Error('原图的账单行与缓存不一致，请核对原账单或导入表格。未重新调用识别服务。');
    const drafts = missing.map(slot => unreadRow(slot, panels[slot - 1], image.height, index, imageHash));
    const backfillRows = [...(saved.backfillRows ?? []), ...drafts.map(screenshotRowKey)];
    const updated = { ...saved, cards: [...saved.cards, ...drafts].sort((a,b) => a.top - b.top), skipped: 0, reviewedNullRows: true, backfillRows };
    await keepRecognitionImage(imageHash, updated);
    return alreadyKnown ? { cards: updated.cards.filter(card => backfillRows.includes(screenshotRowKey(card))), skipped: 0, backfilledImages: [imageHash] } : updated;
  }
  if (!allowRetry) {
    return {
      cards: alreadyKnown ? [] : saved.cards, skipped: 0, hints: saved.hints,
      problems: [{
        message: `旧版账单有 ${missing.length} 行没有读取。可以单独补识别这些行，已识别的流水会复用。`,
        uncertain: true, transferBackfill: true,
      }],
    };
  }
  const recovered = await recognizePanels(bridge, image, panels, '', index, imageHash, true, true, missing, true);
  const merged = {
    cards: [...saved.cards, ...recovered.cards].sort((a, b) => a.top - b.top),
    hints: [...(saved.hints ?? []), ...(recovered.hints ?? [])],
    skipped: recovered.skipped,
    billTransfersScanned: true,
    reviewedNullRows: true,
    backfillRows: recovered.cards.map(screenshotRowKey),
  };
  if (!recovered.problems?.length) await keepRecognitionImage(imageHash, merged);
  return {
    ...(alreadyKnown ? recovered : merged),
    problems: recovered.problems?.map(problem => ({ ...problem, transferBackfill: true })),
    backfilledImages: [imageHash],
  };
}

async function recognizeImage(bridge: ScreenshotBridge, file: File, index: number, seen: Set<string>, known: Set<string>, allowRetry: boolean): Promise<CaptureResult> {
  const imageHash = await digest(await file.arrayBuffer());
  if (seen.has(imageHash)) return duplicateImage();
  seen.add(imageHash);
  const alreadyKnown = known.has(imageHash);
  const cached = await readRecognitionImage<CaptureResult>(imageHash);
  if (cached?.billTransfersScanned && (cached.reviewedNullRows || !cached.skipped)) {
    if (alreadyKnown && cached.backfillRows?.length) {
      const backfillRows = new Set(cached.backfillRows);
      return { cards: withImageIndex(cached, index).cards.filter(card => backfillRows.has(screenshotRowKey(card))), skipped: 0, backfilledImages: [imageHash] };
    }
    return alreadyKnown ? duplicateImage() : withImageIndex(cached, index);
  }
  if (cached?.cards.length && !cached.cards.some(card => card.source === 'bill-list')) {
    return alreadyKnown ? duplicateImage() : withImageIndex(cached, index);
  }
  const image = await createImageBitmap(file).catch(() => { throw Error('有一张图片无法打开，请换一张清晰的截图'); });
  try {
    if (image.width < 100 || image.height > 48000 || image.width * image.height > 38_000_000) throw Error('图片尺寸过大或过小，请分段截图后重试');
    const anchor = dateFromScreenshotName(file.name);
    const notices = notificationPanels(image);
    const bill = notices.length === 0 ? billListPanels(image) : [];
    const panels = notices.length ? notices : bill;
    if (bill.length) {
      const prefix = `${imageHash}:flash:bill:`;
      const legacyRequests = cached ? [] : await recognitionRequests(prefix);
      if (cached || legacyRequests.length) {
        const oldSlots = legacyRequests.flatMap(request => {
          if (request.state !== 'done') return [];
          const slots = request.key.slice(prefix.length).split(',').map(Number);
          if (slots.some(slot => !Number.isInteger(slot) || slot < 1 || slot > bill.length)) return [];
          // Old prompts deliberately returned null for real transfers. Preserve
          // the hole for the opt-in backfill instead of filling it with a draft.
          try { return readIndexedScreenshotResponse(request.text, slots).filter(slot => slot.card); } catch { return []; }
        });
        const previous = cached ?? cardsFromSlots(oldSlots, bill, image.height, index, imageHash, true);
        return await recoverBillRows(bridge, image, bill, index, imageHash, previous, alreadyKnown, allowRetry);
      }
    }
    if (alreadyKnown || cached) return alreadyKnown ? duplicateImage() : withImageIndex(cached!, index);
    if (panels.length) {
      if (bill.length && !allowRetry && await hasUnfinishedRecognition(`${imageHash}:flash:strip:`)) {
        return { cards: [], skipped: 0, problems: [{ message: '这张账单在旧版有识别请求未返回，确认后可继续处理。', uncertain: true }] };
      }
      const result = await recognizePanels(bridge, image, panels, anchor, index, imageHash, allowRetry, bill.length > 0);
      if (!result.problems?.length) await keepRecognitionImage(imageHash, { ...result, billTransfersScanned: !!bill.length, reviewedNullRows: !!bill.length });
      return result;
    }
    const step = Math.min(4400, Math.round(3.1 * image.width));
    const overlap = Math.min(750, Math.round(0.65 * image.width));
    const starts = Array.from({ length: Math.ceil(image.height / step) }, (_, i) => i * step);
    const result = { cards: [] as ScreenshotCard[], skipped: 0, hints: [] as ScreenshotDateHint[], problems: [] as CaptureProblem[] };
    const ignored: { kind: string; top: number; bottom: number }[] = [];
    for (let offset = 0; offset < starts.length; offset += 2) {
      const parts = await Promise.allSettled(starts.slice(offset, offset + 2).map(async (start, position) => {
        const end = Math.min(image.height, start + step);
        const from = Math.max(0, start - overlap);
        const length = Math.min(image.height, end + overlap) - from;
        const indexInImage = offset + position;
        const guide = starts.length === 1 ? '' : `这是同一张长截图的第 ${indexInImage + 1}/${starts.length} 段。只返回中心点落在本段区间 [${Math.floor((start - from) * 1000 / length)}, ${Math.ceil((end - from) * 1000 / length)}) 的卡片，边缘内容用于读上下文。`;
        const parsed = await readRecognition(bridge, `${imageHash}:flash:strip:${start}-${end}`, screenshotInstruction(anchor, guide), await asDataUrl(await crop(image, from, length, 1040)), starts.length > 1, allowRetry, readScreenshotResponse);
        const absolute = (y: number) => from + y * length / 1000;
        const isOwned = (item: { top: number; bottom: number }) => {
          const midpoint = absolute((item.top + item.bottom) / 2);
          return midpoint >= start && midpoint < end;
        };
        const bounds = (item: { top: number; bottom: number }) => ({ top: absolute(item.top) * 1000 / image.height, bottom: absolute(item.bottom) * 1000 / image.height });
        const cards = parsed.cards.filter(isOwned).map(card => ({ ...card, image: index, imageHash, ...bounds(card) }));
        return {
          cards,
          skipped: parsed.ignored ? 0 : parsed.skipped,
          ignored: (parsed.ignored ?? []).filter(isOwned).map(item => ({ kind: item.kind, ...bounds(item) })),
          hints: parsed.dateHints.map(hint => ({ ...hint, image: index })),
        };
      }));
      for (const settled of parts) {
        if (settled.status === 'rejected') { result.problems.push(problem(settled.reason)); continue; }
        const part = settled.value;
        result.cards.push(...part.cards);
        result.skipped += part.skipped;
        result.hints.push(...part.hints);
        ignored.push(...part.ignored);
      }
    }
    result.cards.sort((left, right) => left.top - right.top);
    const overlaps = (a: { top: number; bottom: number }, b: { top: number; bottom: number }) =>
      Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > Math.min(a.bottom - a.top, b.bottom - b.top) * 0.45;
    // Segment overlap can shift the same card's center in two model responses.
    result.cards = result.cards.filter((card, i, all) => !all.slice(0, i).some(previous =>
      previous.type === card.type && previous.merchant === card.merchant && previous.amount === card.amount && overlaps(previous, card)));
    result.skipped += ignored.filter((item, i) => !ignored.slice(0, i).some(previous => previous.kind === item.kind && overlaps(previous, item))).length;
    if (!result.problems.length) await keepRecognitionImage(imageHash, result);
    return result;
  } finally { image.close(); }
}

export async function recognizeScreenshots(bridge: ScreenshotBridge, files: File[], known = new Set<string>(), allowRetry = false) {
  const seen = new Set<string>();
  const result = { cards: [] as ScreenshotCard[], skipped: 0, hints: [] as ScreenshotDateHint[], duplicateImages: 0, problems: [] as CaptureProblem[], backfilledImages: [] as string[], transferRevision: true };
  for (const [index, file] of files.entries()) {
    const recognized = await recognizeImage(bridge, file, index, seen, known, allowRetry).catch(error => ({ cards: [], skipped: 0, problems: [problem(error)] }) as CaptureResult);
    result.cards.push(...recognized.cards);
    result.skipped += recognized.skipped;
    result.hints.push(...(recognized.hints ?? []));
    result.duplicateImages += recognized.duplicateImages ?? 0;
    result.problems.push(...(recognized.problems ?? []));
    result.backfilledImages.push(...(recognized.backfilledImages ?? []));
  }
  return result;
}
