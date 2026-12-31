import { paintChat } from './mx-ui-chat-theme.js';
import { h, icon, jpost, lsGet, toast } from './mx-ui-components.js';
import { rpc } from './mx-ui-rpc.js';
import { closeAll, open, press, root } from './mx-ui-navigation.js';

/* удалённые сообщения — красным (воркер дописывает «🗑 Удалено») */
(function () {
  var pend = false;
  function scan() {
    pend = false;
    document.querySelectorAll('.bubble:not(.mx-del) .message').forEach(function (m) {
      /* эмодзи в Web K — картинка без текста, поэтому «🗑» в textContent нет: ищем ещё и слово «Удалено» в курсиве */
      var hit = m.textContent.indexOf('🗑 Удалено') !== -1;
      if (!hit) {
        var it = m.querySelectorAll('i');
        for (var k = 0; k < it.length; k++) {
          if (/(^|\s)Удалено$/.test(it[k].textContent.trim())) {
            hit = true;
            break;
          }
        }
      }
      if (hit) {
        var b = m.closest('.bubble');
        if (b) b.classList.add('mx-del');
      }
    });
  }
  new MutationObserver(function () {
    if (!pend) {
      pend = true;
      requestAnimationFrame(scan);
    }
  }).observe(document.documentElement, { childList: true, subtree: true, characterData: true });
})();

/* призрак и E2E из меню чата */
var GH_KEY = 'maxclient_ghost_read';
function ghMap() {
  try {
    return JSON.parse(localStorage.getItem(GH_KEY) || '{}') || {};
  } catch (e) {
    return {};
  }
}
function ghSync() {
  var m = ghMap();
  jpost('/api/ghost', {
    all: lsGet('maxclient_antiread', '0') === '1',
    chatIds: Object.keys(m).filter(function (k) {
      return m[k];
    }),
  }).catch(function () {});
}
ghSync();
setInterval(ghSync, 30000);
function chatIdOf(pid) {
  return rpc(pid < 0 ? 'chat' : 'contact', { id: Math.abs(pid) }).then(function (r) {
    return r && r.chatId;
  });
}
function setLabel(it, t) {
  var tx = it.querySelector('.btn-menu-item-text');
  if (tx) tx.textContent = t;
  else it.textContent = t;
}
function labelGhost(it) {
  var pid = currentPeer();
  if (pid == null) return;
  chatIdOf(pid).then(
    function (cid) {
      if (cid != null) setLabel(it, ghMap()[cid] ? 'Призрак: включён' : 'Призрак (не читать)');
    },
    function () {}
  );
}
function toggleGhost() {
  var pid = currentPeer();
  if (pid == null) return toast('Не удалось определить чат');
  chatIdOf(pid).then(
    function (cid) {
      if (cid == null) return toast('Чат ещё не создан');
      var m = ghMap();
      m[cid] = !m[cid];
      try {
        localStorage.setItem(GH_KEY, JSON.stringify(m));
      } catch (e) {}
      ghSync();
      toast(m[cid] ? 'Призрак включён: «прочитано» не отправляется' : 'Призрак выключен');
    },
    function (e) {
      toast('Ошибка: ' + e.message);
    }
  );
}
function toggleE2e() {
  var pid = currentPeer();
  if (pid == null) return toast('Не удалось определить чат');
  if (pid < 0) return toast('Шифрование работает только в личных чатах');
  function act(op, msg) {
    return rpc('e2e', { id: pid, op: op }, 30000).then(
      function () {
        toast(msg);
      },
      function (e) {
        toast('Ошибка: ' + e.message);
      }
    );
  }
  rpc('e2e', { id: pid, op: 'status' }).then(
    function (r) {
      if (!r.dialog) return toast('Шифрование работает только в личных чатах');
      if (r.status === 'active') {
        if (confirm('Выключить сквозное шифрование в этом чате?')) act('off', 'Шифрование выключено');
      } else if (r.status === 'pending') toast('Ждём подтверждения собеседника');
      else if (r.status === 'incoming') {
        if (confirm('Собеседник предлагает включить сквозное шифрование. Принять?'))
          act('accept', 'Шифрование включено');
        else if (confirm('Отклонить запрос?')) act('decline', 'Запрос отклонён');
      } else if (confirm('Включить сквозное шифрование? Собеседнику придёт запрос.'))
        act('on', 'Запрос на шифрование отправлен');
    },
    function (e) {
      toast('Ошибка: ' + e.message);
    }
  );
}

