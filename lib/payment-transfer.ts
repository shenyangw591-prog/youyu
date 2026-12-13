import { parseMoney } from './ledger';

// Only remove well-formed thousands separators. OCR can join two amounts with a space.
export function readPaymentAmount(raw: string) {
  const value = raw.normalize('NFKC').trim().replace(/−/g, '-');
  const match = value.match(/^(?:¥\s*([+-]?)|([+-]?)\s*¥?)\s*(\d{1,3}(?:,\d{3})+|\d+)(\.\d{1,2})?\s*元?$/);
  if (!match) return {};
  const sign = match[1] || match[2];
  const direction = sign === '-' ? 'expense' as const : sign === '+' ? 'income' as const : undefined;
  try {
    return { direction, amount: parseMoney(match[3] + (match[4] ?? '')) || undefined };
  } catch { return {}; }
}

export function incompletePayment(status: string) {
  return /失败|交易关闭|已关闭|已撤销|已取消|已过期|已退还|转账已退回|对方已退回|已拒收|处理中|待领取|待接收|未领取|未收款|未收取|未到账|等待(?:对方)?(?:确认)?收款|待(?:对方)?(?:确认)?收款|预计扣|待付款|等待付款|待支付|待扣款|订单已生成/.test(status.replace(/\s/g, ''));
}

export function isOwnAccountMovement(description: string, counterparty = '') {
  description = description.replace(/\s/g, '');
  return /账户互转|余额互转|本人(?:账户|银行卡)|转给自己|转账\s*[-－—–:：]?\s*(?:来自|给)(?:自己|本人|我的账户)|转(?:入|出)(?:余额宝|零钱通)|(?:余额宝|零钱通)转(?:入|出)/.test(description)
    || (/转[账入出]/.test(description) && /^(?:自己|本人|我的(?:账户|银行卡))$/.test(counterparty.trim()));
}

export function transferDirection(description: string): 'income' | 'expense' | undefined {
  if (/对方已(?:收款|收钱)|转账\s*[-－—–:：]?\s*(?:给|向|至)|转给|转出/.test(description)) return 'expense';
  if (/对方向[你您]转账|转账\s*[-－—–:：]?\s*(?:来自|转入)|(?:收到|接收|收取).{0,30}转账|(?:已收取|收款(?:入账|到账)).{0,24}转账|转入/.test(description)) return 'income';
  if (/(?:^|\s|你)向.{1,30}转账/.test(description)) return 'expense';
  return undefined;
}
