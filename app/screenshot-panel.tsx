'use client';

import { useEffect, useMemo, useRef, useState, type FormEvent, type RefObject } from 'react';
import { Camera, ChevronRight, CircleAlert, LoaderCircle } from 'lucide-react';
import { toast } from 'sonner';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { BUCKETS, money, today, transactionSchema, type Ledger, type Transaction } from '@/lib/ledger';
import { readPaymentAmount } from '@/lib/payment-transfer';
import { dateFromScreenshotName, paymentClock, prepareScreenshotEntries, screenshotRowKey, type ScreenshotCandidate } from '@/lib/screenshot-bills';
import { getScreenshotJobs, previewScreenshotCard, putScreenshotJob, readSharedScreenshots, recognizeScreenshots, removeScreenshotJob, unfinishedJobFor, validateScreenshotFiles, type ScreenshotJob } from '@/lib/screenshot-capture';
import { expenseCategories, incomeCategories } from '@/lib/transaction-categories';
import { clockLabel, confirmedDuplicate, matchReason, possibleDuplicate, postedDuplicatePairs } from '@/lib/transaction-dedup';

type Props = {
  ready: boolean;
  visible: boolean;
  autoShow: boolean;
  picker: RefObject<HTMLInputElement | null>;
  readLedger: () => Ledger;
  updateLedger: (update: (ledger: Ledger) => Ledger) => Promise<void>;
  showTransactions: (month?: string) => void;
};

const message = (error: unknown) => error instanceof Error ? error.message : '截图记账未完成，请重试';

