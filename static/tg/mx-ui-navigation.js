import { h, icon } from './mx-ui-components.js';

/* каркас страниц */
/* Системная «Назад» (Android-жест/кнопка, кнопка браузера) закрывает верхний экран, а не выходит из приложения.
   Пока открыт хоть один слой, в истории лежит одна «страховочная» запись; popstate снимает верхний слой.
   Слоями могут быть и чужие оверлеи (фрейм классического UI): window.__mxBackLayer(close) → release(). */
var root = null,
  pages = [],
  layers = [],
  sent = false,
  sentIdx = null,
  skipPop = null,
  foreign = 0;
/* Web K сам вызывает history.back()/go(), когда закрывает меню, вкладку настроек или попап. Если такой вызов придётся
   на нашу запись-страховку, это не «Назад» пользователя. Системная «Назад» JS-вызовов не делает — так их и различаем. */
var nativeBack = history.back,
  nativeGo = history.go;
history.back = function () {
  foreign = Date.now();
  return nativeBack.apply(history, arguments);
};
history.go = function () {
  foreign = Date.now();
  return nativeGo.apply(history, arguments);
};
function ownBack() {
  return nativeBack.call(history);
}
function navIdx() {
  try {
    return window.navigation && navigation.currentEntry ? navigation.currentEntry.index : null;
  } catch (e) {
    return null;
  }
}
/* history.back() выполняется асинхронно. Если слой закрыли и тут же открыли новый (окно обновления → окно прогресса, меню → экран),
   pushState до завершения прежнего ownBack() ставит запись не туда: sentIdx устаревает, и следующая «Назад» закрывает наш слой раньше экрана Web K.
   Поэтому новую запись откладываем до popstate от ownBack (страховочный таймер — на случай, если событие не придёт). */
var pushAfterSkip = false,
  afterCbs = [],
  skipSeq = 0;
function flushAfterSkip() {
  if (!pushAfterSkip) return;
  pushAfterSkip = false;
  var cbs = afterCbs.splice(0);
  syncSent();
  cbs.forEach(function (c) {
    try {
      c();
    } catch (e) {}
  });
}
function syncSent(cb) {
  if (layers.length && !sent) {
    if (skipPop !== null) {
      pushAfterSkip = true;
      if (cb) afterCbs.push(cb);
      return;
    }
    try {
      history.pushState({ mxu: 1 }, '');
      sent = true;
      sentIdx = navIdx();
    } catch (e) {}
    if (cb) cb();
  } else if (!layers.length && sent) {
    sent = false;
    skipPop = cb || true;
    var seq = ++skipSeq;
    try {
      ownBack();
      setTimeout(function () {
        if (skipSeq === seq && skipPop !== null) {
          var f = skipPop;
          skipPop = null;
          if (typeof f === 'function') f();
          flushAfterSkip();
        }
      }, 600);
    } catch (e) {
      skipPop = null;
      if (cb) cb();
    }
  } else if (cb) cb();
}
function layerPush(close, isPage) {
  var L = { close: close, page: !!isPage };
  layers.push(L);
  syncSent();
  return L;
}
function layerRelease(L) {
  var i = layers.indexOf(L);
  if (i >= 0) layers.splice(i, 1);
  syncSent();
}
window.addEventListener(
  'popstate',
  function (e) {
    if (window.__mxNavTrace)
      window.__mxNavTrace(
        'popstate state=' +
          (e.state ? (e.state.mxu ? 'M' : 'W') : '-') +
          ' idx=' +
          navIdx() +
          ' sent=' +
          sent +
          ' sentIdx=' +
          sentIdx +
          ' skipPop=' +
          (skipPop !== null) +
          ' слоёв=' +
          layers.length +
          ' чужой back ' +
          (foreign ? Date.now() - foreign + ' мс назад' : 'нет')
      );
    if (skipPop !== null) {
      var f = skipPop;
      skipPop = null;
      e.stopImmediatePropagation();
      if (typeof f === 'function') f();
      flushAfterSkip();
      return;
    }
    if (!sent) return;
    var idx = navIdx();
    if (idx != null && sentIdx != null && idx >= sentIdx) return; // не откат назад (чужой hash/pushState) — не наше событие
    if (foreign && Date.now() - foreign < 800) {
      // Web K сам сделал back и снял нашу запись: вернём её
      foreign = 0;
      sent = false;
      setTimeout(syncSent, 0);
      return; // событие не глушим — Web K ждёт его для своих окон
    }
    e.stopImmediatePropagation();
    sent = false; // запись-страховку браузер уже снял
    var L = layers.pop();
    if (L) {
      try {
        L.close();
      } catch (er) {}
    }
    syncSent(); // остались слои — вернём запись
  },
  true
);
/* Web K (appNavigationController) в режиме Navigation API слушает не popstate, а navigate: любой traverse он считает «Назад на корне»
   и, когда его стек пуст, ставит НОВУЮ запись (navigation.navigate … history:'push'). Так возвращается запись, которую мы только что сняли,
   и история растёт на каждом втором закрытии. Поэтому возврат с НАШЕЙ страховочной записи скрываем от Web K:
   ранний слушатель (inline в index.html, до модулей Web K) спрашивает window.__mxNavHide. Чужой back (Web K закрывает своё окно) не трогаем. */
