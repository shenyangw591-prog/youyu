import assert from 'node:assert/strict';
import { test } from 'node:test';
import { prepareScreenshotEntries, paymentClock, readIndexedScreenshotResponse, type ScreenshotCard } from '../lib/screenshot-bills';
import { clockLabel, matchReason } from '../lib/transaction-dedup';
import { metrics, newLedger, type Transaction } from '../lib/ledger';
import { rowsToBills } from '../lib/import-bills';

const bill = (index: number, changes: Partial<ScreenshotCard> = {}): ScreenshotCard => ({
  channel: '微信支付', image: 0, imageHash: 'a'.repeat(64), source: 'bill-list',
  type: 'income', amount: '+50.00', merchant: '转账-来自小王', status: '账单流水',
  date: '12月2日', time: '23:49', statementMonth: '2026-12', dayLabel: '',
  originalTradeId: '', tradeId: '', category: '', top: index * 30, bottom: index * 30 + 29, ...changes,
});
const run = (cards: ScreenshotCard[], existing: Transaction[] = []) =>
  prepareScreenshotEntries(cards, ['2026-12-04'], existing, 'run', '2026-12-12');

test('转账收支、同分钟同金额两人、不同日期同金额均保留，整图重放不新增', () => {
  const cards = [bill(1), bill(2, { merchant: '转账-来自小张' }), bill(3, { date: '12月3日' }),
    bill(4, { amount: '－２０.５０', merchant: '转账-给小王', type: 'expense' }),
    bill(5, { amount: '＋￥1,500.00', merchant: '转账-来自家人' })];
  const result = run(cards);
  assert.equal(result.accepted.length, 5);
  const totals = metrics({ ...newLedger('test', 0, 1), transactions: result.accepted }, '2026-12');
  assert.deepEqual([totals.income, totals.totalSpent], [165000, 2050]);
  assert.equal(run(cards, result.accepted).duplicates, 5);
});

test('同分钟相似姓名或截断姓名不能被静默当作同一笔', () => {
  const prior = run([bill(1, { merchant: '转账-来自王小明' })]).accepted;
  const next = run([bill(1, { imageHash: 'b'.repeat(64), merchant: '转账-来自王小明同学' })], prior);
  assert.equal(next.duplicates, 0);
  assert.equal(next.pending.length, 1);
});

test('未完成、已退还、本人互转及预计扣款不入账', () => {
  const states = ['对方未收款', '等待对方确认收款', '已退还', '转账已退回', '转账处理中', '交易失败', '退款处理中', '已取消', '待领取', '预计扣款'];
  const result = run([...states.map((status, i) => bill(i, { status })),
    bill(12, { merchant: '转账 - 给 自己' }), bill(13, { merchant: '转账-来自本人' })]);
  assert.equal(result.skipped, states.length + 2);
});

test('符号与收付款人冲突、金额分隔符异常、日期不成立，不得自动写入', () => {
  const result = run([bill(1, { amount: '-50.00' }), bill(2, { amount: '+1,5.00' }),
    bill(3, { date: '12月32日' }), bill(4, { amount: '+5 0.00' }), bill(5, { amount: '+50.000' }),
    bill(6, { amount: '+12.00', merchant: '转账-给同学' }), bill(7, { date: '11月2日' })]);
  assert.equal(result.pending.length, 7);
  assert.equal(result.accepted.length, 0);
});

test('通知卡带正负号且状态清楚，仍可直接入账', () => {
  const result = run([bill(1, { source: undefined, status: '已收取转账' }),
    bill(2, { source: undefined, merchant: '转账-给小王', status: '对方已收款', amount: '-35.20' })]);
  assert.deepEqual(result.accepted.map(t => [t.kind, t.amount]), [['income',5000],['expense',3520]]);
});

const purchase = bill(2, { merchant: '店铺', type: 'expense', amount: '-53.40', time: '13:24', status: '已全额退款', tradeId: '123456789123' });
const refund = bill(1, { merchant: '店铺-退款', type: 'refund', amount: '+53.40', time: '15:53' });
test('先出现退款后出现原消费，正反排序、退款与消费同号，净额均为零', () => {
  for (const cards of [[refund, purchase], [purchase, refund], [{ ...refund, tradeId: purchase.tradeId }, purchase]]) {
    const result = run(cards);
    assert.equal(result.accepted.length, 2);
    assert.equal(result.pending.length, 0);
    assert.equal(metrics({ ...newLedger('test',0,1), transactions: result.accepted }, '2026-12').totalSpent, 0);
  }
});

test('退款不能超过原交易，同一笔消费也不能被多次全额抵扣', () => {
  const linked = { ...refund, originalTradeId: purchase.tradeId };
  const result = run([purchase, { ...linked, amount: '+60.00' }, { ...linked, top: 100, bottom: 120 }, { ...linked, top: 130, bottom: 150 }]);
  assert.deepEqual(result.accepted.map(row => row.amount), [5340, 5340]);
  assert.equal(result.pending.length, 2);
  assert.equal(run([{ ...linked, imageHash: 'c'.repeat(64), time: '19:00' }], result.accepted).accepted.length, 0);
});

