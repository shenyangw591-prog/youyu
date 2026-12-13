import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ZipWriter, Uint8ArrayWriter, TextReader } from '@zip.js/zip.js/lib/zip-native.js';
import { BillPasswordError, readBills, rowsToBills } from '../lib/import-bills';
import { metrics, newLedger } from '../lib/ledger';
import { possibleDuplicate } from '../lib/transaction-dedup';

test('截图与导出表里的扫码前缀和括号别名只作疑似重复，双向都生效',()=>{
  for (const [screen,exported] of [['扫二维码付款-给图文店15…','图文店156'],['转账-来自A-爸','A-爸 (商户)']]) {
    const base = {date:'2026-12-02',kind:'income' as const,amount:3000,bucket:'living' as const,channel:'微信支付'};
    const shot = {...base,id:'s',title:screen,merchant:screen,screenshotImageHash:'x',transactionTime:'08:33',verifiedBillTime:true};
    const file = {...base,id:'f',title:exported,merchant:exported,transactionTime:'08:33:31'};
    assert.equal(possibleDuplicate([file],shot)?.id,'f');
    assert.equal(possibleDuplicate([shot],file)?.id,'s');
    assert.equal(possibleDuplicate([shot],{...file,transactionTime:'08:35:01'}),undefined);
  }
});

const csv = [
  '支付宝交易明细',
  '交易时间,交易分类,交易对方,对方账号,商品说明,收/支,金额,收/付款方式,交易状态,交易订单号,商家订单号,备注,',
  '2026-12-01 12:34:23,转账红包,朋友,/,收到红包,收入,100.00,余额,交易成功,00123456789012345678\t,/,/,',
  '2026-12-01 09:34:23,充值缴费,运营商,/,手机话费,支出,90.00,余额,交易成功,11234567890123456789,/,/,',
  '2026-12-01 07:02:34,投资理财,服务商,/,转入,不计收支,10.00,余额,交易成功,21234567890123456789,/,/,',
  '2026-12-01 07:02:35,生活服务,服务商,/,服务,支出,0.00,余额,交易成功,31234567890123456789,/,/,',
].join('\r\n');

async function archive(password?:string, count=1) {
  const writer = new ZipWriter(new Uint8ArrayWriter(), {useWebWorkers:false});
  for (let i=0;i<count;i++) await writer.add('bill'+i+'.csv',new TextReader(csv),{password,zipCrypto:!!password});
  return new File([await writer.close()],'账单.zip');
}

test('支付宝加密 ZIP、本地输错后重试、内外文件交叉查重',async()=>{
  const file = await archive('sample-only');
  await assert.rejects(readBills(file,[]),BillPasswordError);
  await assert.rejects(readBills(file,[],'invalid'),BillPasswordError);
  const result = await readBills(file,[],'sample-only');
  assert.equal(result.source,'支付宝');
  assert.deepEqual(result.exclusions,{neutral:1,zero:1,invalid:0,unfinished:0});
  assert.deepEqual(result.rows.map(row=>[row.kind,row.amount]),[['income',10000],['expense',9000]]);
  assert.equal(result.rows[0].externalId,'00123456789012345678');
  assert.equal(result.rows[1].title,'手机话费');
  const replay = await readBills(new File([csv],'明细.csv'),result.rows);
  assert.ok(replay.rows.every(row=>row.duplicate && !row.selected));
});

test('普通 ZIP 和多文件、无效文件的处理',async()=>{
  assert.equal((await readBills(await archive(),[])).rows.length,2);
  await assert.rejects(readBills(await archive(undefined,2),[]),/多个账单/);
  await assert.rejects(readBills(new File(['broken'],'broken.zip'),[]),/ZIP/);
});

test('微信原消费、部分退款及红包均保留，退款只冲减支出',()=>{
  const result = rowsToBills([
    ['共3笔记录'],
    ['交易时间','交易类型','交易对方','商品','收/支','金额(元)','当前状态','交易单号'],
    [new Date('2026-12-01T13:34:56Z'),'商户-退款','店铺','退款','收入',3,'已退款¥3.00','r1'],
    [new Date('2026-12-01T12:34:56Z'),'商户消费','店铺','打车','支出',10.49,'已退款(¥3.00)','t1'],
    [new Date('2026-12-01T12:31:56Z'),'微信红包（单发）','朋友','红包','支出',5,'支付成功','t2'],
  ],[],'账单.xlsx');
  const totals = metrics({...newLedger('测试',0,1),transactions:result.rows},'2026-12');
  assert.equal(totals.income,0);
  assert.equal(totals.totalSpent,1249);
});
