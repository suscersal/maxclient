import { h } from './mx-ui-components.js';
export const THEMES = [
  { id: 'default', name: 'Стандартная', sub: 'Из настроек чатов' },
  {
    id: 'dark',
    name: 'Тёмная',
    sub: 'Тёмно-синяя',
    c: ['#4DA3FF', '#0E1621', '#17212B', '#FFFFFF', '#8E8E93', '#101921', '#182533', '#2B5278'],
  },
  {
    id: 'simple',
    name: 'Простая',
    sub: 'Светлый минимализм',
    c: ['#007aff', '#f5f7fa', '#ffffff', '#333333', '#7a7a7a', '#e2e5e9', '#ffffff', '#d9ecff'],
  },
  {
    id: 'neon',
    name: 'Неон',
    sub: 'Розовый и бирюзовый',
    c: ['#ff007f', '#0d0e15', '#15161f', '#00ffcc', '#7a90a0', '#232538', '#15161f', '#7a0040'],
  },
  {
    id: 'forest',
    name: 'Летний лес',
    sub: 'Светлая зелёная',
    c: ['#4caf50', '#f0f4f1', '#ffffff', '#2c3e2b', '#6b8065', '#d7e3d4', '#ffffff', '#dcedc8'],
  },
  {
    id: 'sepia',
    name: 'Сепия',
    sub: 'Тёплая бумажная',
    c: ['#b8860b', '#f4efe6', '#faf6ef', '#5c4b3a', '#8a7a6a', '#e0d5c8', '#faf6ef', '#ecd9b8'],
  },
  {
    id: 'space',
    name: 'Космос',
    sub: 'Глубокий синий',
    c: ['#6c8cff', '#0a0e27', '#141832', '#b8c6ff', '#7a8abf', '#2a3060', '#1a2040', '#3a52b8'],
  },
];
const wallpapers = {
  default: ['По умолчанию', ''],
  sea: ['Море', 'linear-gradient(135deg,#82d7cf,#4f8ac3)'],
  dusk: ['Сумерки', 'linear-gradient(150deg,#382969,#75416c 60%,#b26f66)'],
  fog: ['Туман', 'linear-gradient(45deg,#c8cedb,#f2ecdc)'],
  leaf: ['Листва', 'linear-gradient(145deg,#27545b,#69a677)'],
};
const slot = new URLSearchParams(location.search).get('account') || '1';
const key = (id) => 'maxclient_dialog_style:' + slot + ':' + id;
let current;
function settings(id) {
  try {
    return JSON.parse(localStorage.getItem(key(id))) || {};
  } catch {
    return {};
  }
}

export function paintChat(id) {
  current = id;
  document.getElementById('mx-dialog-theme')?.remove();
  if (id == null) return;
  const { theme, wallpaper, photo } = settings(id);
  const colors = THEMES.find((t) => t.id === theme)?.c;
  let bg = wallpapers[wallpaper]?.[1] || colors?.[1];
  if (wallpaper === 'photo' && /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(photo)) {
    bg = 'url("' + photo + '") center / cover no-repeat';
  }
  if (!colors && !bg) return;
  let rules = bg
    ? '#column-center .chat.active .bubbles, #chatDetailSection #messagesList { background:' +
      bg +
      '!important; }'
    : '';
  if (colors) {
    const [accent, , surface, text, secondary, , incoming, outgoing] = colors;
    rules += `
      #column-center .chat.active, #chatDetailSection {
        --primary-color:${accent}; --surface-color:${surface}; --primary-text-color:${text};
        --secondary-text-color:${secondary}; --message-background-color:${incoming};
        --message-out-background-color:${outgoing}; --chat-input-background:${surface};
        --tg-panel:${surface}; --tg-incoming-bubble:${incoming}; --tg-own-bubble:${outgoing};
        --tg-text:${text}; --tg-own-text:${text}; --tg-own-time:${secondary}; --tg-text-secondary:${secondary};
      }
      #column-center .chat.active .bubble:not(.service) :is(.message,.bubble-content,.time) { color:${text} !important; }
      #column-center .chat.active .bubble:not(.service,.is-out,.mx-del) .bubble-content { background-color:${incoming}!important; }
      #column-center .chat.active .bubble.is-out:not(.service,.mx-del) .bubble-content { background-color:${outgoing}!important; }
      #column-center .chat.active .bubble:not(.service) .message-tail { fill:${incoming}!important; }
      #column-center .chat.active .bubble.is-out .message-tail { fill:${outgoing}!important; }
      #column-center .chat.active .chat-input-wrapper, #column-center .chat.active .input-message-input,
      #column-center .chat.active .btn-icon { color:${text}!important; }
      #column-center .chat.active .bubble.is-out { --message-status-color:${text}; }
      #column-center .chat.active .topbar { color:${text}; background:${surface} !important; }
    `;
  }
  document.head.append(h('style', { id: 'mx-dialog-theme' }, rules));
}

