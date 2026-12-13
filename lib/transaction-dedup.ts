import type { Transaction } from './ledger';

export type DuplicateEvidence = Pick<Transaction, 'id' | 'title' | 'channel' | 'date' | 'amount' | 'kind' | 'screenshotTime' | 'transactionTime' | 'timeSource'>;

export function clockLabel(entry: Partial<Transaction>) {
  const time = entry.transactionTime || entry.screenshotTime;
  if (!time) return '';
  return entry.timeSource === 'notification' ? '通知 ' + time : time;
}

function reliable(entry: Partial<Transaction>) {
  return !!entry.transactionTime && (entry.verifiedBillTime || entry.timeSource === 'transaction' || !entry.screenshotImageHash);
}

// Keep seconds if both sources have them. Never invent :00 for a minute-only bill.
function clocksMatch(left: string, right: string) {
  return left.length === right.length ? left === right : left.slice(0,5) === right.slice(0,5);
}

function clockMinute(time: string) {
  return Number(time.slice(0,2)) * 60 + Number(time.slice(3,5));
}

export function matchReason(a: Partial<Transaction>, b: DuplicateEvidence) {
  const time = a.transactionTime || a.screenshotTime;
  const other = b.transactionTime || b.screenshotTime;
  if (a.date !== b.date) return '日期不同，时间接近且金额相同，请核对日期';
  if (!time || !other) return '同日同额，有一笔缺少时间，无法自动判重';
  if (!clocksMatch(time, other)) return '时间有偏差，通知可能延迟，请核对';
  return '日期、时间和金额相符，仍需核对是否为同一笔';
}

export const normalizedMerchant = (value: string) => value.normalize('NFKC')
  .replace(/[\p{P}\p{Z}\s]/gu, '')
  .replace(/^(?:(?:个人|商家)?转账(?:来自|给|向|至)|转给)/, '')
  .replace(/(?:平台商[户家])?退款(?:到账通知|成功)?$/, '')
  .replace(/平台商[户家]$/, '')
  .toLowerCase();

function kindOf(entry: Partial<Transaction>) {
  return entry.kind === 'income' && (/退款按收入记录/.test(entry.note ?? '') || /退款(?:到账|成功|入账)?$/.test(entry.title ?? '')) ? 'refund' : entry.kind;
}

function entryIdentity(entry: Partial<Transaction>) {
  if (!entry.externalId || !entry.channel) return '';
  const id = entry.externalId.replace(/^refund:/, '');
  return `${entry.channel}:${kindOf(entry) === 'refund' || entry.externalId.startsWith('refund:') ? 'refund:' : ''}${id}`;
}

export function confirmedDuplicate(items: Transaction[], entry: Partial<Transaction>) {
  const identity = entryIdentity(entry);
  return items.find(item => {
    if ((entry.id && item.id === entry.id) || (entry.screenshotCardKey && item.screenshotCardKey === entry.screenshotCardKey)) return true;
    if (identity && entryIdentity(item) === identity) return true;
    return !!entry.fingerprint && item.fingerprint === entry.fingerprint && kindOf(item) === kindOf(entry);
  });
}

function sameMerchant(left: string, right: string) {
  if (left && left === right) return true;
  return left.length >= 3 && right.length >= 3 && (left.includes(right) || right.includes(left));
}

// WeChat file exports may add a parenthesized name or omit the QR-payment
// prefix visible in a screenshot. Use aliases for review only.
function statementAlias(label: string) {
  return normalizedMerchant(label.normalize('NFKC')
    .replace(/^(?:扫二维码付款|扫码付款|二维码付款)\s*[-—:]*\s*给?/, '')
    .replace(/\s*\([^()]*\)\s*$/, ''));
}

export function matchingBillRow(items: Transaction[], entry: Partial<Transaction>) {
  const time = entry.transactionTime || entry.screenshotTime;
  if (!time || !entry.merchant || !entry.screenshotImageHash) return undefined;
  const identity = entryIdentity(entry);
  const matches = items.filter(item => {
    const clock = item.transactionTime || item.screenshotTime;
    if (!clock || !clocksMatch(clock, time)) return false;
    if (!entry.verifiedBillTime && !item.verifiedBillTime && !(reliable(item) && reliable(entry))) return false;
    if (item.date !== entry.date || item.channel !== entry.channel || item.amount !== entry.amount || kindOf(item) !== kindOf(entry) || distinctImageRows(item, entry)) return false;
    if (identity && entryIdentity(item) && identity !== entryIdentity(item)) return false;
    // Partial names are only review evidence, never a reason to discard money.
    const name = normalizedMerchant(entry.merchant!);
    const other = item.merchant || item.screenshotMerchant || item.note || item.title;
    if (/(?:…|\.{2,})$/.test(entry.merchant!) || /(?:…|\.{2,})$/.test(other)) return false;
    return !!name && name === normalizedMerchant(other);
  });
  return matches.length === 1 ? matches[0] : undefined;
}