window.__mxNavHide = function (e) {
  try {
    if (!e || e.navigationType !== 'traverse' || !e.destination) return false;
    var cur = navIdx(),
      dst = e.destination.index;
    if (cur == null || dst == null || dst >= cur) return false;
    var mine =
      skipPop !== null ||
      (sent && sentIdx != null && cur === sentIdx && !(foreign && Date.now() - foreign < 800));
    if (mine && window.__mxNavTrace)
      window.__mxNavTrace('navigate скрыт от Web K (возврат с нашей записи) idx ' + cur + ' → ' + dst);
    return mine;
  } catch (x) {
    return false;
  }
};
function ensureRoot() {
  if (root) return root;
  root = h('div', { class: 'mxu-root' });
  document.body.appendChild(root);
  document.addEventListener('keydown', onKey, true);
  return root;
}
function dropRoot() {
  if (root) {
    root.remove();
    root = null;
    document.removeEventListener('keydown', onKey, true);
  }
}
function onKey(e) {
  if (e.key === 'Escape' && layers.length) {
    e.stopPropagation();
    back();
  }
}
function removePage(pg) {
  var i = pages.indexOf(pg);
  if (i >= 0) pages.splice(i, 1);
  pg.el.inert = true;
  pg.el.classList.remove('mxu-in');
  const previous = pages[pages.length - 1];
  if (previous) previous.el.inert = false;
  pg.trigger?.focus({ preventScroll: true });
  setTimeout(function () {
    pg.el.remove();
    if (!pages.length) dropRoot();
  }, 270);
}
/* кнопка «назад» в интерфейсе = то же, что системная */
function back() {
  var L = layers[layers.length - 1];
  if (!L) return;
  if (sent) {
    try {
      ownBack();
      return;
    } catch (e) {}
  }
  layers.pop();
  L.close();
  syncSent();
}
/* Кнопки Web K на сенсорных экранах слушают mousedown, а не click: el.click() там ничего не делает */
function press(el) {
  if ('ontouchstart' in window)
    el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
  else el.click();
}
/* Свайп вправо = назад: наш экран → вкладка настроек / правая панель → открытый чат.
   На iOS не включаем: там у Web K свой свайп, иначе «назад» сработало бы дважды. */