/* пункты в меню Web K */
var GLYPH_USER = String.fromCharCode(0xea57);
function currentPeer() {
  try {
    var im = window.appImManager,
      pid = im && im.chat && im.chat.peerId;
    if (pid != null && pid !== 0) return Number(pid);
  } catch (e) {}
  var m = /[#/](-?\d{3,})(?:$|[?_/])/.exec(location.hash || '');
  return m ? Number(m[1]) : null;
}
function cloneItem(proto, text, onclick) {
  var it = proto.cloneNode(true);
  it.setAttribute('data-mxu', '1');
  it.classList.remove('active', 'is-checked', 'hide');
  setLabel(it, text);
  var ic = it.querySelector('.tgico, .btn-menu-item-icon');
  if (ic) {
    ic.textContent = GLYPH_USER;
  }
  it.addEventListener('click', onclick);
  return it;
}
function txt(el) {
  var t = el.querySelector('.btn-menu-item-text');
  return ((t || el).textContent || '').replace(/[\ue000-\uf8ff]/g, '').trim();
}
function patchMenu(menu) {
  var items = Array.from(menu.querySelectorAll('.btn-menu-item'));
  if (!items.length) return;
  const labels = items.map(txt);
  if (labels.some((label) => /^(Избранное|Saved Messages)$/.test(label))) {
    menu.dataset.mxuDone = '1';
    items.forEach((item, index) => {
      if (/^(Мои истории|My Stories)$/.test(labels[index])) item.remove();
    });
    return;
  }
  const names = labels.join('|');
  if (
    /(Выбрать сообщения|Select Messages|Очистить историю|Clear History|Удалить чат|Delete Chat|Покинуть|Leave|Заблокировать|Block)/i.test(
      names
    ) &&
    /(Поиск|Search)/i.test(names)
  ) {
    menu.setAttribute('data-mxu-done', '1');
    var last = items[items.length - 1];

    var gi = cloneItem(last, 'Призрак (не читать)', toggleGhost);
    last.parentNode.insertBefore(gi, last);
    labelGhost(gi);
    last.parentNode.insertBefore(cloneItem(last, 'Шифрование (E2E)', toggleE2e), last);
  }
}

/* Тап по шапке чата / аватарке в сообщении открывает наш профиль (вместо боковой панели Web K) */
function openProfileOf(pid) {
  if (pid === 100 || pid === 0 || !isFinite(pid)) {
    if (pid === 100) open('profile');
    return pid === 100;
  }
  open('contact', pid < 0 ? { id: Math.abs(pid), group: true } : { id: pid });
  return true;
}
function peerOfHeader() {
  var av = document.querySelector('.chat-info [data-peer-id]');
  if (av && av.dataset.peerId && isFinite(Number(av.dataset.peerId))) return Number(av.dataset.peerId);
  return currentPeer();
}
document.addEventListener(
  'click',
  function (e) {
    var t = e.target;
    if (!t || !t.closest || (root && root.contains(t))) return;
    var done = false;
    if (t.closest('.chat-info') && !t.closest('button, .btn-icon, .chat-utils, a')) {
      var pid = peerOfHeader();
      if (pid != null) done = openProfileOf(pid);
    } else {
      var av = t.closest('.bubbles [data-peer-id]');
      if (
        av &&
        (av.tagName === 'AVATAR-ELEMENT' || /(^|\s)(avatar|user-avatar)(\s|$)/.test(av.className || ''))
      ) {
        var id2 = Number(av.dataset.peerId);
        if (id2 && isFinite(id2) && id2 > 0) done = openProfileOf(id2);
      }
    }
    if (done) {
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  },
  true
);

/* Нижняя панель (Чаты / Контакты / Настройки) */
(function () {
  var cur = 'chats',
    bar = null,
    btns = {};
  function visible(el) {
    return !!(el && (el.offsetParent !== null || (el.getClientRects && el.getClientRects().length)));
  } /* у position:fixed offsetParent = null */
  function sleep(ms) {
    return new Promise(function (r) {
      setTimeout(r, ms);
    });
  }
  /* вернуться на список чатов: закрыть экраны MAX и вкладки сайдбара Web K */
  function toRoot() {
    closeAll();
    var n = 0;
    return (function step() {
      var b = Array.from(
        document.querySelectorAll(
          '#column-left .sidebar-slider-item.active .sidebar-close-button, #column-left .tabs-tab.active .sidebar-close-button'
        )
      ).find(visible);
      if (!b || n++ > 4) return Promise.resolve();
      b.click();
      return sleep(260).then(step);
    })();
  }
  /* Бургер-меню Web K: пока грузятся чаты, кнопки меню может ещё не быть, а само меню открывается с анимацией — раньше ждали ровно 180 мс
     и показывали «Не удалось открыть». Теперь ждём кнопку до ~3 с и пункт меню до ~1,5 с, при неудаче пробуем ещё раз. */
  function menuClick(re) {
    var tries = 0;
    function find() {
      var items = Array.from(document.querySelectorAll('.btn-menu .btn-menu-item')).filter(visible);
      return items.find((item) => re.test(txt(item)));
    }
    function attempt() {
      var t = Array.from(
        document.querySelectorAll(
          '#column-left .sidebar-tools-button, #column-left .folders-sidebar__menu-button, #column-left .sidebar-header .btn-menu-toggle, #column-left .left-sidebar-burger .btn-menu-toggle, #column-left .sidebar-header__btn-container button'
        )
      ).find(visible);
      if (!t) {
        if (tries++ < 20) return sleep(150).then(attempt);
        try {
          console.warn(
            '[mxn] кнопка меню Web K не найдена; кандидаты: ' +
              Array.from(document.querySelectorAll('#column-left button, #column-left [class*="menu"]'))
                .slice(0, 12)
                .map(function (x) {
                  return (
                    x.tagName.toLowerCase() + '.' + String(x.className).replace(/\s+/g, '.').slice(0, 60)
                  );
                })
                .join(' | ')
          );
        } catch (e) {}
        return Promise.resolve(false);
      }
      press(t);
      var n = 0;
      return (function poll() {
        return sleep(120).then(function () {
          var it = find();
          if (it) {
            press(it);
            return true;
          }
          if (n++ < 12) return poll();
          const mnInfo =
            'в меню: ' +
            Array.from(document.querySelectorAll('.btn-menu .btn-menu-item'))
              .filter(visible)
              .map(txt)
              .filter(Boolean)
              .slice(0, 12)
              .join(', ');
          try {
            console.warn('[mxn] пункт меню не найден; ' + mnInfo);
          } catch (e) {}
          press(t); /* закрыть меню и попробовать всё заново */
          return tries++ < 2 ? sleep(300).then(attempt) : false;
        });
      })();
    }
    return attempt();
  }
  let switching = false;
  async function go(id) {
    if (switching || (cur === id && id !== 'chats')) return;
    switching = true;
    try {
      await toRoot();
      if (id === 'chats') return;
      const pattern = id === 'contacts' ? /контакт|contacts/i : /^(Настройки|Settings)/i;
      if (!(await menuClick(pattern))) toast('Не удалось открыть «' + btns[id].textContent + '»');
    } finally {
      switching = false;
      syncFs();
    }
  }
  function set(id) {
    cur = id;
    for (const [key, button] of Object.entries(btns)) {
      button.classList.toggle('on', key === id);
      button.setAttribute('aria-current', key === id ? 'page' : 'false');
    }
  }
  function mk(id, label, ic) {
    var b = h(
      'button',
      {
        type: 'button',
        'aria-label': label,
        onclick: function () {
          go(id);
        },
      },
      icon(ic, 26),
      h('span', null, label)
    );
    btns[id] = b;
    return b;
  }
  bar = h(
    'div',
    { class: 'mxn', role: 'navigation' },
    mk('chats', 'Чаты', 'chat'),
    mk('contacts', 'Контакты', 'user'),
    mk('settings', 'Настройки', 'gear')
  );
  set('chats');
  document.body.append(bar);
  /* панель не должна рисоваться поверх полноэкранных просмотрщиков Web K: истории (#stories-viewer / .stories-viewer) и медиа (.media-viewer-whole) */
  let styledPeer;
  var fsPend = false;
  function syncFs() {
    fsPend = false;
    const peer = peerOfHeader();
    if (styledPeer !== peer) {
      styledPeer = peer;
      paintChat(null);
      if (peer)
        chatIdOf(peer).then(
          (id) => {
            if (styledPeer === peer) paintChat(id);
          },
          () => {}
        );
    }
    document.querySelectorAll('.btn-menu:not([data-mxu-done])').forEach(patchMenu);
    if (!document.body) return;
    document.body.classList.toggle(
      'mx-fs',
      !!document.querySelector('#stories-viewer > *, .stories-viewer, .media-viewer-whole')
    );
    /* панель и подсветка — по тому, что реально открыто в левой колонке */
    var a = Array.from(document.querySelectorAll('#column-left .sidebar-slider-item.active')).pop();
    var tab =
      !a || a.classList.contains('item-main')
        ? 'chats'
        : a.id === 'contacts-container'
          ? 'contacts'
          : a.classList.contains('settings-container')
            ? 'settings'
            : null;
    document.body.classList.toggle('mx-sub', !tab);
    /* подарки и Premium — из Telegram, в MAX их нет: открывали посторонние окна */
    document.querySelectorAll('#column-left .settings-container .row').forEach((row) => {
      if (!/^(MAX Client Premium|Премиальный клиент MAX|Отправить подарок|Send a Gift)/.test(txt(row)))
        return;
      row.style.display = 'none';
      const section = row.closest('.sidebar-left-section-container');
      if (
        section &&
        Array.from(section.querySelectorAll('.row')).every((item) => item.style.display === 'none')
      ) {
        section.style.display = 'none';
      }
    });
    if (tab && tab !== cur) set(tab);
  }
  syncFs();
  new MutationObserver(function () {
    if (!fsPend) {
      fsPend = true;
      requestAnimationFrame(syncFs);
    }
  }).observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['class'],
  });
})();

