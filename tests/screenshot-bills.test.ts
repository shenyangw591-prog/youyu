import assert from 'node:assert/strict';
import { dateFromScreenshotName, prepareScreenshotEntries, readIndexedScreenshotResponse, readScreenshotResponse, screenshotDate, type ScreenshotCard } from '../lib/screenshot-bills';
import { rowsToBills } from '../lib/import-bills';
import { metrics, newLedger } from '../lib/ledger';
import { confirmedDuplicate, possibleDuplicate, postedDuplicatePairs } from '../lib/transaction-dedup';

const today = '2026-12-04';
const common: ScreenshotCard = { image: 0, imageHash: 'a'.repeat(64), type: 'expense', channel: '微信支付', merchant: '校园食堂', amount: '18.50', date: '2026年12月1日', dayLabel: '', time: '12:30', status: '使用零钱支付', tradeId: '', originalTradeId: '', category: '', top: 10, bottom: 70 };
const card = (i: number, change: Partial<ScreenshotCard> = {}): ScreenshotCard => ({ ...common, top: i * 85 + 10, bottom: i * 85 + 70, ...change });

assert.equal(dateFromScreenshotName('Screenshot_20261204_test.png'), today);
assert.equal(dateFromScreenshotName('Screenshot_20260230.png'), '');
assert.equal(screenshotDate('昨天', today), '2026-12-03');
assert.equal(screenshotDate('周二', today), '2026-12-01');
assert.equal(screenshotDate('12月31日', '2026-01-01'), '2025-12-31');
assert.equal(screenshotDate('昨天', ''), '');
assert.throws(() => readScreenshotResponse('{"cards":[{"type":"expense"}],"skipped":0}'), /不完整/);
assert.throws(() => readIndexedScreenshotResponse('{"slots":[{"slot":1,"card":null},{"slot":1,"card":null}]}', [1, 2]), /编号/);

const input = [
  card(0, { date: '周二', merchant: '拼多多', amount: '53.40', tradeId: '124570002618000001' }),
  card(1, { merchant: '拼多多平台商户', amount: '53.40', type: 'refund', status: '退款到账通知', dayLabel: '周二', tradeId: '124570002618000002' }),
  card(2, { merchant: '拼多多', amount: '0.50', type: 'income', status: '收款入账' }),
  card(3, { merchant: '拼多多', amount: '0.50', type: 'income', status: '收款入账' }),
  card(4, { merchant: '拼多多', amount: '65.10', status: '预计扣费金额' }),
  card(5, { merchant: '水果', amount: '15.00', date: '昨天' }),
  card(6, { date: '2026年12月5日' }),
];

const parsed = prepareScreenshotEntries(input, [''], [], 'batch1', today);
assert.deepEqual(parsed.accepted.map(t => [t.kind, t.amount]), [['expense', 5340], ['refund', 5340], ['income', 50], ['income', 50]]);
assert.equal(parsed.skipped, 1);
assert.equal(parsed.pending.length, 2);
assert.equal(parsed.pending[0].issue, '确认交易日期');
assert.equal(parsed.accepted[0].date, '2026-12-01');
assert.notEqual(parsed.accepted[2].id, parsed.accepted[3].id);
assert.equal(metrics({ ...newLedger('测试', 0, 1), transactions: parsed.accepted }, '2026-12').totalSpent, 0);
const replay = prepareScreenshotEntries(input, [''], parsed.accepted, 'batch2', today);
assert.equal(replay.skipped, input.length);
assert.equal(replay.accepted.length, 0);

const different = prepareScreenshotEntries([card(0, { imageHash: 'b'.repeat(64), type: 'income', merchant: '拼多多', amount: '0.50', status: '收款入账' })], [''], parsed.accepted, 'batch3', today);
assert.equal(different.pending[0].issue, '可能与已有流水重复');
const remembered = prepareScreenshotEntries([card(0, { date: '2026年12月4日' })], [''], [{ ...parsed.accepted[0], screenshotImageHash: undefined, screenshotCardKey: undefined, title: '午饭', merchant: '校园食堂', screenshotMerchant: '校园食堂', category: '社交', bucket: 'experience' }], 'batch4', today);
assert.equal(remembered.accepted[0].category, '社交');
assert.equal(remembered.accepted[0].bucket, 'experience');