export function ScreenshotPanel({ ready, visible, autoShow, picker, readLedger, updateLedger, showTransactions }: Props) {
  const [jobs, setJobs] = useState<ScreenshotJob[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [running, setRunning] = useState('');
  const [opened, setOpened] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [keyOpen, setKeyOpen] = useState(false);
  const [key, setKey] = useState('');
  const [keyError, setKeyError] = useState('');
  const [intakeError, setIntakeError] = useState('');
  const [working, setWorking] = useState(false);
  const [confirmRetry, setConfirmRetry] = useState(false);
  const active = useRef('');
  const receiving = useRef(false);
  const current = useRef({ readLedger, updateLedger, autoShow, opened });
  current.current = { readLedger, updateLedger, autoShow, opened };
  const bridge = typeof window === 'undefined' ? undefined : window.AndroidScreenshots;

  useEffect(() => {
    let cancelled = false;
    void getScreenshotJobs().then(saved => {
      if (cancelled) return;
      setJobs(saved.sort((a, b) => b.created - a.created));
      setLoaded(true);
    }).catch(error => { if (!cancelled) toast.error(message(error)); });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    window.YouyuScreenshotBack = () => {
      if (working) return true;
      if (keyOpen) { setKeyOpen(false); return true; }
      if (confirmRetry) { setConfirmRetry(false); return true; }
      if (selected) { setSelected(null); return true; }
      if (opened) { setOpened(null); return true; }
      return false;
    };
    return () => { delete window.YouyuScreenshotBack; };
  }, [keyOpen, opened, selected, working, confirmRetry]);

  async function change(job: ScreenshotJob) {
    await putScreenshotJob(job);
    setJobs(previous => [job, ...previous.filter(item => item.id !== job.id)].sort((a, b) => b.created - a.created));
  }

  async function undo(job: ScreenshotJob) {
    await current.current.updateLedger(ledger => ({ ...ledger, transactions: ledger.transactions.filter(t => t.screenshotBatch !== job.id) }));
    await change({ ...job, status: 'undone', pending: [], files: [] });
    setOpened('history');
    setSelected(null);
    toast.success('已撤销这批截图流水');
  }

  async function enqueue(files: File[], shares: string[] = []) {
    setIntakeError('');
    validateScreenshotFiles(files);
    const unfinished = files.length === 1 && await unfinishedJobFor(files[0], jobs);
    if (unfinished) {
      setSelected(null);
      setConfirmRetry(false);
      setOpened(unfinished.id);
      toast.info('已打开这张图未完成的导入记录，没有重新发送截图');
      return;
    }
    await change({ id: crypto.randomUUID(), created: Date.now(), files, shares, status: 'queued', pending: [], skipped: 0 });
  }

  useEffect(() => {
    if (!bridge || !loaded) return;
    const known = new Set(jobs.flatMap(job => job.shares));
    if (known.size) bridge.releaseShared(JSON.stringify([...known]));
    async function receive() {
      if (receiving.current || !bridge) return;
      receiving.current = true;
      try {
        const { files, ids, missing } = await readSharedScreenshots(bridge, known);
        if (files.length) await enqueue(files, ids);
        if (missing) setIntakeError('有图片未能读取，请重新选图或从相册分享。');
        if (ids.length) bridge.releaseShared(JSON.stringify(ids));
      } catch (error) { setIntakeError(message(error)); }
      finally { receiving.current = false; }
    }
    window.YouyuScreenshotsAvailable = receive;
    void receive();
    return () => { if (window.YouyuScreenshotsAvailable === receive) delete window.YouyuScreenshotsAvailable; };
  }, [bridge, jobs, loaded]);

  useEffect(() => {
    if (!ready || !loaded || !bridge || active.current) return;
    const job = jobs.findLast(item => item.status === 'queued');
    if (!job) return;
    if (!bridge.isConfigured()) { setKeyOpen(true); return; }
    const native = bridge;
    active.current = job.id;
    setRunning(job.id);
    native.setBusy(true);
    async function run(task: ScreenshotJob) {
      let savedTask = task;
      try {
        if (task.allowRetry) {
          savedTask = { ...task, allowRetry: false };
          await change(savedTask);
        }
        const existingImages = new Set(current.current.readLedger().transactions.flatMap(t => t.screenshotBatch !== task.id && t.screenshotImageHash ? [t.screenshotImageHash] : []));
        for (const previous of jobs) if (previous.id !== task.id) for (const pending of previous.pending) existingImages.add(pending.card.imageHash);
        const result = task.analysis ?? await recognizeScreenshots(native, task.files, existingImages, task.allowRetry);
        if (!task.analysis) {
          savedTask = { ...savedTask, analysis: result };
          await change(savedTask);
        }
        const anchors = task.files.map(file => dateFromScreenshotName(file.name));
        const ledger = current.current.readLedger();
        const previous = ledger.transactions.filter(t => t.screenshotBatch !== task.id);
        const backfilled = new Set(result.backfilledImages ?? []);
        const pendingRows = new Set(jobs.filter(job => job.id !== task.id).flatMap(job => job.pending.map(item => screenshotRowKey(item.card))));
        const cards = result.cards.filter(card => !backfilled.has(card.imageHash) || !pendingRows.has(screenshotRowKey(card)));
        const entries = prepareScreenshotEntries(cards, anchors, previous, task.id, today(), result.hints, result.backfilledImages);
        const dismissed = new Set(task.dismissed ?? []);
        if (entries.accepted.length) await current.current.updateLedger(latest => {
          if (latest !== ledger) throw Error('识别期间账本已更新，请重试以重新查重');
          const existingIds = new Set(latest.transactions.map(t => t.id));
          const fresh = entries.accepted.filter(t => !existingIds.has(t.id) && !dismissed.has(t.id) && !confirmedDuplicate(latest.transactions, t));
          return fresh.length ? { ...latest, transactions: [...fresh, ...latest.transactions] } : latest;
        });
        const ownEntries = current.current.readLedger().transactions.filter(t => t.screenshotBatch === task.id);
        const posted = new Set(ownEntries.map(entry => entry.id));
        const pendingById = new Map((backfilled.size ? [...task.pending, ...entries.pending] : entries.pending).map(entry => [entry.id, entry]));
        const pending = [...pendingById.values()].filter(entry => !posted.has(entry.id) && !dismissed.has(entry.id));
        const problems = result.problems ?? [];
        const duplicates = entries.duplicates + (result.duplicateImages ?? 0);
        const completed: ScreenshotJob = {
          ...savedTask, analysis: undefined, allowRetry: false, status: problems.length ? 'failed' : 'done',
          files: pending.length || problems.length ? task.files : [], pending, skipped: result.skipped + entries.skipped, duplicates,
          timeMatches: entries.timeMatches,
          error: problems.length ? [...new Set(problems.map(item => item.message))].join(' ') : undefined,
          uncertain: problems.some(item => item.uncertain),
          transferBackfill: problems.some(item => item.transferBackfill),
          recognizesTransferBackfill: savedTask.recognizesTransferBackfill || !!result.transferRevision,
        };
        await change(completed);
        const summary = `已记 ${ownEntries.length} 笔${pending.length ? ` · ${pending.length} 笔待核对` : ''}${problems.length ? ` · ${problems.length} 个分段待继续` : ''}`;
        if (document.hidden) native.announce(summary);
        else if (current.current.autoShow && !current.current.opened) setOpened(task.id);
        const notify = problems.length ? toast.warning : toast.success;
        notify(summary, {
          action: { label: '查看', onClick: () => setOpened(task.id) },
          cancel: !problems.length && ownEntries.length ? { label: '撤销', onClick: () => { void undo(completed).catch(error => toast.error(message(error))); } } : undefined,
          duration: 9000,
        });
      } catch (error) {
        const detail = message(error);
        try { await change({ ...savedTask, status: 'failed', error: detail }); }
        catch {
          setJobs(previous => previous.map(item => item.id === task.id ? { ...item, status: 'failed', error: detail } : item));
        }
        if (!document.hidden && current.current.autoShow && !current.current.opened) setOpened(task.id);
        toast.error(detail);
      } finally {
        active.current = '';
        native.setBusy(false);
        setRunning('');
      }
    }
    void run(job);
  }, [bridge, jobs, loaded, ready, running]);

  function perform(action: () => Promise<void>) {
    setWorking(true);
    void action().catch(error => toast.error(message(error))).finally(() => setWorking(false));
  }

  function saveKey(event: FormEvent) {
    event.preventDefault();
    setKeyError('');
    const error = bridge?.saveKey(key.trim());
    if (error) { setKeyError(error); return; }
    setKey('');
    setKeyOpen(false);
    setJobs(previous => [...previous]);
  }

  const job = jobs.find(item => item.id === opened);
  const draft = job?.pending.find(item => item.id === selected);
  const entries = job ? readLedger().transactions.filter(t => t.screenshotBatch === job.id) : [];
  const visibleJobs = jobs.filter(item => item.status !== 'undone');
  const latest = visibleJobs[0];
  const pending = visibleJobs.reduce((sum, item) => sum + item.pending.length, 0);
  const failed = visibleJobs.filter(item => item.status === 'failed').length;
  const latestCount = latest ? readLedger().transactions.filter(entry => entry.screenshotBatch === latest.id).length : 0;
  const uncertain = job?.pending.filter(item => item.match).length ?? 0;
  const needsRetryApproval = !!job && (job.uncertain ?? /结果未知|结果不完整|等待超时/.test(job.error ?? ''));
  const oldJobCanBackfill = job?.status === 'done' && !!job.files.length && !job.recognizesTransferBackfill;
  const reviewingBackfill = !!job?.transferBackfill || oldJobCanBackfill;
  const transactions = readLedger().transactions;
  const timeMatches = (job?.timeMatches ?? []).flatMap(match => {
    const record = transactions.find(entry => entry.id === match.id);
    return record ? [{ ...match, record }] : [];
  });
  const postedPairs = useMemo(() => postedDuplicatePairs(transactions), [transactions]);

  function retry(allowRetry: boolean) {
    if (!job) return;
    setConfirmRetry(false);
    perform(() => change({ ...job, status: 'queued', error: undefined, uncertain: false, allowRetry, analysis: job.analysis?.problems?.length ? undefined : job.analysis }));
  }

  async function keepPosted(item: Transaction, other: Transaction) {
    let removed: Transaction | undefined;
    let position = 0;
    await updateLedger(ledger => {
      const entries = ledger.transactions;
      position = entries.findIndex(entry => entry.id === other.id);
      if (position < 0 || !entries.some(entry => entry.id === item.id)) return ledger;
      removed = entries[position];
      return { ...ledger, transactions: entries.filter(entry => entry.id !== other.id) };
    });
    const entry = removed;
    if (entry) toast.success('已保留选中的流水', { action: { label: '撤销', onClick: () => {
      void current.current.updateLedger(ledger => {
        if (ledger.transactions.some(existing => existing.id === entry.id)) return ledger;
        const entries = [...ledger.transactions];
        entries.splice(position, 0, entry);
        return { ...ledger, transactions: entries };
      }).catch(error => toast.error(message(error)));
    } } });
  }

  async function dismissPending(predicate: (item: ScreenshotCandidate) => boolean) {
    if (!job) return;
    const removed = job.pending.filter(predicate);
    const remaining = job.pending.filter(item => !predicate(item));
    await change({ ...job, pending: remaining, files: remaining.length || job.status === 'failed' ? job.files : [], dismissed: [...new Set([...(job.dismissed ?? []), ...removed.map(item => item.id)])] });
    setSelected(null);
  }

  async function resolveDraft(entry?: Transaction) {
    if (!job || !draft) return;
    if (entry) {
      let written = false;
      await updateLedger(ledger => {
        if (confirmedDuplicate(ledger.transactions, entry)) return ledger;
        written = true;
        return { ...ledger, transactions: [entry, ...ledger.transactions] };
      });
      if (!written) toast.info('这笔交易已在账本里，已跳过');
    }
    await dismissPending(item => item.id === draft.id);
  }

  return <>
    <input ref={picker} hidden type="file" aria-label="选择支付截图" accept="image/png,image/jpeg,image/webp" multiple onChange={event => {
      const files = Array.from(event.target.files ?? []);
      event.target.value = '';
      if (files.length) void enqueue(files).catch(error => setIntakeError(message(error)));
    }}/>
    {visible && <section className="screenshot-entry" aria-label="截图记账">
      <button className="screenshot-start" type="button" disabled={!loaded || !ready} onClick={() => { setIntakeError(''); if (bridge?.openPicker) bridge.openPicker(); else picker.current?.click(); }}>
        <span className="screenshot-icon">{running ? <LoaderCircle size={21} className="screenshot-spinner"/> : <Camera size={21}/>}</span>
        <span><strong>{running ? '正在识别截图' : '截图记账'}</strong><small>{running ? '可以先去做别的' : '选图后自动记入流水'}</small></span>
      </button>
      {(latest || postedPairs.length > 0) && <button className="screenshot-history" type="button" aria-label="截图导入记录" onClick={() => { setOpened('history'); setSelected(null); }}>
        {pending ? `${pending} 笔待核对` : failed ? `${failed} 批待继续` : latestCount ? `已记 ${latestCount} 笔` : '导入记录'}<ChevronRight size={15}/>
      </button>}
    </section>}
    {visible && intakeError && <p className="form-error" role="alert">{intakeError}</p>}
    <Dialog open={keyOpen} onOpenChange={setKeyOpen}>
      <DialogContent className="app-dialog screenshot-dialog"><DialogHeader><DialogTitle>启用截图识别</DialogTitle><DialogDescription>选中的截图会通过网络交给 DeepSeek 识别，账本仍保存在本机。</DialogDescription></DialogHeader>
        <form className="form-stack" onSubmit={saveKey}><label>DeepSeek API Key<input autoComplete="off" type="password" value={key} onChange={event => setKey(event.target.value)} required/></label>
          {keyError && <p className="form-error" role="alert">{keyError}</p>}
          <button className="btn btn-primary" type="submit">保存并继续</button>
        </form>
      </DialogContent>
    </Dialog>
    <Dialog open={opened !== null} onOpenChange={open => { if (!open && !working) { setOpened(null); setSelected(null); setConfirmRetry(false); } }}>
      <DialogContent className="app-dialog screenshot-dialog"><DialogHeader>
        <DialogTitle>{draft ? '核对这笔流水' : job ? '截图导入结果' : opened === 'cleanup' ? '核对已记的重复流水' : '截图导入记录'}</DialogTitle>
        <DialogDescription>{draft?.issue || (job ? `${entries.length} 笔已入账 · ${job.pending.length} 笔待核对` : opened === 'cleanup' ? '核对日期、金额和归属账户，再选要保留的一笔。' : '查看本次识别、待核对流水或撤销记录。')}</DialogDescription>
      </DialogHeader>
      {draft && job ? <ReviewCard key={draft.id} draft={draft} file={job.files[draft.card.image]} busy={working} transactions={transactions}
        onSave={entry => perform(() => resolveDraft(entry))} onSkip={() => perform(() => resolveDraft())} onBack={() => setSelected(null)}/>
      : job ? <div className="screenshot-results">
        {job.error && <p className="form-error" role="alert">{job.error}</p>}
        {confirmRetry && <div className="screenshot-duplicate-note"><strong>{reviewingBackfill ? '补识别旧账单跳过的行' : '重新请求未返回的分段'}</strong><span>{reviewingBackfill ? '只发送旧版没有读出的行，已识别的流水会复用。本次补识别可能产生少量 API 费用。' : '之前已返回的结果会复用。少数分段可能已计费，继续请求这些分段可能再产生费用。'}</span><div className="screenshot-actions"><button type="button" className="btn btn-white" onClick={() => setConfirmRetry(false)}>取消</button><button type="button" className="btn btn-primary" disabled={working} onClick={() => retry(true)}>确认继续</button></div></div>}
        {job.status === 'queued' && <p>{running === job.id ? '正在识别，请稍候。' : '等待识别。'}</p>}
        {job.status === 'done' && entries.length === 0 && job.pending.length === 0 && <p className="form-help">这批图片没有新增流水。已导入过的截图、账单汇总和待扣款会跳过。</p>}
        {job.duplicates ? <p className="form-help">已跳过 {job.duplicates} 个重复项</p> : null}
        {timeMatches.length > 0 && <details className="screenshot-matches">
          <summary>查看按时间匹配的 {timeMatches.length} 笔</summary>
          <p className="form-help">日期、对方、金额、收支方向和渠道均一致，已保留原记录。</p>
          {timeMatches.map(({ id, clock, notification, record }) => <div key={id} className="screenshot-row">
            <span><strong>{record.title}</strong>
              <small>{record.date} · 本次{notification ? '通知' : ''} {clock} · 已有 {clockLabel(record)}</small>
            </span>
            <span>{record.kind === 'expense' ? '−' : '+'}¥{money(record.amount)}</span>
          </div>)}
        </details>}
        {job.skipped > (job.duplicates ?? 0) && <p className="form-help">已跳过 {job.skipped - (job.duplicates ?? 0)} 项非交易内容</p>}
        {uncertain > 0 && <div className="screenshot-duplicate-note"><span>{uncertain} 笔疑似重复，暂未入账</span><button className="text-button" type="button" disabled={working || job.status === 'queued'} onClick={() => perform(() => dismissPending(item => !!item.match))}>跳过这些待核对项</button></div>}
        {job.pending.map(item => <button className="screenshot-row" key={item.id} disabled={working || job.status === 'queued'} type="button" onClick={() => setSelected(item.id)}>
          <span><strong>{item.entry.title || `账单第 ${item.card.unreadSlot} 行`}</strong><small>{item.issue}</small></span><span>{item.entry.amount ? `¥${money(item.entry.amount)}` : '金额待确认'}<ChevronRight size={16}/></span>
        </button>)}
        {entries.map(entry => <div className="screenshot-row" key={entry.id}><span><strong>{entry.title}</strong><small>{entry.date} {clockLabel(entry)} · {entry.category}</small></span><span>{entry.kind === 'expense' ? '−' : '+'}¥{money(entry.amount)}</span></div>)}
        <div className="screenshot-actions">
          <button className="btn btn-white" type="button" onClick={() => { setOpened('history'); setConfirmRetry(false); }}>返回</button>
          {entries.length > 0 && <button className="btn btn-primary" type="button" onClick={() => { setOpened(null); showTransactions(entries[0].date.slice(0, 7)); }}>查看流水</button>}
          {job.status === 'failed' && !confirmRetry && <button className="btn btn-primary" type="button" disabled={working} onClick={() => needsRetryApproval ? setConfirmRetry(true) : retry(false)}>{job.transferBackfill ? '补识别转账' : '继续识别'}</button>}
          {oldJobCanBackfill && !confirmRetry && <button className="btn btn-primary" type="button" disabled={working} onClick={() => setConfirmRetry(true)}>补识别转账</button>}
          {job.status === 'failed' && entries.length === 0 && job.pending.length === 0 && <button className="btn btn-white" type="button" disabled={working} onClick={() => perform(async () => { await removeScreenshotJob(job.id); setJobs(previous => previous.filter(item => item.id !== job.id)); setOpened('history'); setConfirmRetry(false); })}>移除任务</button>}
          {job.status !== 'queued' && (entries.length > 0 || job.pending.length > 0) && <button className="btn btn-white" type="button" disabled={working} onClick={() => perform(() => undo(job))}>撤销整批</button>}
        </div>
      </div> : opened === 'cleanup' ? <div className="screenshot-results">
        {postedPairs.length === 0 && <p>当前没有找到已入账的疑似重复流水。</p>}
        {postedPairs.map(pair => <div className="screenshot-duplicate-note" key={pair.map(item => item.id).join(':')}>
          {pair.map((item, index) => <div className="screenshot-row" key={item.id}><span><strong>{item.title} · ¥{money(item.amount)}</strong><small>{item.date} {clockLabel(item)} · {BUCKETS.find(bucket => bucket.id === item.bucket)?.name}</small></span><button className="btn btn-white" type="button" disabled={working} onClick={() => perform(() => keepPosted(item, pair[1 - index]))}>保留这笔</button></div>)}
        </div>)}
        <button className="btn btn-white" type="button" onClick={() => setOpened('history')}>返回</button>
      </div> : <div className="screenshot-results">
        {postedPairs.length > 0 && <button className="btn btn-white" type="button" onClick={() => setOpened('cleanup')}>核对已记的 {postedPairs.length} 组疑似重复</button>}
        {visibleJobs.length === 0 && <p>还没有截图导入记录。</p>}
        {visibleJobs.map(item => <button className="screenshot-row" key={item.id} type="button" onClick={() => setOpened(item.id)}>
          <span><strong>{new Date(item.created).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</strong>
            <small>{item.status === 'failed' ? '识别未完成' : item.status === 'queued' ? '等待识别' : `已记 ${readLedger().transactions.filter(t => t.screenshotBatch === item.id).length} 笔`}</small></span>
          <span>{item.pending.length > 0 ? `${item.pending.length} 笔待核对` : ''}<ChevronRight size={16}/></span>
        </button>)}
        <button className="text-button" type="button" onClick={() => { setOpened(null); setKeyOpen(true); }}>设置识别 Key</button>
      </div>}
      </DialogContent>
    </Dialog>
  </>;
}

function ReviewCard({ draft, file, busy, onSave, onSkip, onBack, transactions }: {
  transactions: Transaction[];
  draft: ScreenshotCandidate; file?: File; busy: boolean; onSave: (entry: Transaction) => void; onSkip: () => void; onBack: () => void;
}) {
  const [preview, setPreview] = useState('');
  const [kind, setKind] = useState(draft.entry.kind ?? '');
  const [category, setCategory] = useState(draft.entry.category || '其他');
  const [bucket, setBucket] = useState(draft.entry.bucket || 'living');
  const [error, setError] = useState('');
  const [warning, setWarning] = useState('');
  const categories = kind === 'income' ? incomeCategories : expenseCategories;

  useEffect(() => {
    if (!file) return;
    let url = '';
    let cancelled = false;
    void previewScreenshotCard(file, draft.card).then(blob => {
      if (cancelled) return;
      url = URL.createObjectURL(blob);
      setPreview(url);
    }).catch(() => { if (!cancelled) setPreview(''); });
    return () => { cancelled = true; if (url) URL.revokeObjectURL(url); };
  }, [draft.card, file]);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError('');
    try {
      const fields = new FormData(event.currentTarget);
      const date = String(fields.get('date'));
      if (date > today()) throw Error('交易日期不能晚于今天');
      const { amount, direction } = readPaymentAmount(String(fields.get('amount')));
      if (direction && direction !== (kind === 'expense' ? 'expense' : 'income')) {
        setError('金额符号和类型不一致，请核对收支方向');
        return;
      }
      const changedKind = kind !== draft.entry.kind;
      const rawTime = String(fields.get('paymentTime') ?? '').trim();
      const corrected = paymentClock(rawTime);
      if (rawTime && !corrected) {
        setError('请按 13:20 或 13:20:05 填写时间，也可以留空');
        return;
      }
      const adjusted = corrected === draft.entry.transactionTime ? {} : {
        transactionTime: corrected, verifiedBillTime: undefined,
        timeSource: corrected ? 'transaction' : draft.entry.timeSource === 'notification' ? 'notification' : undefined,
        screenshotTime: draft.entry.timeSource === 'notification' ? draft.entry.screenshotTime : undefined,
      };
      const parsed = transactionSchema.parse({ ...draft.entry, kind, amount, date, bucket, category: kind === 'refund' ? '退款' : category,
        ...adjusted, title: fields.get('title'), ...(changedKind ? { externalId: undefined, fingerprint: undefined, refundOf: undefined } : {}) });
      const match = possibleDuplicate(transactions, parsed);
      if (match && draft.match?.id !== match.id && !warning) {
        setWarning(`已有相似记录：${match.date} ${match.title} ¥${money(match.amount)}。确认是另一笔再记入。`);
        return;
      }
      onSave(parsed);
    } catch { setError('请填写有效的金额、交易日期和收支类型'); }
  }

  return <form className="form-stack screenshot-review" onSubmit={submit} onChange={() => setWarning('')}>
    {preview && <img src={preview} alt="对应的支付截图卡片"/>}
    {draft.match && <div className="screenshot-duplicate-note"><strong>账本中已有相似流水</strong>
      <span>本次　{draft.entry.date} {clockLabel(draft.entry) || '时间未知'} · {draft.entry.title}</span>
      <span>已有　{draft.match.date} {clockLabel(draft.match) || '时间未知'} · {draft.match.title} · ¥{money(draft.match.amount)}</span>
      <span>{matchReason(draft.entry, draft.match)}</span>
    </div>}
    {!draft.match && draft.entry.timeSource === 'notification' && <small>通知时间 {draft.entry.screenshotTime}，可补充实际交易时间</small>}
    {draft.card.date && !draft.entry.date && <small><CircleAlert size={13}/>原图日期提示　{draft.card.date} {draft.card.time}</small>}
    <label>商户或说明<input name="title" defaultValue={draft.entry.title} required maxLength={100}/></label>
    <div className="screenshot-fields">
      <label>金额（元）<input name="amount" inputMode="decimal" defaultValue={draft.entry.amount ? (draft.entry.amount / 100).toFixed(2) : ''} required/></label>
      <label>交易日期<input name="date" type="date" max={today()} defaultValue={draft.entry.date} required/></label>
      <label>交易时间（选填）<input name="paymentTime" placeholder="时:分" maxLength={12} defaultValue={draft.entry.transactionTime}/></label>
      <label>类型<select value={kind} onChange={event => { setKind(event.target.value as typeof kind); setCategory('其他'); }} required><option value="">选择类型</option><option value="expense">支出</option><option value="income">收入</option><option value="refund">退款</option></select></label>
      <label>归属账户<select value={bucket} onChange={event => setBucket(event.target.value as typeof bucket)}>{BUCKETS.map(account => <option key={account.id} value={account.id}>{account.name}</option>)}</select></label>
      {kind && kind !== 'refund' && <label>分类<select value={category} onChange={event => setCategory(event.target.value)}>{categories.map(item => <option key={item.label}>{item.label}</option>)}</select></label>}
    </div>
    {warning && <p className="screenshot-duplicate-note" role="alert">{warning}</p>}
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="screenshot-actions"><button className="btn btn-white" type="button" onClick={onBack}>返回</button><button className="btn btn-white" type="button" onClick={onSkip} disabled={busy}>跳过</button><button className="btn btn-primary" type="submit" disabled={busy}>{draft.match || warning ? '这是另一笔，记入' : '记入账本'}</button></div>
  </form>;
}