/* Выбор нескольких сообщений: стрелка «←» в шапке чата (.topbar .sidebar-close-button, со значком непрочитанных) в Web K всегда закрывает чат
   и не смотрит на выделение. В выделении она должна его снять — как системная «Назад», которая снимает его через элемент навигации выделения
   (appNavigationController). Поэтому при включённом выделении (.chat-input.is-selecting) нажатие перехватываем и делаем history.back():
   Web K выталкивает элемент выделения и вызывает cancelSelection. Один жест даёт несколько событий — реагируем не чаще раза в 600 мс. */
(function () {
  var last = 0;
  var STARTS = {
    pointerdown: 1,
    touchstart: 1,
    mousedown: 1,
  }; /* начало жеста: только не пускаем к Web K (его обработчик на touch срабатывает по touchend) */
  function onBackBtn(e) {
    try {
      var t = e.target,
        b = t && t.closest && t.closest('.topbar .sidebar-close-button');
      if (!b || !document.querySelector('.chat-input.is-selecting')) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (STARTS[e.type]) return;
      if (Date.now() - last > 600) {
        last = Date.now();
        history.back();
      }
    } catch (x) {}
  }
  ['pointerdown', 'pointerup', 'touchstart', 'touchend', 'mousedown', 'mouseup', 'click'].forEach(
    function (n) {
      document.addEventListener(n, onBackBtn, true);
    }
  );
})();

