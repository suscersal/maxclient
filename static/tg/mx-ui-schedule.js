// Одна транзакция на захват задания, даже если открыты несколько окон или оба интерфейса.
let connection;
function database() {
  if (!connection)
    connection = new Promise((resolve, reject) => {
      const req = indexedDB.open('maxclient-scheduled', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('messages', { keyPath: 'id' });
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  return connection;
}

async function transaction(mode, fn) {
  const db = await database();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('messages', mode);
    const store = tx.objectStore('messages');
    let value;
    tx.oncomplete = () => resolve(value);
    tx.onabort = () => reject(tx.error);
    const req = store.getAll();
    req.onsuccess = () => {
      value = fn(req.result, store);
    };
  });
}

const channel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('mx-scheduled') : null;
let wake;
function changed() {
  channel?.postMessage('changed');
  wake?.();
}

export async function schedule({ owner, chatId, encrypted, protect }, text, time) {
  if (!owner || chatId == null || !text.trim() || !Number.isFinite(time) || time <= Date.now()) {
    throw new Error('Проверьте текст и выберите время в будущем.');
  }
  const item = {
    id: crypto.randomUUID(),
    owner: String(owner),
    chatId,
    encrypted,
    text: encrypted ? await protect(text.trim()) : text.trim(),
    time,
    state: 'waiting',
  };
  await transaction('readwrite', (_, store) => store.add(item));
  changed();
}

export function startSchedule(ready, send) {
  let timer,
    running = false,
    again = false;
  async function check() {
    clearTimeout(timer);
    if (running) {
      again = true;
      return;
    }
    running = true;
    let delay = 60000;
    try {
      const job = await transaction('readwrite', (list, store) => {
        const first = list
          .filter((j) => j.state === 'waiting' && ready(j))
          .sort((a, b) => a.time - b.time)[0];
        if (!first) return;
        delay = Math.min(delay, Math.max(first.time - Date.now(), 0));
        if (delay) return;
        first.state = 'sending';
        store.put(first);
        return first;
      });
      if (!job) return;
      if (!ready(job)) job.state = 'waiting';
      else {
        try {
          await send(job);
          job.state = 'sent';
        } catch {
          // После потери ответа автоматический повтор мог бы отправить сообщение дважды.
          job.state = 'unknown';
        }
      }
      await transaction('readwrite', (list, store) => {
        if (!list.some((item) => item.id === job.id)) return;
        if (job.state === 'sent') store.delete(job.id);
        else store.put(job);
      });
      channel?.postMessage('changed');
    } catch (error) {
      console.warn('Отложенные сообщения', error);
      delay = 60000;
    } finally {
      running = false;
      timer = setTimeout(check, again ? 0 : delay);
      again = false;
    }
  }
  wake = check;
  channel?.addEventListener('message', check);
  self.addEventListener('online', check);
  check();
  return check;
}

export async function openSchedule(context, title) {
  const { h } = await import('./mx-ui-components.js');
  const message = h('textarea', {
    rows: 3,
    required: true,
    maxlength: 4000,
    placeholder: 'Сообщение',
    'aria-label': 'Сообщение',
  });
  const date = h('input', { type: 'datetime-local', required: true, step: 1, 'aria-label': 'Дата и время' });
  const later = new Date(Date.now() + 3600000);
  date.value = new Date(later.getTime() - later.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  const list = h('div');
  const status = h('div', { role: 'status' });
  const add = h('button', { type: 'submit' }, 'Запланировать');
  const form = h('form', null, message, date, add);
  const dialog = h(
    'dialog',
    { class: 'mx-regions mx-schedule' },
    h('strong', null, 'Отложенные сообщения'),
    h('p', null, title),
    form,
    status,
    h(
      'p',
      null,
      'Текст хранится на этом устройстве. Для отправки нужен открытый клиент с подключением. Просроченные сообщения уйдут при следующем подключении.'
    ),
    list,
    h('button', { type: 'button', onclick: () => dialog.close() }, 'Закрыть')
  );
  async function refresh() {
    const jobs = await transaction('readonly', (rows) =>
      rows.filter((j) => j.owner === String(context.owner) && String(j.chatId) === String(context.chatId))
    );
    list.replaceChildren(
      ...jobs
        .sort((a, b) => a.time - b.time)
        .map((job) => {
          const waiting = job.state === 'waiting';
          return h(
            'section',
            null,
            h('strong', null, new Date(job.time).toLocaleString('ru-RU')),
            h('p', null, job.encrypted ? 'Защищённое сообщение' : job.text),
            waiting ? null : 'Проверьте отправку в чате.',
            h(
              'button',
              {
                type: 'button',
                onclick: async () => {
                  await transaction('readwrite', (rows, store) => {
                    const item = rows.find((row) => row.id === job.id);
                    if (item?.state === job.state) store.delete(job.id);
                  });
                  changed();
                  refresh();
                },
              },
              waiting ? 'Отменить' : 'Убрать из списка'
            )
          );
        })
    );
  }
  form.onsubmit = async (event) => {
    event.preventDefault();
    add.disabled = true;
    try {
      await schedule(context, message.value, new Date(date.value).getTime());
      message.value = '';
      status.textContent = 'Запланировано';
      await refresh();
    } catch (error) {
      status.textContent = error.message;
    } finally {
      add.disabled = false;
    }
  };
  document.body.append(dialog);
  dialog.showModal();
  const release = window.__mxBackLayer?.(() => dialog.close());
  channel?.addEventListener('message', refresh);
  dialog.onclose = () => {
    release?.();
    channel?.removeEventListener('message', refresh);
    dialog.remove();
  };
  refresh().catch(() => {
    status.textContent = 'Хранилище недоступно';
  });
}