(function () {
  if (/iPad|iPhone|iPod/.test(navigator.userAgent)) return;
  var st = null;
  function scrolled(el) {
    for (; el && el !== document.body; el = el.parentElement)
      if (el.scrollLeft > 0 && el.scrollWidth > el.clientWidth) return true;
    return false;
  }
  function shown(el) {
    var r = el.getBoundingClientRect();
    return r.width > 0 && r.right > 0 && r.left < innerWidth && getComputedStyle(el).visibility !== 'hidden';
  }
  function goBack() {
    if (layers.length) return back();
    var cl = document.body.classList,
      sel = null;
    if (cl.contains('is-right-column-shown'))
      sel = '#column-right .sidebar-slider-item.active .sidebar-close-button';
    else if (cl.contains('is-left-column-shown'))
      sel = '#column-left .sidebar-slider-item.active:not(.item-main) .sidebar-close-button';
    else if (innerWidth < 900) return history.back(); /* открыт чат */
    var b = sel && Array.from(document.querySelectorAll(sel)).find(shown);
    if (b) b.click();
  }
  document.addEventListener(
    'touchstart',
    function (e) {
      st = null;
      var t = e.target;
      if (
        e.touches.length !== 1 ||
        !t.closest ||
        t.closest(
          'input, textarea, [contenteditable="true"], canvas, .media-viewer-whole, #stories-viewer, .stories-viewer, .popup, .btn-menu, .menu-horizontal-div'
        )
      )
        return;
      if (
        document.querySelector(
          '.popup.active, .btn-menu.active, .media-viewer-whole, .chat-input.is-selecting'
        ) ||
        scrolled(t)
      )
        return;
      st = { x: e.touches[0].clientX, y: e.touches[0].clientY, t: Date.now() };
    },
    { capture: true, passive: true }
  );
  document.addEventListener(
    'touchend',
    function (e) {
      var a = st;
      st = null;
      if (!a) return;
      var dx = e.changedTouches[0].clientX - a.x,
        dy = Math.abs(e.changedTouches[0].clientY - a.y);
      if (dx > 90 && dy < dx / 2 && Date.now() - a.t < 600) goBack();
    },
    { capture: true, passive: true }
  );
  document.addEventListener(
    'touchcancel',
    function () {
      st = null;
    },
    { capture: true, passive: true }
  );
})();
/* закрыть все экраны MAX (например, перед переходом в чат); cb вызовется, когда история приведена в порядок */
function closeAll(cb) {
  var ps = pages.slice();
  pages.length = 0;
  ps.forEach(function (p) {
    p.el.remove();
  });
  layers = layers.filter(function (l) {
    return !l.page;
  });
  dropRoot();
  syncSent(cb);
}
function page(opts) {
  ensureRoot();
  var el = h('div', { class: 'mxu-page' }),
    body = h('div', { class: 'mxu-body' });
  var title = h('h1', null, opts.title || '');
  if (!opts.hero)
    el.appendChild(
      h(
        'div',
        { class: 'mxu-bar' },
        h('button', { class: 'mxu-ib', 'aria-label': 'Назад', onclick: back }, icon('back')),
        title,
        opts.right || null
      )
    );
  el.appendChild(body);
  const previous = pages[pages.length - 1];
  const trigger = document.activeElement;
  if (previous) previous.el.inert = true;
  root.appendChild(el);
  var pg = {
    el,
    body,
    title,
    trigger,
    setTitle: function (t) {
      title.textContent = t;
    },
    spin: function () {
      body.replaceChildren();
      body.appendChild(h('div', { class: 'mxu-spin' }));
    },
  };
  pages.push(pg);
  layerPush(function () {
    removePage(pg);
  }, true);
  requestAnimationFrame(() => {
    if (pages.includes(pg)) el.classList.add('mxu-in');
  });
  return pg;
}

function showMenu(items) {
  ensureRoot();
  var bg = h('div', { class: 'mxu-menu-bg' }),
    m = h('div', { class: 'mxu-menu' }),
    L = null;
  function close() {
    if (L) {
      var x = L;
      L = null;
      layerRelease(x);
    }
    bg.remove();
    m.remove();
  }
  items.forEach(function (it) {
    m.appendChild(
      h(
        'button',
        {
          onclick: function () {
            close();
            it.run();
          },
        },
        icon(it.icon, 22),
        it.text
      )
    );
  });
  bg.addEventListener('click', close);
  root.appendChild(bg);
  root.appendChild(m);
  L = layerPush(function () {
    L = null;
    bg.remove();
    m.remove();
  }, false); /* системная «Назад» закрывает меню, а не экран под ним */
}

/* внешние оверлеи (фрейм классического UI) встают в тот же стек «Назад» */
window.__mxBackLayer = function (close) {
  var L = layerPush(function () {
    close();
  }, false);
  return function () {
    layerRelease(L);
  };
};

const S = Object.create(null);

function open(id, args) {
  S[id]?.(args);
}

export {
  S,
  back,
  closeAll,
  layerPush,
  layerRelease,
  layers,
  navIdx,
  open,
  ownBack,
  page,
  press,
  root,
  sent,
  showMenu,
  skipPop,
};
