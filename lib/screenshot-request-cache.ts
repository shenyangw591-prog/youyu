type RequestRecord = { key: string; state: 'started' } | { key: string; state: 'done'; text: string };

function openCache(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('youyu-screenshot-recognition', 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore('requests', { keyPath: 'key' });
      request.result.createObjectStore('images');
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(Error('无法打开截图识别缓存'));
  });
}

async function access<T>(name: 'requests' | 'images', mode: IDBTransactionMode, action: (store: IDBObjectStore, done: (value: T) => void) => void) {
  const database = await openCache();
  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = database.transaction(name, mode, mode === 'readwrite' ? { durability: 'strict' } : undefined);
      let result: T;
      transaction.oncomplete = () => resolve(result);
      transaction.onabort = () => reject(Error('无法保存识别进度，为避免重复计费请检查本机存储'));
      action(transaction.objectStore(name), value => { result = value; });
    });
  } finally { database.close(); }
}

function reserve(key: string, allowRetry: boolean) {
  return access<RequestRecord | undefined>('requests', 'readwrite', (store, done) => {
    const request = store.get(key);
    request.onsuccess = () => {
      const existing = request.result as RequestRecord | undefined;
      if (!existing || (allowRetry && existing.state === 'started')) store.put({ key, state: 'started' } satisfies RequestRecord);
      done(existing);
    };
  });
}

export function recognitionRequests(prefix: string) {
  return access<RequestRecord[]>('requests', 'readonly', (store, done) => {
    const request = store.getAll(IDBKeyRange.bound(prefix, `${prefix}\uffff`));
    request.onsuccess = () => done(request.result);
  });
}

export async function hasUnfinishedRecognition(prefix: string) {
  return (await recognitionRequests(prefix)).some(item => item.state === 'started');
}

export function markInvalidRecognition(key: string) {
  return access('requests', 'readwrite', store => { store.put({ key, state: 'started' } satisfies RequestRecord); });
}

export function readRecognitionImage<T>(hash: string) {
  return access<T | undefined>('images', 'readonly', (store, done) => {
    const request = store.get(hash);
    request.onsuccess = () => done(request.result);
  });
}

export function keepRecognitionImage<T>(hash: string, result: T) {
  return access('images', 'readwrite', store => { store.put(result, hash); });
}

export class RecognitionRequestError extends Error {
  constructor(message: string, readonly kind: 'rejected' | 'uncertain' = 'uncertain') { super(message); }
}

const requests = new Map<string, Promise<string>>();

export function recognizeOnce(key: string, send: () => Promise<string>, allowRetry = false) {
  const pending = requests.get(key);
  if (pending) return pending;
  async function run() {
    const previous = await reserve(key, allowRetry);
    if (previous?.state === 'done') return previous.text;
    if (previous && !allowRetry) throw new RecognitionRequestError('部分识别结果未返回，需确认后再请求这些分段。');
    try {
      const text = await send();
      await access('requests', 'readwrite', store => { store.put({ key, state: 'done', text } satisfies RequestRecord); });
      return text;
    } catch (error) {
      if (error instanceof RecognitionRequestError && error.kind === 'rejected') {
        await access('requests', 'readwrite', store => { store.delete(key); });
      }
      throw error;
    }
  }
  const request = run().finally(() => { requests.delete(key); });
  requests.set(key, request);
  return request;
}
