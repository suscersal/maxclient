import { saveAndroidBlob } from './mx-ui-download.js';
import { h } from './mx-ui-components.js';

const running = new Set();

export async function exportChat(chatId, notify) {
  if (running.has(chatId)) return notify('Архив уже готовится');
  if (
    !confirm(
      'Сохранить доступную историю с фото и видео в ZIP? Архив не защищён паролем. Защищённые сообщения останутся в чате.'
    )
  )
    return;
  running.add(chatId);
  notify('Готовим архив переписки…');
  try {
    const account = Number(new URLSearchParams(location.search).get('account')) || 1;
    const response = await fetch('/api/export-chat?acc=' + account, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chatId }),
    });
    if (!response.ok) throw new Error((await response.json()).error || 'Экспорт недоступен');
    const blob = await response.blob();
    if (blob.type !== 'application/zip') throw new Error('Сервер не вернул архив');
    const name = 'max-chat-' + chatId + '.zip';
    if (window.AndroidDownload) {
      await saveAndroidBlob(blob, name);
    } else {
      const url = URL.createObjectURL(blob);
      try {
        const link = h('a', { href: url, download: name });
        document.body.append(link);
        link.click();
        link.remove();
      } finally {
        setTimeout(() => URL.revokeObjectURL(url), 60000);
      }
    }
    const missing = Number(response.headers.get('X-Missing-Attachments'));
    notify(
      missing
        ? 'Архив готов. Недоступных вложений — ' + missing
        : 'Архив готов. Откройте index.html после распаковки.'
    );
  } catch (error) {
    notify(error.message || 'Не удалось сохранить архив');
  } finally {
    running.delete(chatId);
  }
}
