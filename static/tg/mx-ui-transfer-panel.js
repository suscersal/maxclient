import { h } from './mx-ui-components.js';

const labels = {
  queued: 'В очереди',
  uploading: 'Загрузка',
  sending: 'Отправка',
  failed: 'Не отправлено',
  unknown: 'Нет подтверждения. Проверьте чат.',
};

export function uploadPanel(action) {
  const rows = new Map();
  const title = h('summary');
  const panel = h('details', { class: 'mx-uploads', open: true }, title);

  return ({ id, name, state, percent }) => {
    let row = rows.get(id);
    if (state === 'uploading' && percent != null && row?.querySelector('progress')) {
      row.querySelector('progress').value = percent;
      row.querySelector('[role=status]').textContent = labels[state] + ' · ' + percent + '%';
      return;
    }
    if (state === 'done' || state === 'removed') {
      row?.remove();
      rows.delete(id);
      if (!rows.size) panel.remove();
    } else {
      if (!row) {
        row = h('div', { class: 'mx-transfer' });
        rows.set(id, row);
        panel.append(row);
        if (!panel.isConnected) {
          panel.open = true;
          document.body.append(panel);
        }
      }
      const buttons = [];
      if (state === 'failed') {
        buttons.push(h('button', { type: 'button', onclick: () => action(id, 'retry') }, 'Повторить'));
      }
      if (state !== 'sending') {
        buttons.push(
          h(
            'button',
            { type: 'button', onclick: () => action(id, 'cancel') },
            state === 'unknown' ? 'Скрыть' : 'Отмена'
          )
        );
      }
      const status = labels[state] + (percent == null ? '' : ' · ' + percent + '%');
      row.replaceChildren(
        h(
          'div',
          { class: 'mx-transfer-info' },
          h('strong', { title: name }, name),
          h('span', { role: 'status' }, status),
          state === 'uploading' && h('progress', { max: 100, value: percent, 'aria-label': name })
        ),
        ...buttons
      );
      if (state === 'failed' || state === 'unknown') panel.open = true;
    }
    title.textContent = 'Загрузки · ' + rows.size;
  };
}
