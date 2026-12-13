import { type Transaction, type BucketId } from './ledger';
import { confirmedDuplicate, possibleDuplicate } from './transaction-dedup';
import { incompletePayment, isOwnAccountMovement, readPaymentAmount, transferDirection } from './payment-transfer';
export type ImportRow=Transaction & {selected:boolean;duplicate:boolean;suspected:boolean;note:string};
export function parseCSV(text:string):string[][]{const rows:string[][]=[];let row:string[]=[],cell='',quoted=false;for(let i=0;i<text.length;i++){const c=text[i];if(c==='"'){if(quoted&&text[i+1]==='"'){cell+='"';i++}else quoted=!quoted}else if(c===','&&!quoted){row.push(cell);cell=''}else if((c==='\r'||c==='\n')&&!quoted){if(c==='\r'&&text[i+1]==='\n')i++;row.push(cell);if(row.some(Boolean))rows.push(row);row=[];cell=''}else cell+=c}if(quoted)throw Error('CSV 引号不完整，请重新导出账单');if(cell||row.length){row.push(cell);rows.push(row)}return rows}
export function guessBucket(title:string):BucketId{if(/基金|理财|定投|储蓄|存款|应急/.test(title))return 'future';if(/书|课程|考试|教育|学费|培训|教材|旅行|机票|酒店|车票|数码|手机|电脑|咖啡|奶茶|电影|游戏|娱乐|聚餐|酒吧/.test(title))return 'experience';return 'living'}
function dateValue(v:unknown){if(v instanceof Date)return new Intl.DateTimeFormat('en-CA',{timeZone:'UTC',year:'numeric',month:'2-digit',day:'2-digit'}).format(v);const m=String(v).match(/(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})/);return m?`${m[1]}-${m[2].padStart(2,'0')}-${m[3].padStart(2,'0')}`:''}
export function rowsToBills(raw:unknown[][], existing:Transaction[], filename:string) {
  const clean = (v:unknown) => String(v ?? '').trim();
  const headerIndex = raw.findIndex(r => r.some(x => /^(交易时间|交易创建时间|付款时间|日期)$/.test(clean(x))) && r.some(x => /金额/.test(clean(x))));
  if (headerIndex < 0) throw Error('找不到日期和金额列，请选择微信或支付宝导出的交易明细。');
  const headers = raw[headerIndex].map(clean);
  function col(...patterns:RegExp[]) {
    for (const pattern of patterns) {
      const index = headers.findIndex(x => pattern.test(x));
      if (index >= 0) return index;
    }
    return -1;
  }
  const indices = {
    date:col(/^交易时间$/, /交易创建时间/, /付款时间/, /^日期$/), amount:col(/^金额/, /金额/),
    title:col(/^商品$/, /商品说明|商品名称/, /^说明$/, /交易对方/), counterparty:col(/交易对方/),
    direction:col(/^收.?支/, /^类型$/), status:col(/交易状态/, /^当前状态$/), type:col(/^交易类型$/, /交易分类/),
    id:col(/^交易单号$/, /^交易订单号$/, /^支付宝交易号$/), channel:col(/^支付方式$/, /^收.?付款方式$/, /^渠道$/),
  };
  const source = headers.includes('交易订单号') || headers.includes('支付宝交易号') ? '支付宝'
    : headers.includes('交易单号') ? '微信支付' : /支付宝/.test(filename) ? '支付宝' : /微信/.test(filename) ? '微信支付' : '账单导入';
  const exclusions = { neutral: 0, zero: 0, invalid: 0, unfinished: 0 };
  const occurrences = new Map<string,number>();
  const rows:ImportRow[] = [];
  for (const r of raw.slice(headerIndex + 1)) {
    const get = (k:keyof typeof indices) => indices[k] >= 0 ? clean(r[indices[k]]) : '';
    const rawDate = r[indices.date];
    const date = dateValue(rawDate);
    if (!date && !get('amount')) continue;
    const calendar = new Date(date + 'T00:00:00Z');
    if (!Number.isFinite(+calendar) || calendar.toISOString().slice(0,10) !== date) { exclusions.invalid++; continue; }
    const direction = get('direction'), type = get('type'), status = get('status');
    const rawTitle = get('title');
    const merchant = get('counterparty').slice(0,100) || undefined;
    const title = (rawTitle && rawTitle !== '/' ? rawTitle : merchant || type || '待确认交易').slice(0,100);
    const description = type + ' ' + title;
    if (incompletePayment(status)) { exclusions.unfinished++; continue; }
    // The export's explicit direction takes precedence over words in a product name.
    // Mobile top-ups and sent red envelopes are actual expenses.
    if (/不计收支|中性交易|不计入收支/.test(direction) || isOwnAccountMovement(description,merchant)
        || /^(?:零钱充值|零钱提现|余额充值|余额提现|信用卡还款|花呗还款|还款|提现|充值)$/.test(type)) {
      exclusions.neutral++; continue;
    }
    const {amount,direction:signedKind} = readPaymentAmount(get('amount'));
    if (!amount) {
      if (/^[¥￥]?\s*[+-]?0+(?:\.0{1,2})?$/.test(get('amount').normalize('NFKC'))) exclusions.zero++;
      else exclusions.invalid++;
      continue;
    }
    const out = /支出|付款/.test(direction);
    const incoming = /收入|收款/.test(direction);
    const refund = !out && (/退款/.test(type) || (incoming && /退款/.test(status + title)));
    const transfer = /转账|转[入出去给]/.test(description);
    const kind = refund ? 'refund' : out ? 'expense' : incoming ? 'income' : transfer
      ? transferDirection(direction) ?? transferDirection(description + ' ' + status) ?? signedKind : undefined;
    if (!kind) { exclusions.neutral++; continue; }
    const channel = source === '账单导入' ? get('channel') || source : source;
    const order = get('id').replace(/\s/g,'');
    const externalId = /^(?:\/|-+|无|null)$/i.test(order) ? '' : order;
    const dateText = rawDate instanceof Date ? rawDate.toISOString().slice(11,19) : get('date').normalize('NFKC');
    const time = dateText.match(/(?:^|[\sT日])([01]?\d|2[0-3]):([0-5]\d)(:[0-5]\d)?(?![:\d])/);
    const transactionTime = time && !(rawDate instanceof Date && time[0] === '00:00:00') ? time[1].padStart(2,'0') + ':' + time[2] + (time[3] ?? '') : undefined;
    const base = externalId ? channel + ':' + (refund ? 'refund:' : '') + externalId
      : [channel, date, transactionTime || '', merchant || '', title, amount, kind].join(':');
    const occurrence = (occurrences.get(base) ?? 0) + 1;
    occurrences.set(base, occurrence);
    const fingerprint = occurrence === 1 || externalId ? base : base + '#' + occurrence;
    const entry:Transaction = {
      id:crypto.randomUUID(), date, title, amount, kind, bucket:guessBucket(title), channel,
      externalId:externalId || undefined, fingerprint, transactionTime, merchant,
    };
    const duplicate = (!!externalId && occurrence > 1) || !!confirmedDuplicate(existing,entry);
    const suspected = !duplicate && !!possibleDuplicate(existing,entry);
    rows.push({...entry, selected:!duplicate && !suspected, duplicate, suspected, note:refund ? '抵扣支出' : ''});
    if (rows.length > 1000) throw Error('请每次导入不超过 1000 条记录，可按月份分批导出。');
  }
  const skipped = Object.values(exclusions).reduce((a,b) => a+b,0);
  if (!rows.length) throw Error('没有可入账的收支。请检查所选账单是否只有零金额、未完成或不计收支的记录。');
  return {rows, skipped, exclusions, source};
}