test('未完成的转账、错误日期和格式错误的金额不能混入表格导入', () => {
  const header = ['交易时间','交易类型','交易对方','商品','收/支','金额','交易状态'];
  const row = ['2026-12-02 12:00','转账','同学','转账-来自同学','收入','50.00','转账成功'];
  const result = rowsToBills([header, row, [...row.slice(0,6),'对方未收款'], ['2026-02-30',...row.slice(1)],
    [...row.slice(0,5),'5,0.00','转账成功']], [], '微信.csv');
  assert.equal(result.rows.length, 1);
  assert.equal(result.skipped, 3);
});

const notice = (properties: Partial<ScreenshotCard>) => bill(1, {
  source: undefined, imageHash: 'b'.repeat(64), status: '已收取转账', timeSource: 'transaction', ...properties,
});
test('DeepSeek 时钟来源保留，全角、上午下午和非法时间', () => {
  assert.deepEqual(['９：４６','上午12:05','下午1:20:35','中午12:20','24:01','15:61','上午13:00'].map(paymentClock),
    ['09:46','00:05','13:20:35','12:20',undefined,undefined,undefined]);
  const [slot] = readIndexedScreenshotResponse(JSON.stringify({ slots: [{ slot: 1,
    card: notice({ time: '13:20:58', notificationTime: '13:21' }) }] }), [1]);
  const [payment] = run([notice(slot.card!)]).accepted;
  assert.equal(payment.transactionTime, '13:20:58');
  assert.equal(payment.screenshotTime, '13:21');
  assert.equal(clockLabel(payment), '13:20:58');
});

test('逆序导入，精确秒与分钟相符的微信账单行只记一次', () => {
  const a = bill(1);
  const b = notice({ time: '23:49:59', notificationTime: '23:50' });
  for (const [first, next] of [[a,b],[b,a]]) {
    const result = run([next], run([first]).accepted);
    assert.deepEqual([result.duplicates, result.pending.length, result.accepted.length], [1,0,0]);
    assert.equal(result.timeMatches[0].clock,next.time);
  }
});

test('同额同人精确到秒不同、同时间不同日期、不同收款人和不同订单号都保留', () => {
  const previous = run([bill(1, { time: '23:49:30', tradeId: '111111111111' })]).accepted;
  for (const patch of [{time:'23:49:31'}, {time:'23:50'}, {date:'12月3日'}, {merchant:'转账-来自小赵'}, {tradeId:'222222222222'}]) {
    const result = run([notice({ time: '23:49:30', ...patch })], previous);
    assert.equal(result.accepted.length, 1, JSON.stringify(patch));
  }
});

test('延迟通知只提示核对，缺失时间和下单时间不作为自动判重依据', () => {
  const previous = run([bill(1)]).accepted;
  const delayed = run([notice({ timeSource: 'notification', time: '', notificationTime: '23:50' })], previous);
  assert.equal(delayed.pending.length, 1);
  const [draft] = delayed.pending;
  assert.equal(clockLabel(draft.entry), '通知 23:50');
  assert.match(matchReason(draft.entry, draft.match!), /延迟/);
  for (const timeSource of ['order_created','scheduled','none'] as const) {
    const result = run([notice({ timeSource, time: '23:49' })], previous);
    assert.equal(result.pending.length, 1);
    assert.equal(clockLabel(result.pending[0].entry), '');
  }
});

test('真实相隔两分钟的两笔五毛、同一分钟多笔只匹配一次', () => {
  const original = run([bill(1, { merchant: '商家转账-来自拼多多', amount: '+0.50', time: '13:20' })]).accepted;
  const next = run([notice({ merchant: '拼多多', status: '收款到账', amount: '0.50', timeSource: 'notification', time: '13:22' })], original);
  assert.equal(next.accepted.length, 1);
  const repeated = run([bill(1),bill(2)],run([notice({})]).accepted);
  assert.deepEqual([repeated.duplicates,repeated.pending.length], [1,1]);
});

test('多笔同分钟记录，只有分钟精度的账单行不能武断匹配其中一笔', () => {
  const earlier = run([bill(1, { time: '23:49:01' }),bill(2, { time: '23:49:59' })]).accepted;
  assert.equal(run([notice({ time: '23:49' })], earlier).pending.length, 1);
});

test('Excel 和 CSV 保留时分秒，纯日期不伪造午夜交易', () => {
  const times = [new Date('2026-12-02T23:49:36Z'), '2026-12-02 9:46', '2026年12月2日 １３：２２', new Date('2026-12-02T00:00:00Z')];
  const result = rowsToBills([['交易时间','商品','收/支','金额'],...times.map(time => [time,'午饭','支出','12'])], [], '微信.xlsx');
  assert.deepEqual(result.rows.map(t=>t.transactionTime),['23:49:36','09:46','13:22',undefined]);
});