export function chooseChatTheme(id) {
  const values = settings(id);
  const theme = h(
    'select',
    null,
    THEMES.map((t) => h('option', { value: t.id }, t.name))
  );
  const wall = h(
    'select',
    null,
    Object.entries(wallpapers).map(([v, [text]]) => h('option', { value: v }, text)),
    h('option', { value: 'photo' }, 'Моё фото')
  );
  theme.value = values.theme || 'default';
  wall.value = values.wallpaper || 'default';
  const file = h('input', { type: 'file', accept: 'image/*', 'aria-label': 'Фото для фона' });
  const preview = h(
    'div',
    { class: 'mx-preview-wall' },
    h('span', null, 'Привет!'),
    h('span', null, 'Как дела?')
  );
  const warning = h('p', { role: 'status' });
  const save = h('button', { type: 'button' }, 'Сохранить');
  const dialog = h(
    'dialog',
    { class: 'mx-regions mx-wall' },
    h('strong', null, 'Оформление чата'),
    h('label', null, 'Тема', theme),
    h('label', null, 'Обои', wall),
    file,
    preview,
    warning,
    h('button', { onclick: () => dialog.close() }, 'Отмена'),
    save
  );
  function show() {
    file.hidden = wall.value !== 'photo';
    const c = THEMES.find((t) => t.id === theme.value)?.c;
    preview.style.background =
      wall.value === 'photo' && values.photo
        ? 'url("' + values.photo + '") center/cover'
        : wallpapers[wall.value]?.[1] || c?.[1] || '#bfd3de';
    preview.style.color = c?.[3] || '#222';
    preview.firstChild.style.background = c?.[6] || '#fff';
    preview.lastChild.style.background = c?.[7] || '#d5efcb';
  }
  theme.onchange = wall.onchange = show;
  file.onchange = async () => {
    if (!file.files[0]) return;
    save.disabled = true;
    const url = URL.createObjectURL(file.files[0]);
    try {
      const image = new Image();
      image.src = url;
      await image.decode();
      const scale = Math.min(1, 1080 / Math.max(image.width, image.height));
      const canvas = h('canvas', {
        width: Math.round(image.width * scale),
        height: Math.round(image.height * scale),
      });
      canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
      values.photo = canvas.toDataURL('image/jpeg', 0.78);
      warning.textContent = '';
      show();
    } catch {
      warning.textContent = 'Не удалось прочитать фото';
    } finally {
      save.disabled = false;
      URL.revokeObjectURL(url);
    }
  };
  save.onclick = () => {
    if (wall.value === 'photo' && !values.photo) {
      warning.textContent = 'Выберите фото';
      return;
    }
    try {
      if (theme.value === 'default' && wall.value === 'default') localStorage.removeItem(key(id));
      else
        localStorage.setItem(
          key(id),
          JSON.stringify({
            theme: theme.value,
            wallpaper: wall.value,
            photo: wall.value === 'photo' ? values.photo : undefined,
          })
        );
    } catch {
      warning.textContent = 'Не удалось сохранить. Проверьте свободное место.';
      return;
    }
    if (String(current) === String(id)) paintChat(id);
    dialog.close();
  };
  show();
  document.body.append(dialog);
  dialog.showModal();
  const release = window.__mxBackLayer?.(() => dialog.close());
  dialog.onclose = () => {
    release?.();
    dialog.remove();
  };
}