const sizeLimit = 8 * 1024 * 1024;
export class BillPasswordError extends Error {}

async function unpackBill(file:File, password?:string) {
  const { ZipReader, Uint8ArrayReader, Uint8ArrayWriter } = await import('@zip.js/zip.js/lib/zip-native.js');
  const reader = new ZipReader(new Uint8ArrayReader(new Uint8Array(await file.arrayBuffer())), {useWebWorkers:false});
  try {
    let count = 0;
    const files = [];
    for await (const item of reader.getEntriesGenerator()) {
      if (++count > 32) throw Error('压缩包文件过多，请单独选择账单。');
      if (!item.directory && !/(^|\/)(__MACOSX|[.])/.test(item.filename) && /\.(xlsx|csv)$/i.test(item.filename)) files.push(item);
    }
    if (files.length !== 1) throw Error(files.length ? '压缩包内有多个账单，请解压后逐个导入。' : '压缩包内没有找到 CSV 或 XLSX 账单。');
    const entry = files[0];
    if (!entry.uncompressedSize || entry.uncompressedSize > sizeLimit) throw Error('解压后的账单为空或超过 8 MB，请分月导出。');
    if (entry.encrypted && !password) throw new BillPasswordError();
    try {
      const bytes = await entry.getData(new Uint8ArrayWriter(), { password, checkSignature:true, useWebWorkers:false });
      if (bytes.length !== entry.uncompressedSize) throw Error();
      return new File([bytes], entry.filename.split('/').pop()!);
    } catch {
      if (entry.encrypted) throw new BillPasswordError('解压码有误或文件损坏，请检查后再试。');
      throw Error('无法读取压缩包，请重新下载或解压后选择账单。');
    }
  } finally { await reader.close(); }
}

export async function readBills(input:File, existing:Transaction[], password?:string) {
  if (!input.size || input.size > sizeLimit) throw Error('请选择非空且不超过 8 MB 的账单。');
  let file = input;
  if (/\.zip$/i.test(input.name)) {
    try { file = await unpackBill(input,password); }
    catch (error) {
      if (error instanceof BillPasswordError || (error instanceof Error && /[\u4e00-\u9fa5]/.test(error.message))) throw error;
      throw Error('无法打开 ZIP，请重新下载或选择解压后的原始账单。');
    }
  }
  let rows:unknown[][];
  if (/\.xlsx$/i.test(file.name)) {
    const {readSheet} = await import('read-excel-file/browser');
    try { rows = await readSheet(file); }
    catch { throw Error('无法读取 Excel，请选择原始 XLSX 文件。如有外层 ZIP 可直接选择压缩包。'); }
  } else if (/\.csv$/i.test(file.name)) {
    const buffer = await file.arrayBuffer();
    let text:string;
    try { text = new TextDecoder('utf-8',{fatal:true}).decode(buffer); }
    catch { text = new TextDecoder('gb18030').decode(buffer); }
    rows = parseCSV(text);
  } else throw Error('请选择 ZIP、CSV 或 XLSX 账单。');
  return rowsToBills(rows,existing,file.name);
}
