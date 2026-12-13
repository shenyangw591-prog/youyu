'use client';
import { useState, type FormEvent, type ReactNode } from 'react';
import { Upload, Check, Download, Info, Utensils, ShoppingBag, BusFront, Package, House, Gamepad2, BookOpen, HeartPulse, Users, Ellipsis, type LucideIcon } from 'lucide-react';
import { Input } from '@/components/ui/input';
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from '@/components/ui/select';
import { Checkbox } from '@/components/ui/checkbox';
import { BUCKETS, ACCOUNT_ART, type BucketId, type Ledger, type Transaction, type Goal, type Plan, parseMoney, money, splitPlan, newLedger, today, metrics, goalSaved, transactionSchema, goalSchema } from '@/lib/ledger';
import { BillPasswordError, readBills, type ImportRow } from '@/lib/import-bills';
import { LedgerDatePicker } from './ledger-date-picker';
import { exportLocalFile } from '@/lib/local-ledger';
import { CategoryIcon } from './ledger-activity';
import { expenseCategories, incomeCategories, transactionCategory, appendEntry, calculateEntry } from '@/lib/transaction-categories';
export function Pick({value,onChange,options,label}:{value:string;onChange:(v:string)=>void;options:{value:string;label:string}[];label:string}){return <Select value={value} onValueChange={onChange}><SelectTrigger className="field-select" aria-label={label}><SelectValue/></SelectTrigger><SelectContent position="popper">{options.map(o=><SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>)}</SelectContent></Select>}
export const bucketOptions=BUCKETS.map(b=>({value:b.id,label:b.name}));
export const kindOptions=[{value:'expense',label:'支出'},{value:'income',label:'收入'}];
function Field({label,children,hint}:{label:string;children:ReactNode;hint?:string}){return <label className="form-field"><span>{label}</span>{children}{hint&&<small>{hint}</small>}</label>}
function useSubmit(action:()=>Promise<void>){const [error,setError]=useState(''),[busy,setBusy]=useState(false);const submit=async(e:FormEvent)=>{e.preventDefault();if(busy)return;setError('');setBusy(true);try{await action()}catch(e){setError(e instanceof Error?e.message:'操作未成功，请重试')}finally{setBusy(false)}};return {error,busy,submit}}
function Submit({busy,error,text='保存'}:{busy:boolean;error:string;text?:string}){return <>{error&&<p className="form-error" role="alert">{error}</p>}<button className="btn btn-primary form-submit" type="submit" disabled={busy}>{busy?'正在保存…':text}{!busy&&<Check size={17}/>}</button></>}
export function SetupForm({onSave}:{onSave:(s:Ledger)=>Promise<void>}){const [name,setName]=useState('我的大学生活'),[income,setIncome]=useState('3000'),[payday,setPayday]=useState('1');const form=useSubmit(async()=>{const value=parseMoney(income);if(!value)throw Error('请填写本月可以安排的生活费');if(!name.trim())throw Error('请填写账本名称');const s=newLedger(name.trim(),value,Number(payday));const due=new Date(today()+'T00:00:00Z');due.setUTCMonth(due.getUTCMonth()+6);s.goals=[{id:crypto.randomUUID(),name:'先攒一份应急金',target:s.plans[today().slice(0,7)].amounts.living,initial:0,due:due.toISOString().slice(0,10),bucket:'future'}];await onSave(s)});return <form onSubmit={form.submit} className="form-stack"><Field label="账本名称"><Input value={name} onChange={e=>setName(e.target.value)} maxLength={30} required/></Field><Field label="本月可支配生活费（元）" hint="学费、住宿费若已另行支付，无需计入。"><Input inputMode="decimal" value={income} onChange={e=>setIncome(e.target.value)} required/></Field><Field label="每月生活费规划日"><Pick value={payday} onChange={setPayday} label="每月生活费规划日" options={Array.from({length:28},(_,i)=>({value:String(i+1),label:`每月 ${i+1} 日`}))}/></Field><div className="form-note"><Info size={17}/><p>先按 50 / 30 / 20 分配到三个账户，随后可自由调整。这是起始示例，优先照顾你的实际必要开支。</p></div><Submit {...form} text="建立我的账本"/></form>}
export function BudgetForm({state,period,onSave}:{state:Ledger;period:string;onSave:(p:Plan)=>Promise<void>}){
 const p=state.plans[period]??splitPlan(300000);
 const [income,setIncome]=useState(String(p.income/100));
 const [amounts,setAmounts]=useState<Record<BucketId,string>>(()=>Object.fromEntries(BUCKETS.map(b=>[b.id,(p.amounts[b.id]/100).toFixed(2)])) as Record<BucketId,string>);
 const ratio=(amount:number,base:number)=>base>0?(amount/base*100).toFixed(1).replace(/\.0$/,''):String(0);
 const [percents,setPercents]=useState<Record<BucketId,string>>(()=>Object.fromEntries(BUCKETS.map(b=>[b.id,p.income?ratio(p.amounts[b.id],p.income):String(b.ratio)])) as Record<BucketId,string>);
 const safeCents=(value:string)=>/^\d+(\.\d{0,2})?$/.test(value)?Math.round(Number(value)*100):null;
 const incomeCents=safeCents(income)??0;
 const allocatedCents=BUCKETS.reduce((sum,b)=>sum+(safeCents(amounts[b.id])??0),0);
 const totalPercent=BUCKETS.reduce((sum,b)=>sum+(Number(percents[b.id])||0),0);
 const remainingCents=incomeCents-allocatedCents;
 function amountsForPercent(base:number,values:Record<BucketId,string>){
  const entries=BUCKETS.map(b=>[b.id,Math.floor(base*(Number(values[b.id])||0)/100)] as const);
  const total=BUCKETS.reduce((sum,b)=>sum+(Number(values[b.id])||0),0);
  if(Math.abs(total-100)<0.001){const last=entries[entries.length-1];entries[entries.length-1]=[last[0],Math.max(0,base-entries.slice(0,-1).reduce((sum,[,cents])=>sum+cents,0))]}
  return Object.fromEntries(entries.map(([id,cents])=>[id,(cents/100).toFixed(2)])) as Record<BucketId,string>;
 }
 function updateIncome(value:string){
  setIncome(value);
  const base=safeCents(value);
  if(base===null)return;
  setAmounts(amountsForPercent(base,percents));
 }
 function updatePercent(id:BucketId,value:string){
  const next={...percents,[id]:value};
  setPercents(next);
  if(value===''){setAmounts(current=>({...current,[id]:''}));return}
  const percent=Number(value);
  if(!Number.isFinite(percent)||percent<0||percent>100)return;
  setAmounts(amountsForPercent(incomeCents,next));
 }
 function updateAmount(id:BucketId,value:string){
  setAmounts(current=>({...current,[id]:value}));
  const cents=safeCents(value);
  if(cents!==null&&incomeCents>0)setPercents(current=>({...current,[id]:ratio(cents,incomeCents)}));
  else if(value==='')setPercents(current=>({...current,[id]:''}));
 }
 function resetRatio(){
  try{
   const next=splitPlan(parseMoney(income));
   setAmounts(Object.fromEntries(BUCKETS.map(b=>[b.id,(next.amounts[b.id]/100).toFixed(2)])) as Record<BucketId,string>);
   setPercents(Object.fromEntries(BUCKETS.map(b=>[b.id,String(b.ratio)])) as Record<BucketId,string>);
  }catch{}
 }
 const form=useSubmit(async()=>{
  const plan={income:parseMoney(income),amounts:Object.fromEntries(BUCKETS.map(b=>[b.id,parseMoney(amounts[b.id])])) as Plan['amounts'],legacyAmounts:p.legacyAmounts};
  const sum=Object.values(plan.amounts).reduce((a,b)=>a+b,0);
  if(BUCKETS.some(b=>percents[b.id]===''||!Number.isFinite(Number(percents[b.id]))||Number(percents[b.id])<0||Number(percents[b.id])>100))throw Error('请填写 0 到 100 之间的分配百分比');
  if(totalPercent>100.01||sum>plan.income)throw Error('分配比例或金额超过 100%，请先调低部分账户');
  await onSave(plan);
 });
 return <form onSubmit={form.submit} className="form-stack allocation-editor">
  <div className="allocation-income"><span>本月可支配生活费</span><label><b>¥</b><Input value={income} inputMode="decimal" onChange={e=>updateIncome(e.target.value)} aria-label="本月可支配生活费" required/></label></div>
  <div className="allocation-actions"><span>调整百分比或金额，另一项会同步计算</span><button type="button" onClick={resetRatio}>恢复 50 / 30 / 20</button></div>
  <div className="allocation-rows">{BUCKETS.map(b=><div className={'allocation-account allocation-'+b.id} key={b.id}>
   <div className="allocation-identity"><span className="allocation-art"><img src={ACCOUNT_ART[b.id]} alt=""/></span><div><strong>{b.name}</strong><small>{b.description}</small></div></div>
   <div className="allocation-inputs"><label><span>分配比例</span><div><Input inputMode="decimal" value={percents[b.id]} onChange={e=>updatePercent(b.id,e.target.value)} onFocus={e=>e.currentTarget.select()} aria-label={b.name+'分配百分比'} required/><em>%</em></div></label><label><span>分配金额</span><div><em>¥</em><Input inputMode="decimal" value={amounts[b.id]} onChange={e=>updateAmount(b.id,e.target.value)} onFocus={e=>e.currentTarget.select()} aria-label={b.name+'分配金额'} required/></div></label></div>
   <span className="allocation-track"><i style={{width:`${Math.max(0,Math.min(100,Number(percents[b.id])||0))}%`}}/></span>
  </div>)}</div>
  <div className="allocation-summary"><div><span>已分配</span><strong>{totalPercent.toFixed(1).replace(/\.0$/,'')}% <small>· ¥{money(allocatedCents)}</small></strong></div><div><span>待分配</span><strong className={remainingCents<0?'danger':''}>¥{money(remainingCents)}</strong></div></div>
  <p className="form-help">这里是预算规划。只有在目标中确认“已存入”，才会记录储蓄进度。</p>
  <div className="allocation-submit"><Submit {...form} text="保存三账户分配"/></div>
 </form>
}
export function TransactionForm({record,period,onSave}:{record?:Transaction;period:string;onSave:(t:Transaction)=>Promise<void>}){
 const initialCategory=record?transactionCategory(record):'餐饮';
 const [category,setCategory]=useState(initialCategory),[note,setNote]=useState(record?.note??(record&&record.title!==initialCategory?record.title:'')),[amount,setAmount]=useState(record?String(record.amount/100):''),[date,setDate]=useState(record?.date??(today().startsWith(period)?today():period+'-01')),[kind,setKind]=useState(record?.kind??'expense'),[bucket,setBucket]=useState<BucketId>(record?.bucket??'living');
 const [accountChosen,setAccountChosen]=useState(!!record);
 const categories=kind==='income'?incomeCategories:expenseCategories;
 const form=useSubmit(async()=>{
  const value=calculateEntry(amount.endsWith('.')?amount+'00':amount);
  const title=note.trim()||category;
  const t={...record,id:record?.id??crypto.randomUUID(),title,category,note:note.trim(),amount:parseMoney(value),date,kind,bucket,channel:record?.channel??'手动记账'};
  const parsed=transactionSchema.safeParse(t);if(!parsed.success)throw Error('请填写有效的日期和大于零的金额');await onSave(parsed.data);
 });
 function pickCategory(label:string,suggested:BucketId){setCategory(label);if(!accountChosen)setBucket(suggested)}
 function changeKind(value:Transaction['kind']){setKind(value);const first=value==='income'?incomeCategories[0]:expenseCategories[0];setCategory(first.label);if(!accountChosen)setBucket(first.bucket)}
 return <form className="form-stack quick-entry shark-entry" onSubmit={form.submit}>
  <div className="kind-tabs" role="group" aria-label="收支类型">{kindOptions.map(option=><button type="button" key={option.value} className={kind===option.value?'selected':''} onClick={()=>changeKind(option.value as Transaction['kind'])}>{option.label}</button>)}</div>
  {(kind==='refund'||kind==='transfer')&&<p className="legacy-kind-note">正在修改历史{kind==='refund'?'退款':'转账'}记录，按原规则计算。</p>}
  <div className="quick-categories"><div className="quick-category-grid">{categories.map(c=><button type="button" key={c.label} className={'quick-category '+c.icon+(category===c.label?' selected':'')} onClick={()=>pickCategory(c.label,c.bucket)} aria-pressed={category===c.label}><span><CategoryIcon label={c.label} kind={kind}/></span><b>{c.label}</b></button>)}</div></div>
  <div className="entry-bottom">
   <div className="entry-account-picker" role="group" aria-label="归属账户">{BUCKETS.map(b=><button type="button" key={b.id} data-account={b.id} className={bucket===b.id?'selected':''} aria-pressed={bucket===b.id} onClick={()=>{setBucket(b.id);setAccountChosen(true)}}><span/>{b.name}</button>)}</div>
   <div className="entry-amount-row"><label htmlFor="entry-amount">{category}<span>¥</span></label><Input id="entry-amount" className="quick-amount" value={amount} inputMode="decimal" onChange={e=>{if(/^[0-9.+-]{0,40}$/.test(e.target.value))setAmount(e.target.value)}} placeholder="0.00" aria-label="金额（元）" required autoComplete="off"/></div>
   <label className="entry-note"><span>备注</span><Input value={note} onChange={e=>setNote(e.target.value)} maxLength={100} placeholder="点击填写备注（选填）" aria-label="记账备注"/></label>
   <div className="entry-date"><span>记账日期</span><LedgerDatePicker value={date} onChange={setDate} label="选择记账日期"/></div>
   {form.error&&<p className="form-error" role="alert">{form.error}</p>}
   <div className="quick-keypad" role="group" aria-label="金额快捷输入">{['7','8','9','today','4','5','6','+','1','2','3','-','.','0','backspace','done'].map(key=>key==='done'?<button key={key} type="submit" className="keypad-done" disabled={form.busy}>{form.busy?'保存中…':record?'保存修改':'完成'}</button>:<button type="button" key={key} disabled={form.busy} onClick={()=>key==='today'?setDate(today()):setAmount(v=>appendEntry(v,key))} aria-label={key==='backspace'?'删除末位':key==='today'?'记账日期设为今天':key==='+'?'加':key==='-'?'减':key}>{key==='backspace'?'⌫':key==='today'?'今天':key}</button>)}</div>
   {kind==='income'&&<p className="entry-income-note">收入已记录后，可在规划中调整本月分配。</p>}
  </div>
 </form>
}
export function GoalForm({goal,onSave}:{goal?:Goal;onSave:(g:Goal)=>Promise<void>}){const future=new Date(today()+'T00:00:00Z');future.setUTCMonth(future.getUTCMonth()+3);const [name,setName]=useState(goal?.name??''),[target,setTarget]=useState(goal?String(goal.target/100):''),[initial,setInitial]=useState(goal?String(goal.initial/100):'0'),[due,setDue]=useState(goal?.due??future.toISOString().slice(0,10)),[bucket,setBucket]=useState<BucketId>(goal?.bucket??'future');const form=useSubmit(async()=>{const g={...goal,id:goal?.id??crypto.randomUUID(),name:name.trim(),target:parseMoney(target),initial:parseMoney(initial),due,bucket};const parsed=goalSchema.safeParse(g);if(!parsed.success)throw Error('请填写有效的名称、日期和大于零的目标金额');await onSave(parsed.data)});return <form onSubmit={form.submit} className="form-stack"><Field label="给目标起个名字"><Input value={name} onChange={e=>setName(e.target.value)} maxLength={50} placeholder="例如：寒假去看海" required/></Field><div className="form-two"><Field label="目标金额（元）"><Input value={target} inputMode="decimal" onChange={e=>setTarget(e.target.value)} required/></Field><Field label="此前已攒下（元）"><Input value={initial} inputMode="decimal" onChange={e=>setInitial(e.target.value)} required/></Field></div><Field label="计划完成日期"><LedgerDatePicker value={due} onChange={setDue} label="选择目标完成日期"/></Field><Field label="从哪个账户安排"><Pick value={bucket} onChange={v=>setBucket(v as BucketId)} options={bucketOptions} label="目标归属账户"/></Field><p className="form-help">此前已攒下的金额只记录一次，不含之后在此目标内确认的存入，也不会扣减本月预算。</p><Submit {...form} text={goal?'保存目标':'添加目标'}/></form>}
export function DepositForm({state,goal,period,onSave}:{state:Ledger;goal:Goal;period:string;onSave:(d:Ledger['deposits'][number])=>Promise<void>}){const [amount,setAmount]=useState(''),[date,setDate]=useState(today().startsWith(period)?today():period+'-01');const remaining=metrics(state,date.slice(0,7)).remaining[goal.bucket];const form=useSubmit(async()=>{const n=parseMoney(amount);if(n<=0)throw Error('存入金额需要大于零');if(n>remaining)throw Error('超过该账户可分配余额，请先调整当月预算');await onSave({id:crypto.randomUUID(),goalId:goal.id,amount:n,date,bucket:goal.bucket})});return <form onSubmit={form.submit} className="form-stack"><div className="form-note"><Info size={18}/><p>请在实际存好钱后确认。此操作只记录储蓄进度，不会操作微信、支付宝或银行卡。</p></div><Field label="确认已存入（元）"><Input value={amount} onChange={e=>setAmount(e.target.value)} inputMode="decimal" placeholder="0.00" required autoFocus/></Field><Field label="存入日期"><LedgerDatePicker value={date} onChange={setDate} label="选择存入日期"/></Field><p className="form-help">{BUCKETS.find(b=>b.id===goal.bucket)?.name}可安排 ¥{money(remaining)} · 目标还差 ¥{money(Math.max(0,goal.target-goalSaved(state,goal)))}</p><Submit {...form} text="确认这笔积累"/></form>}
function downloadTemplate(){exportLocalFile('有余-账单导入示例.csv','text/csv','\uFEFF日期,说明,金额,收支\n2026-10-01,食堂午饭,18.00,支出\n2026-10-02,书店购书,39.00,支出\n')}
export function ImportForm({state,onSave}:{state:Ledger;onSave:(t:Transaction[],approved:Set<string>)=>Promise<void>}) {
  const [result,setResult] = useState<Awaited<ReturnType<typeof readBills>>>();
  const [file,setFile] = useState<File>();
  const [reading,setReading] = useState(false);
  const [passwordNeeded,setPasswordNeeded] = useState(false);
  const [readError,setReadError] = useState('');
  const [page,setPage] = useState(0);
  const [filter,setFilter] = useState<'all'|'selected'|'check'>('all');
  const rows = result?.rows ?? [];
  const selected = rows.filter(r => r.selected && !r.duplicate);
  const total = (kind:Transaction['kind']) => selected.reduce((sum,r) => sum + (r.kind===kind ? r.amount : 0),0);
  const visible = filter==='selected' ? selected : filter==='check' ? rows.filter(r => r.duplicate || r.suspected) : rows;
  const pages = Math.max(1,Math.ceil(visible.length/10));
  const currentPage = Math.min(page,pages-1);
  const summary = result?.exclusions;
  const form = useSubmit(async () => {
    if (!selected.length || reading || !result) return;
    const chosen = selected.map(({selected,duplicate,suspected,note,...entry}) => transactionSchema.parse(entry));
    await onSave(chosen,new Set(selected.filter(r=>r.suspected).map(r=>r.id)));
  });
  async function load(input:File,password?:string) {
    setFile(input); setResult(undefined); setReadError(''); setReading(true);
    setPage(0); setFilter('all');
    try {
      setResult(await readBills(input,state.transactions,password));
      setPasswordNeeded(false);
    } catch (error) {
      setPasswordNeeded(error instanceof BillPasswordError);
      setReadError(error instanceof Error ? error.message : '读取失败，请重新选择账单。');
    } finally { setReading(false); }
  }
  function update(id:string,patch:Partial<ImportRow>) {
    setResult(old=>old && {...old,rows:old.rows.map(r=>r.id===id?{...r,...patch}:r)});
  }
  return <div className="form-stack bill-import">
    <label className={result || passwordNeeded ? 'bill-change' : 'upload-zone bill-upload'}>
      <Upload size={result || passwordNeeded ? 16 : 25}/>
      <b>{reading?'正在读取账单…':result || passwordNeeded?'重新选择账单':'选择微信或支付宝账单'}</b>
      {!result && !passwordNeeded && <span>ZIP 压缩包、Excel (.xlsx) 或 CSV</span>}
      <input type="file" accept=".csv,.xlsx,.zip" disabled={reading || form.busy} aria-label="选择账单文件" onChange={e=>{
        const input=e.target.files?.[0]; e.target.value='';
        if(input) { setPasswordNeeded(false); void load(input); }
      }}/>
    </label>
    {!result && !passwordNeeded && <><p className="form-help">可直接选择原始压缩包，无需提前解压。每次 1 份，最多 8 MB、1000 条。账单在本机解析，不调用 DeepSeek。</p>
      <button className="text-button" type="button" onClick={downloadTemplate}><Download size={15}/>下载 CSV 示例模板</button></>}
    {passwordNeeded && file && <form className="form-stack" autoComplete="off" onSubmit={e=>{
      e.preventDefault();
      if(reading) return;
      const field=e.currentTarget.elements.namedItem('archiveCode') as HTMLInputElement;
      const password=field.value;
      field.value='';
      void load(file,password);
    }}>
      <strong className="bill-filename">{file.name}</strong>
      <label>账单解压码<Input type="password" name="archiveCode" autoComplete="off" autoFocus required disabled={reading} placeholder="请输入导出账单时收到的解压码"/></label>
      <p className="form-help">只用于本次本机解压，不会保存。请勿输入支付密码。</p>
      <button className="btn btn-primary" type="submit" disabled={reading}>{reading?'正在解压…':'解压并预览'}</button>
    </form>}
    {readError && <p className="form-error" role="alert">{readError}</p>}
    {result && summary && <form key={file?.name} onSubmit={form.submit} className="form-stack">
      <section className="bill-overview">
        <b>{result.source} · 共 {rows.length + result.skipped} 条</b>
        <small className="bill-filename">{file?.name}</small>
        <div className="bill-totals">{(['income','expense','refund'] as const).map((kind,i)=><span key={kind}>{['选中收入','选中支出','选中退款'][i]}<strong>¥{money(total(kind))}</strong></span>)}</div>
        <small>重复 {rows.filter(r=>r.duplicate).length} 条 · 疑似重复 {rows.filter(r=>r.suspected).length} 条</small>
        {result.skipped>0 && <small>已跳过 {result.skipped} 条（{[summary.neutral&&'不计收支 '+summary.neutral,summary.zero&&'零金额 '+summary.zero,summary.invalid&&'格式异常 '+summary.invalid,summary.unfinished&&'未完成 '+summary.unfinished].filter(Boolean).join('、')}）</small>}
      </section>
      <p className="form-help">疑似重复默认不选。退款抵扣支出，单独显示。点开一笔可调整类型和账户。</p>
      <div className="bill-tabs">{(['all','selected','check'] as const).map((value,i)=><button key={value} type="button" aria-pressed={filter===value} onClick={()=>{setPage(0);setFilter(value)}}>{['全部','已选 '+selected.length,'查重'][i]}</button>)}</div>
      <div className="bill-rows">
        {visible.length===0 && <p className="form-help">此分组没有记录</p>}
        {visible.slice(currentPage*10,currentPage*10+10).map(r=><div key={r.id} className="bill-item">
          <Checkbox aria-label={'选取 '+r.title} checked={r.selected} disabled={r.duplicate || form.busy} onCheckedChange={v=>update(r.id,{selected:!!v})}/>
          <details><summary><b>{r.merchant || r.title}</b><strong>{r.kind==='expense'?'−':'+'}¥{money(r.amount)}</strong>
            <small>{r.date} {r.transactionTime} · {r.kind==='income'?'收入':r.kind==='expense'?'支出':'退款'} · {r.duplicate?'已重复':r.suspected?'疑似重复':BUCKETS.find(b=>b.id===r.bucket)?.name}</small>
          </summary>
          {r.merchant && r.title!==r.merchant && <p>{r.title}</p>}
          {!r.duplicate && <div className="bill-picks"><Pick value={r.kind} onChange={v=>update(r.id,{kind:v as Transaction['kind']})} options={[...kindOptions,{value:'refund',label:'退款'}]} label={r.title+'的类型'}/><Pick value={r.bucket} onChange={v=>update(r.id,{bucket:v as BucketId})} options={bucketOptions} label={r.title+'的账户'}/></div>}
          </details>
        </div>)}
      </div>
      {pages>1 && <div className="pagination-line"><button type="button" className="btn btn-white" disabled={!currentPage} onClick={()=>setPage(currentPage-1)}>上一页</button><span>{currentPage+1} / {pages}</span><button type="button" className="btn btn-white" disabled={currentPage+1>=pages} onClick={()=>setPage(currentPage+1)}>下一页</button></div>}
      <div className="bill-save">
        {form.error && <p className="form-error" role="alert">{form.error}</p>}
        <button className="btn btn-primary form-submit" type="submit" disabled={form.busy || !selected.length}>{form.busy?'正在保存…':'确认导入 '+selected.length+' 条'}</button>
      </div>
    </form>}
  </div>
}
