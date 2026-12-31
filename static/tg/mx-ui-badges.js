import { rpc } from './mx-ui-rpc.js';
import { btn, copy, h, toast } from './mx-ui-components.js';
import { page } from './mx-ui-navigation.js';

/* значок поддержавших проект (реестр id → номерной значок)
   Реестр — mx-ui-supporters.json рядом с mx-ui.js (префикс mx-ui: без кеша, едет по OTA); remoteUrl в нём — необязательное обновление без релиза.
   Значок рисуется справа от имени везде, где Web K показывает .peer-title[data-peer-id] (профиль, шапка чата, имена в сообщениях, список чатов);
   нажатие на значок (кроме списка чатов, где нажатие открывает чат) открывает карточку «<Имя> поддерживает <проект>» с номером и перками. */
(function () {
  var DEFAULT = {
    project: 'MaxClient',
    badge: { title: 'Звезда', icon: 'mx-ui-badge.png' },
    donateUrl: '',
    donateText: 'Сделать пожертвование',
    remoteUrl: '',
    perks: [{ title: 'Номерной значок', text: 'Значок с вашим номером рядом с именем, его видят все.' }],
    supporters: [],
  };
  var CACHE_KEY = 'mxu-supporters-v1',
    cfg = null,
    ids = {},
    selfId = null,
    scanT = 0;

  function norm(c) {
    c = c && typeof c === 'object' ? c : {};
    var o = {};
    Object.keys(DEFAULT).forEach(function (k) {
      o[k] = c[k] != null ? c[k] : DEFAULT[k];
    });
    o.badge = Object.assign({}, DEFAULT.badge, c.badge || {});
    o.perks = Array.isArray(o.perks) ? o.perks : [];
    o.supporters = Array.isArray(o.supporters) ? o.supporters : [];
    return o;
  }
  function index() {
    ids = {};
    cfg.supporters.forEach(function (s, i) {
      if (!s || s.id == null || String(s.id).trim() === '') return;
      var k = String(s.id).trim();
      if (!ids[k]) ids[k] = { number: s.number != null ? s.number : i + 1, name: s.name || '' };
    });
  }
  function save() {
    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify({ cfg: cfg }));
    } catch (e) {}
  }
  function entryOf(peerId) {
    var k = String(peerId);
    if (k === '100' && selfId != null) k = String(selfId);
    return ids[k] || null;
  }
  function iconSrc() {
    return './' + (cfg.badge.icon || DEFAULT.badge.icon);
  }
  /* свой MAX-id приходит от воркера только после входа (op 19): при старте он ещё null, поэтому спрашиваем повторно, пока не узнаем */
  var selfBusy = 0,
    selfTry = 0;
  function getSelf() {
    if (selfId != null || selfBusy) return;
    selfBusy = 1;
    rpc('entryApps', {}, 8000)
      .then(
        function (r) {
          if (r && r.self != null) {
            selfId = r.self;
            scan();
          }
        },
        function () {}
      )
      .then(function () {
        selfBusy = 0;
        if (selfId == null && selfTry++ < 60) setTimeout(getSelf, 2500);
      });
  }
  function scan() {
    if (scanT) return;
    scanT = setTimeout(function () {
      scanT = 0;
      doScan();
    }, 250);
  }
  function doScan() {
    if (!cfg || !Object.keys(ids).length) return;
    var list = document.querySelectorAll('.peer-title[data-peer-id], .mxu-name[data-mxb-user]');
    for (var i = 0; i < list.length; i++) {
      var el = list[i],
        pid = el.getAttribute('data-peer-id') || el.getAttribute('data-mxb-user');
      if (pid === '100' && selfId == null) getSelf();
      if (!entryOf(pid) || el.querySelector(':scope > .mx-badge')) continue;
      var img = document.createElement('img');
      img.className = 'mx-badge';
      img.src = iconSrc();
      img.alt = '';
      img.draggable = false;
      img.setAttribute('data-mxb', pid);
      el.appendChild(img);
    }
  }
  function load() {
    var cached = null;
    try {
      cached = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null');
    } catch (e) {}
    cfg = norm(cached && cached.cfg);
    index();
    scan();
    fetch('./mx-ui-supporters.json?t=' + Math.floor(Date.now() / 6e4), { cache: 'no-store' })
      .then(function (r) {
        return r.ok ? r.json() : null;
      })
      .then(function (j) {
        if (!j) return;
        cfg = norm(j);
        index();
        save();
        scan();
        if (!cfg.remoteUrl) return;
        return fetch(cfg.remoteUrl, { cache: 'no-store' })
          .then(function (r) {
            return r.ok ? r.json() : null;
          })
          .then(function (rj) {
            if (rj && Array.isArray(rj.supporters)) {
              cfg = norm(Object.assign({}, j, rj));
              index();
              save();
              scan();
            }
          });
      })
      .catch(function () {});
    getSelf();
  }
  function titleText(titleEl, fallback) {
    if (!titleEl) return fallback;
    var c = titleEl.cloneNode(true);
    [].forEach.call(c.querySelectorAll('.mx-badge'), function (n) {
      n.remove();
    });
    return (c.textContent || '').trim() || fallback;
  }
  function openUrl(u) {
    var a = h('a', { href: u, target: '_blank', rel: 'noopener' });
    document.body.appendChild(a);
    a.click();
    a.remove();
  }
  function openCard(peerId, titleEl) {
    var e = entryOf(peerId);
    if (!e) return;
    var name = titleText(titleEl, e.name || 'Пользователь');
    var pg = page({ title: 'Значок' });
    var perks = cfg.perks;
    var box = h(
      'div',
      { class: 'mxu-bd' },
      h('div', { class: 'mxu-bd-art' }, h('img', { src: iconSrc(), alt: '' })),
      h('div', { class: 'mxu-bd-pill' }, (cfg.badge.title || 'Значок') + ' #' + e.number),
      h('div', { class: 'mxu-bd-h' }, h('span', { class: 'mxu-bd-n' }, name), ' поддерживает ' + cfg.project),
      h('div', { class: 'mxu-bd-s' }, 'Поддержавшие получают:'),
      h(
        'div',
        { class: 'mxu-bd-perks' },
        perks.map(function (p) {
          return h(
            'div',
            { class: 'mxu-bd-perk' },
            h('div', { class: 'mxu-bd-pt' }, p.title || ''),
            p.text ? h('div', { class: 'mxu-bd-px' }, p.text) : null
          );
        })
      )
    );
    if (cfg.donateUrl)
      box.appendChild(
        btn(cfg.donateText || 'Сделать пожертвование', 'primary', function () {
          openUrl(cfg.donateUrl);
        })
      );
    pg.body.appendChild(box);
  }
  var STARTS = { pointerdown: 1, touchstart: 1, mousedown: 1 },
    last = 0;
  function onBadge(e) {
    var t = e.target;
    if (!t || !t.classList || !t.classList.contains('mx-badge')) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (STARTS[e.type]) return;
    if (Date.now() - last > 600) {
      last = Date.now();
      openCard(t.getAttribute('data-mxb'), t.closest('.peer-title, .mxu-name'));
    }
  }
  ['pointerdown', 'pointerup', 'touchstart', 'touchend', 'mousedown', 'mouseup', 'click'].forEach(
    function (n) {
      document.addEventListener(n, onBadge, true);
    }
  );
  try {
    new MutationObserver(scan).observe(document.documentElement, { childList: true, subtree: true });
  } catch (e) {}
  /* для Отладки: свой ID и ID человека из открытого чата — чтобы вписать в реестр */
  window.__mxBadgeIds = {
    mine: function () {
      return rpc('entryApps', {}, 15000).then(
        function (r) {
          if (r && r.self != null) copy(r.self, 'ID');
          else toast('ID пока неизвестен');
        },
        function () {
          toast('ID пока неизвестен');
        }
      );
    },
    chat: function () {
      var el = document.querySelector('.topbar .peer-title[data-peer-id]'),
        id = el && el.getAttribute('data-peer-id');
      if (!id || !(Number(id) > 0)) {
        toast('Откройте чат с человеком');
        return;
      }
      copy(id === '100' && selfId != null ? selfId : id, 'ID');
    },
  };
  load();
})();
