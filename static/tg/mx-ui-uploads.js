// Один запрос за раз. Файлы живут только в памяти текущей сессии.
export function createUploadQueue(account, notify) {
  const jobs = new Map();
  const suffix = account > 1 ? '?acc=' + account : '';
  let running = false;
  let lastCid = 0;

  function report(job, state, percent = null) {
    job.state = state;
    notify({ id: job.id, name: job.name, state, percent });
  }

  async function upload(job, signal) {
    const { file, photo } = await job.prepare();
    signal.throwIfAborted();
    const body = new FormData();
    body.append('file', file, file.name);
    const id = crypto.randomUUID();
    const status = '/api/uploads/' + id + suffix;
    const cancel = () => fetch(status, { method: 'DELETE' }).catch(() => {});
    signal.addEventListener('abort', cancel, { once: true });
    let timer;
    function poll() {
      timer = setTimeout(async () => {
        try {
          const response = await fetch(status, { cache: 'no-store', signal });
          const { sent, total } = await response.json();
          if (!timer || signal.aborted) return;
          if (total) report(job, 'uploading', Math.min(99, Math.floor((100 * sent) / total)));
        } catch {
          // На старом bridge можно отправить файл без показаний прогресса.
        }
        if (timer && !signal.aborted) poll();
      }, 400);
    }
    poll();
    try {
      const url = photo ? '/api/upload-photo' : '/api/upload-file';
      const response = await fetch(url + suffix, {
        method: 'POST',
        headers: { 'X-Upload-ID': id },
        body,
        signal,
      });
      const result = await response.json();
      const token = photo ? result.photoToken : result.token;
      if (!response.ok || result.error || !token) throw new Error('Файл не загружен');
      return photo ? { _type: 'PHOTO', photoToken: token } : { _type: 'FILE', token };
    } finally {
      clearTimeout(timer);
      timer = null;
      signal.removeEventListener('abort', cancel);
    }
  }

  async function run() {
    if (running) return;
    running = true;
    try {
      for (const job of jobs.values()) {
        if (job.state !== 'queued') continue;
        const controller = new AbortController();
        job.controller = controller;
        report(job, 'uploading');
        try {
          const attachment = await upload(job, controller.signal);
          if (controller.signal.aborted) continue;
          report(job, 'sending', 100);
          await job.send(attachment, job.cid);
          jobs.delete(job.id);
          report(job, 'done');
        } catch (error) {
          if (controller.signal.aborted) continue;
          // Потеря ответа на отправку не означает, что сообщение не доставлено.
          const unknown = job.state === 'sending' && !error?.retryable;
          report(job, unknown ? 'unknown' : 'failed');
        }
      }
    } finally {
      running = false;
    }
  }

  function add(name, prepare, send, discard) {
    lastCid = Math.max(lastCid + 1, Date.now());
    const job = { id: crypto.randomUUID(), cid: lastCid, name, prepare, send, discard };
    jobs.set(job.id, job);
    report(job, 'queued');
    run();
  }

  function action(id, command) {
    const job = jobs.get(id);
    if (!job || job.state === 'sending') return;
    if (command === 'retry' && job.state === 'failed') {
      jobs.delete(id);
      jobs.set(id, job);
      report(job, 'queued');
      run();
    } else if (command === 'cancel') {
      jobs.delete(id);
      if (job.state === 'uploading') job.controller.abort();
      if (job.state !== 'unknown') job.discard?.();
      report(job, 'removed');
    }
  }

  return { add, action };
}