const long = prepareScreenshotEntries([
  card(0, { date: '11月23日', dayLabel: '周二', amount: '4.62', status: '先用后付订单已完成，已自动支付' }),
  card(1, { date: '2026年12月1日', dayLabel: '周二' }),
  card(2, { date: '昨天', dayLabel: '昨天' }),
], [''], [], 'batch5', today, [
  { image: 0, label: '周二', labelTime: '13:14', date: '11月23日', time: '23:39', source: 'order_created' },
  { image: 0, label: '昨天', labelTime: '22:53', date: '12月2日', time: '22:53:30', source: 'order_created' },
]);
assert.deepEqual(long.accepted.map(t => t.date), ['2026-12-01', '2026-12-01', '2026-12-02']);

const rows = rowsToBills([
  ['交易时间', '交易类型', '交易对方', '商品', '收/支', '金额', '交易状态', '交易单号'],
  ['2026-12-01', '商户消费', '拼多多', '买东西', '支出', '53.40', '支付成功', '124570002618000001'],
  ['2026-12-01', '退款', '拼多多', '退款', '收入', '53.40', '退款成功', '124570002618000002'],
], parsed.accepted, '微信.csv');
assert.deepEqual(rows.rows.map(t => t.duplicate), [true, true]);
const overlap = prepareScreenshotEntries([
  card(0, { amount: '10.21', time: '18:44' }),
  card(1, { amount: '10.21', time: '18:44:00', image: 1, imageHash: 'b'.repeat(64) }),
  card(2, { amount: '10.21', time: '18:45', image: 1, imageHash: 'b'.repeat(64) }),
], ['', ''], [], 'batch6', today);
assert.equal(overlap.accepted.length, 2);
assert.equal(overlap.pending[0].match?.id, overlap.accepted[0].id);
assert.equal(overlap.pending[0].issue, '可能与已有流水重复');
assert.equal(possibleDuplicate(overlap.accepted, { ...overlap.pending[0].entry, date: '2026-12-03' })?.id, overlap.accepted[0].id);
assert.equal(possibleDuplicate(overlap.accepted, { ...overlap.pending[0].entry, date: '2026-12-03', transactionTime: '17:49' }), undefined);
assert.equal(confirmedDuplicate(parsed.accepted, { ...parsed.accepted[0], id: 'other', screenshotCardKey: undefined, date: '2026-12-04' })?.id, parsed.accepted[0].id);

