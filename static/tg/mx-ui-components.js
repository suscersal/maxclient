function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  if (attrs)
    Object.keys(attrs).forEach(function (k) {
      var v = attrs[k];
      if (v == null || v === false) return;
      if (k === 'class') el.className = v;
      else if (k === 'style') el.style.cssText = v;
      else if (k === 'html') el.innerHTML = v;
      else if (k.slice(0, 2) === 'on' && typeof v === 'function') el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : v);
    });
  el.append(...children.flat(Infinity).filter((child) => child != null && child !== false));
  return el;
}

function imgUrl(u) {
  return u ? '/img?url=' + encodeURIComponent(u) : '';
}
function hashColor(s) {
  var n = 0,
    i;
  for (i = 0; i < s.length; i++) n = (n * 31 + s.charCodeAt(i)) >>> 0;
  var hue = n % 360;
  return 'linear-gradient(160deg,hsl(' + hue + ',55%,42%),hsl(' + ((hue + 40) % 360) + ',60%,28%))';
}
async function jget(url, options) {
  const response = await fetch(url, options);
  const data = await response.json().catch(() => ({}));
  if (!response.ok && !data?.ok && !data?.success) throw new Error(data?.error || 'HTTP ' + response.status);
  return data;
}
function jpost(url, body) {
  return jget(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
}

/* иконки */
var P = {
  back: '<path d="M19 12H5M11 6l-6 6 6 6"/>',
  chev: '<path d="M9 6l6 6-6 6"/>',
  more: '<circle cx="12" cy="5" r="1.4"/><circle cx="12" cy="12" r="1.4"/><circle cx="12" cy="19" r="1.4"/>',
  chat: '<path d="M4 6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H9l-5 4z"/>',
  bell: '<path d="M6 16v-5a6 6 0 0 1 12 0v5l1.6 2H4.4z"/><path d="M10 21h4"/>',
  phone:
    '<path d="M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v3a2 2 0 0 1-2 2A15 15 0 0 1 3 6a2 2 0 0 1 2-2z"/>',
  userplus:
    '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0"/><path d="M19 8v6M16 11h6"/>',
  idcard:
    '<rect x="3" y="5" width="18" height="14" rx="2.5"/><circle cx="9" cy="11" r="2"/><path d="M6 16c.6-1.6 1.8-2.3 3-2.3s2.4.7 3 2.3M14.5 10h4M14.5 13.5h3"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v6"/><circle cx="12" cy="7.6" r=".6"/>',
  copy: '<rect x="8" y="8" width="12" height="12" rx="2.5"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>',
  plus: '<circle cx="12" cy="12" r="9"/><path d="M12 8v8M8 12h8"/>',
  minus: '<circle cx="12" cy="12" r="9"/><path d="M8 12h8"/>',
  eye: '<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
  eyeoff:
    '<path d="M3 3l18 18"/><path d="M10.6 6.1A9.6 9.6 0 0 1 12 6c6.4 0 10 6 10 6a17 17 0 0 1-3.2 3.9M6.5 7.6A17 17 0 0 0 2 12s3.6 6 10 6a9.7 9.7 0 0 0 4.2-.9"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/>',
  db: '<ellipse cx="12" cy="6" rx="7.5" ry="3"/><path d="M4.5 6v6c0 1.7 3.4 3 7.5 3s7.5-1.3 7.5-3V6M4.5 12v6c0 1.7 3.4 3 7.5 3s7.5-1.3 7.5-3v-6"/>',
  device: '<rect x="7" y="2.5" width="10" height="19" rx="2.5"/><path d="M11 18.5h2"/>',
  shield:
    '<path d="M12 3l7.5 3v5.5c0 4.6-3.1 8.2-7.5 9.5-4.4-1.3-7.5-4.9-7.5-9.5V6z"/><path d="M9 12l2.2 2.2L15.5 10"/>',
  image:
    '<rect x="3" y="4" width="18" height="16" rx="2.5"/><circle cx="9" cy="10" r="1.6"/><path d="M4 18l5-5 4 4 3-3 4 4"/>',
  bug: '<rect x="8" y="7" width="8" height="12" rx="4"/><path d="M12 7V4M8 12H4M16 12h4M8 17l-3 2M16 17l3 2M9 5l-1.5-1.5M15 5l1.5-1.5"/>',
  share:
    '<circle cx="6" cy="12" r="2.5"/><circle cx="17" cy="6" r="2.5"/><circle cx="17" cy="18" r="2.5"/><path d="M8.2 10.8l6.6-3.6M8.2 13.2l6.6 3.6"/>',
  link: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3A4 4 0 0 0 11 18.7l1-1"/>',
  gift: '<rect x="3.5" y="9" width="17" height="11" rx="2"/><path d="M3 9h18v3H3zM12 9v11M12 9c-2.5 0-4.5-.6-4.5-2.4S9 4.2 12 9zM12 9c2.5 0 4.5-.6 4.5-2.4S15 4.2 12 9z"/>',
  bot: '<rect x="4" y="8" width="16" height="11" rx="3"/><path d="M12 8V4.5M8.5 13.5h.01M15.5 13.5h.01M9 16.5h6"/><circle cx="12" cy="4" r="1"/>',
  edit: '<path d="M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16z"/><path d="M13.5 6.5l4 4"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7"/>',
  trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3"/>',
  refresh: '<path d="M20 11a8 8 0 0 0-14.5-4.5L4 8M4 4v4h4M4 13a8 8 0 0 0 14.5 4.5L20 16M20 20v-4h-4"/>',
  globe:
    '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.6 3.8 5.6 3.8 9S14.500 18.400 12 21c-2.500-2.600-3.800-5.600-3.800-9S9.500 5.600 12 3z"/>',
  mute: '<path d="M6 16v-5a6 6 0 0 1 9-5.2M18 11v5l1.6 2H5M10 21h4M3 3l18 18"/>',
  classic: '<rect x="3" y="4" width="18" height="14" rx="2.5"/><path d="M8 21h8M12 18v3"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
  gear: '<circle cx="12" cy="12" r="3"/><path d="M12 2.8l1.6 2.3 2.7-.6.9 2.6 2.6.9-.6 2.7L21.5 12l-2.3 1.6.6 2.7-2.6.9-.9 2.6-2.7-.6L12 21.2l-1.6-2.3-2.7.6-.9-2.6-2.6-.9.6-2.7L2.5 12l2.3-1.6-.6-2.7 2.6-.9.9-2.6 2.7.6z"/>',
  lock: '<rect x="5" y="10.5" width="14" height="10" rx="2.5"/><path d="M8 10.5V8a4 4 0 0 1 8 0v2.5"/>',
};
function icon(n, size) {
  var s = size || 24;
  return h('span', {
    class: 'mxu-ic',
    'aria-hidden': 'true',
    html:
      '<svg viewBox="0 0 24 24" width="' +
      s +
      '" height="' +
      s +
      '" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' +
      (P[n] || '') +
      '</svg>',
  });
}

var toastEl = null,
  toastT = 0;
function toast(msg) {
  if (!toastEl) {
    toastEl = h('div', { class: 'mxu-toast', role: 'status' });
    document.body.appendChild(toastEl);
  }
  toastEl.textContent = msg;
  toastEl.classList.add('on');
  clearTimeout(toastT);
  toastT = setTimeout(function () {
    toastEl.classList.remove('on');
  }, 2200);
}
function copy(text, what) {
  function done() {
    toast((what || 'Значение') + ' скопировано');
  }
  try {
    navigator.clipboard.writeText(String(text)).then(done, fallback);
  } catch (e) {
    fallback();
  }
  function fallback() {
    var t = h('textarea', { style: 'position:fixed;opacity:0' });
    t.value = String(text);
    document.body.appendChild(t);
    t.select();
    try {
      if (document.execCommand('copy')) done();
      else toast('Не удалось скопировать');
    } catch (e) {
      toast('Не удалось скопировать');
    }
    t.remove();
  }
}
function errBox(e) {
  return h('div', { class: 'mxu-err' }, '⚠️ ' + ((e && e.message) || e));
}

/* компоненты */
function card(...children) {
  return h('div', { class: 'mxu-card' }, ...children);
}
function sec(t) {
  return h('div', { class: 'mxu-sec' }, t);
}
function hint(t) {
  return h('div', { class: 'mxu-hint' }, t);
}
function row(o) {
  const tag = o.toggle ? 'label' : o.onclick ? 'button' : 'div';
  const classes = ['mxu-row'];
  if (o.icon) classes.push('ic');
  if (o.onclick || o.toggle) classes.push('click');
  if (o.danger) classes.push('danger');
  if (o.sel) classes.push('sel');
  return h(
    tag,
    {
      class: classes.join(' '),
      type: o.onclick ? 'button' : null,
      onclick: o.onclick,
      'aria-pressed': o.radio ? String(!!o.sel) : null,
    },
    o.icon && icon(o.icon),
    o.radio && h('span', { class: 'mxu-radio' }),
    h(
      'span',
      { class: 'mxu-grow' },
      h('span', { class: 'mxu-t' }, o.title),
      o.sub && h('span', { class: 'mxu-s' }, o.sub)
    ),
    o.value != null && h('span', { class: 'mxu-v' }, o.value),
    o.toggle &&
      h('input', {
        class: 'mxu-sw',
        type: 'checkbox',
        role: 'switch',
        checked: !!o.toggle.on,
        onchange: (event) => o.toggle.onchange(event.target.checked),
      }),
    o.chev && icon('chev', 20)
  );
}

function infoRow(label, value, { copy: canCopy } = {}) {
  const content = h(
    'span',
    { class: 'mxu-grow' },
    h('span', { class: 'mxu-l' }, label),
    h('span', { class: 'mxu-val' }, value)
  );
  if (!canCopy) return h('div', { class: 'mxu-row mxu-info' }, content);
  return h(
    'button',
    { type: 'button', class: 'mxu-row mxu-info click', onclick: () => copy(value, label) },
    content,
    icon('copy', 22)
  );
}

function field(label, input) {
  return h('label', { class: 'mxu-field' }, h('span', null, label), input);
}
function btn(text, cls, cb, ic) {
  return h(
    'button',
    { class: 'mxu-btn' + (cls ? ' ' + cls : ''), onclick: cb },
    ic ? icon(ic, 20) : null,
    text
  );
}

function avatar(photo, title, size) {
  var el = h(
    'div',
    {
      class: 'mxu-ava',
      style:
        'background:' + hashColor(title || '?') + (size ? ';width:' + size + 'px;height:' + size + 'px' : ''),
    },
    (title || '?').trim().charAt(0).toUpperCase()
  );
  if (photo) {
    const image = h('img', { alt: '', src: imgUrl(photo) });
    image.onerror = () => image.remove();
    el.append(image);
  }
  return el;
}

function fmtSize(n) {
  n = Math.max(0, Number(n) || 0);
  if (n < 1024) return n + ' Б';
  if (n < 1048576) return (n / 1024).toFixed(1) + ' КБ';
  if (n < 1073741824) return (n / 1048576).toFixed(1) + ' МБ';
  return (n / 1073741824).toFixed(2) + ' ГБ';
}
const dateFormat = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'medium', timeStyle: 'short' });
function fmtDate(ms) {
  const date = new Date(ms);
  return ms && Number.isFinite(date.getTime()) ? dateFormat.format(date) : '';
}

function lsGet(k, d) {
  try {
    var v = localStorage.getItem(k);
    return v == null ? d : v;
  } catch (e) {
    return d;
  }
}
function lsSet(k, v) {
  try {
    localStorage.setItem(k, v);
  } catch (e) {}
}

function flag(key, def) {
  return lsGet(key, def ? '1' : '0') === '1';
}
function preference(key, title, { sub, icon = 'bug', enabled = false, restart = false } = {}) {
  return row({
    icon,
    title,
    sub,
    toggle: {
      on: flag(key, enabled),
      onchange(value) {
        lsSet(key, value ? '1' : '0');
        if (restart) toast('Применится после перезапуска');
      },
    },
  });
}

export {
  avatar,
  btn,
  card,
  copy,
  errBox,
  field,
  flag,
  fmtDate,
  fmtSize,
  h,
  hashColor,
  hint,
  icon,
  imgUrl,
  infoRow,
  jget,
  jpost,
  lsGet,
  lsSet,
  preference,
  row,
  sec,
  toast,
};