/* Замеры запуска: смотрите строки «[start]» в отладочной консоли (Дополнительно → Отладка → «Кнопка отладочной консоли») вместе со строками «start:» / «sync:» воркера */
(function () {
  try {
    console.log('[start] mx-ui загружен через', Math.round(performance.now()), 'мс от начала навигации');
  } catch (e) {}
  var mo = new MutationObserver(function () {
    if (!document.querySelector('#column-left .chatlist-chat')) return;
    mo.disconnect();
    try {
      console.log(
        '[start] первый чат в списке через',
        Math.round(performance.now()),
        'мс от начала навигации'
      );
    } catch (e) {}
  });
  mo.observe(document.documentElement, { childList: true, subtree: true });
  setTimeout(function () {
    mo.disconnect();
  }, 120000);
})();

// Разово чистим в кеше файлов пустые аватарки: раньше шим отдавал пустой «успех», и Web K сохранял его навсегда.
(function () {
  try {
    if (localStorage.getItem('mx_avfix') === '1' || !window.caches) return;
    caches
      .open('cachedFiles')
      .then(function (c) {
        return c.keys().then(function (rs) {
          return Promise.all(
            rs
              .filter(function (r) {
                return /peerPhoto_/.test(r.url);
              })
              .map(function (r) {
                return c
                  .match(r)
                  .then(function (res) {
                    return res ? res.clone().blob() : null;
                  })
                  .then(function (b) {
                    if (b && b.size < 64) return c.delete(r);
                  });
              })
          );
        });
      })
      .then(function () {
        localStorage.setItem('mx_avfix', '1');
      })
      .catch(function () {});
  } catch (e) {}
})();

export { currentPeer, ghSync };