export function possibleDuplicate(items: Transaction[], entry: Partial<Transaction>) {
  if (!entry.date || !entry.amount || !entry.kind) return undefined;
  const merchant = normalizedMerchant(entry.merchant || entry.screenshotMerchant || entry.note || entry.title || '');
  const time = entry.transactionTime || entry.screenshotTime;
  const date = entry.date;
  const identity = entryIdentity(entry);
  return items.find(item => {
    if (item.amount !== entry.amount || kindOf(item) !== kindOf(entry)) return false;
    if (distinctImageRows(item, entry)) return false;
    if (identity && entryIdentity(item) && identity !== entryIdentity(item)) return false;
    const compatibleChannel = item.channel === entry.channel || [item.channel, entry.channel].some(channel => channel === '手动记账' || channel === '截图记账' || channel === '账单导入');
    if (!compatibleChannel) return false;
    const existingTime = item.transactionTime || item.screenshotTime;
    const sameTime = !!time && !!existingTime && clocksMatch(time, existingTime);
    const precise = reliable(item) && reliable(entry);
    if (precise && item.date !== date) return false;
    const existingMerchant = normalizedMerchant(item.merchant || item.screenshotMerchant || item.note || item.title);
    const crossImport = !!item.screenshotImageHash !== !!entry.screenshotImageHash;
    const aliasMatch = crossImport && sameTime && item.date === date && item.channel === entry.channel
      && sameMerchant(statementAlias(entry.merchant || entry.screenshotMerchant || entry.title || ''),
        statementAlias(item.merchant || item.screenshotMerchant || item.title));
    const merchantMatches = aliasMatch || sameMerchant(merchant, existingMerchant) || sameMerchant(merchant, normalizedMerchant(item.title));
    if (time && existingTime && !sameTime) {
      if (precise || !merchantMatches) return false;
      const delay = Math.abs((Date.parse(date) - Date.parse(item.date)) / 60000 + clockMinute(time) - clockMinute(existingTime));
      const notification = entry.timeSource === 'notification' || item.timeSource === 'notification';
      // Only review nearby notification times. An old unlabelled screenshot may
      // have borrowed a neighbouring clock, so retain its conservative fallback.
      const legacy = (entry.screenshotImageHash && !entry.timeSource && !entry.verifiedBillTime)
        || (item.screenshotImageHash && !item.timeSource && !item.verifiedBillTime);
      return (notification && delay <= 1) || (!!legacy && item.date === date && !!entry.verifiedBillTime !== !!item.verifiedBillTime);
    }
    if (!merchantMatches && !(sameTime && !precise && (time?.length === 8 || existingTime?.length === 8) && item.channel === entry.channel)) return false;
    return item.date === date || (sameTime && Math.abs(Date.parse(item.date) - Date.parse(date)) <= 3 * 86400000);
  });
}

function distinctImageRows(item: Transaction, entry: Partial<Transaction>) {
  if (!item.screenshotImageHash || item.screenshotImageHash !== entry.screenshotImageHash) return false;
  const a = item.screenshotCardKey?.split(':').slice(1).map(Number);
  const b = entry.screenshotCardKey?.split(':').slice(1).map(Number);
  if (!a || !b || a.length !== 2 || b.length !== 2 || ![...a, ...b].every(Number.isFinite)) return false;
  return Math.min(a[1], b[1]) - Math.max(a[0], b[0]) <= 0;
}

export function postedDuplicatePairs(items: Transaction[]) {
  const groups: [Transaction, Transaction][] = [];
  const buckets = new Map<string, Transaction[]>();
  for (const item of [...items].reverse()) {
    const key = `${kindOf(item)}:${item.amount}`;
    const previous = buckets.get(key) ?? [];
    const existing = confirmedDuplicate(previous, item) || possibleDuplicate(previous, item);
    if (existing) groups.push([item, existing]);
    if (groups.length >= 30) break;
    previous.push(item);
    buckets.set(key, previous);
  }
  return groups;
}

export function duplicateEvidence(entry: Transaction): DuplicateEvidence {
  const { id, title, channel, date, amount, kind, screenshotTime, transactionTime, timeSource } = entry;
  return { id, title, channel, date, amount, kind, screenshotTime, transactionTime, timeSource };
}