const mixed = rowsToBills([
  ['交易时间', '交易类型', '交易对方', '商品', '收/支', '金额', '交易状态', '交易单号'],
  ['2026-12-01 18:44:00', '商户消费', '校园食堂', '学生饭卡', '支出', '10.21', '支付成功', '124570002618000003'],
], overlap.accepted, '微信.csv');
assert.equal(mixed.rows[0].duplicate, false);
assert.equal(mixed.rows[0].suspected, true);
assert.equal(mixed.rows[0].selected, false);
const sameAmount = rowsToBills([
  ['交易时间', '交易类型', '交易对方', '商品', '收/支', '金额', '交易状态', '交易单号'],
  ['2026-12-01 13:20:00', '收款', '拼多多', '平台入账', '收入', '0.50', '收款入账'],
  ['2026-12-01 13:20:00', '收款', '拼多多', '平台入账', '收入', '0.50', '收款入账'],
], [], '微信.csv');
assert.equal(sameAmount.rows.filter(row=>row.selected).length, 2);
const fruitNotice = prepareScreenshotEntries([card(0, { amount: '15.00', merchant: '水果', date: '2026年12月2日', time: '12:29' })], [''], [], 'fruit', today).accepted[0];
const billCard = (i: number, change: Partial<ScreenshotCard> = {}) => card(i, { source: 'bill-list', imageHash: 'b'.repeat(64), statementMonth: '2026-12', status: '账单流水', ...change });
const twoViews = prepareScreenshotEntries([
  billCard(0, { merchant: '水果', type: 'expense', amount: '−15.00', date: '12月2日', time: '12:29' }),
  billCard(1, { merchant: '商家转账-来自拼多多', type: 'income', amount: '+0.50', date: '12月1日', time: '13:20' }),
  billCard(2, { merchant: '商家转账-来自拼多多', type: 'income', amount: '+0.50', date: '12月1日', time: '13:22' }),
  billCard(3, { merchant: '转账-来自某人', type: 'income', amount: '+30.00', date: '12月2日', time: '21:10' }),
], [''], [fruitNotice], 'bill-view', today);
assert.equal(twoViews.accepted.length, 3);
assert.equal(twoViews.duplicates, 1);
assert.equal(twoViews.skipped, 1);
assert.equal(twoViews.accepted[0].date, '2026-12-01');
assert.deepEqual(twoViews.accepted.map(t => t.transactionTime), ['13:20', '13:22', '21:10']);
assert.deepEqual(postedDuplicatePairs([{ ...fruitNotice, id: 'duplicate', bucket: 'experience' }, fruitNotice]).map(pair => pair.map(entry => entry.id)), [['duplicate', fruitNotice.id]]);
const replayWithoutFirstCard = prepareScreenshotEntries([billCard(2, { merchant: '商家转账-来自拼多多', type: 'income', amount: '+0.50', date: '12月1日', time: '13:22' })], [''], [], 'bill-view', today);
assert.equal(replayWithoutFirstCard.accepted[0].id, twoViews.accepted[1].id);

const transfers = prepareScreenshotEntries([
  card(0, { merchant: '转账-来自亲友', type: 'unknown', amount: '50.00', status: '已收取转账' }),
  card(1, { merchant: '转账-给朋友', type: 'income', amount: '35.20', status: '对方已收款' }),
  card(2, { merchant: '转给自己', type: 'expense', amount: '18.00', status: '转账成功' }),
  card(3, { merchant: '转账-给朋友', type: 'expense', amount: '20.00', status: '待领取' }),
], [''], [], 'transfers', today);
assert.deepEqual(transfers.accepted.map(t => [t.kind, t.amount]), [['income', 5000], ['expense', 3520]]);
assert.equal(transfers.skipped, 2);
const transferMetrics = metrics({ ...newLedger('测试', 0, 1), transactions: transfers.accepted }, '2026-12');
assert.equal(transferMetrics.income, 5000);
assert.equal(transferMetrics.totalSpent, 3520);

const transferHeaders = ['交易时间', '交易类型', '交易对方', '商品', '收/支', '金额', '交易状态'];
const cashFlow = rowsToBills([
  transferHeaders,
  ['2026-12-02 23:54', '个人转账', '亲友', '转账-来自亲友', '收入', '50.00', '转账成功'],
  ['2026-12-02 22:00', '转账', '朋友', '转账-给朋友', '支出', '35.20', '对方已收款'],
  ['2026-12-02 18:00', '转账', '本人', '转账', '支出', '10.00', '转账成功'],
  ['2026-12-02 17:00', '转账', '朋友', '转账-给朋友', '支出', '20.00', '待领取'],
  ['2026-12-01 08:33', '转账', '家人', '转账-来自家人', '', '1500.00', '转账成功'],
], [], '微信.csv');
assert.deepEqual(cashFlow.rows.map(t => [t.kind, t.amount]), [['income', 5000], ['expense', 3520], ['income', 150000]]);
assert.equal(cashFlow.skipped, 2);
const importAfterScreenshot = rowsToBills([transferHeaders, ['2026-12-01 12:30', '转账', '亲友', '转账-来自亲友', '收入', '50.00', '转账成功']], transfers.accepted, '微信.csv');
assert.equal(importAfterScreenshot.rows[0].selected, false);
console.log('PASS: 截图与表格支持个人转账收支、跨导入查重及历史账目保护');
