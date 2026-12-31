import {
  closeAll,
  layers,
  navIdx,
  open,
  ownBack,
  page,
  sent,
  showMenu,
  skipPop,
} from './mx-ui-navigation.js';
import { apkBegin, showUpdatePrompt } from './mx-ui-updates.js';
import { chooseChatTheme } from './mx-ui-chat-theme.js';
import { openSchedule } from './mx-ui-schedule.js';
import { blurButton, subtitleButton } from './mx-ui-effects.js';
import { appOverlay } from './mx-ui-apps.js';
import { card, copy, h, row, toast } from './mx-ui-components.js';

/* самопроверка навигации («Отладка → Проверка навигации»)
   Открывает экраны MAX, нажимает «Назад» как система (нативный history.back, без пометки «чужой») и сверяет слои, DOM и глубину истории.
   Ловит «уход слишком глубоко назад»: незакрытые слои, лишние записи истории, зависшие меню и оверлеи.
   Касания и свайпы внутри самого Web K (чаты, шторки) отсюда не проверяются. */
function navSelfTest() {
  if (navSelfTest.running) return;
  navSelfTest.running = true;
  /* трасса: кто и когда трогает историю (pushState/replaceState/back/go, события Navigation API, popstate) — идёт в конец отчёта */
  var trace = [],
    t00 = Date.now(),
    restore = [];
  function tr(s) {
    if (trace.length < 160) trace.push('+' + (Date.now() - t00) + ' ' + s);
  }
  function who() {
    try {
      return (new Error().stack || '')
        .split('\n')
        .slice(3, 5)
        .map(function (x) {
          return x
            .trim()
            .replace(/\(?https?:\/\/[^\/]+\//, '(')
            .slice(0, 80);
        })
        .join(' < ');
    } catch (e) {
      return '?';
    }
  }
  window.__mxNavTrace = tr;
  ['pushState', 'replaceState', 'back', 'go'].forEach(function (m) {
    var o = history[m];
    history[m] = function () {
      tr(
        'history.' +
          m +
          '(' +
          Array.from(arguments)
            .filter(function (a) {
              return typeof a === 'number';
            })
            .join() +
          ') ← ' +
          who()
      );
      return o.apply(history, arguments);
    };
    restore.push(function () {
      history[m] = o;
    });
  });
  try {
    if (window.navigation && navigation.addEventListener) {
      var nvF = function (e) {
        var st = '';
        if (e.navigationType !== 'traverse') {
          try {
            st = (new Error().stack || '')
              .split('\n')
              .slice(2, 9)
              .map(function (x) {
                return x
                  .trim()
                  .replace(/\(?https?:\/\/[^\/]+\//, '(')
                  .slice(0, 90);
              })
              .join(' < ');
          } catch (x) {}
        }
        tr(
          'navigate ' +
            e.navigationType +
            ' → idx ' +
            (e.destination && e.destination.index) +
            (e.userInitiated ? ' (польз.)' : '') +
            (st ? ' ЧЕРЕЗ ' + st : '')
        );
      };
      navigation.addEventListener('navigate', nvF);
      restore.push(function () {
        navigation.removeEventListener('navigate', nvF);
      });
    }
  } catch (e) {}
  var SCREENS = [
    'profile',
    'invite',
    'notifications',
    'storage',
    'device',
    'scam',
    'about',
    'gif',
    'debug',
    'more',
    'themes',
    'sessions',
    'data',
    'entryApps',
    'passcode',
    'cloud',
  ];
  var res = [],
    base = null;
  function wait(ms) {
    return new Promise(function (r) {
      setTimeout(r, ms);
    });
  }
  function snap() {
    return {
      layers: layers.length,
      dom: document.querySelectorAll('.mxu-page').length,
      idx: navIdx(),
      menu: document.querySelectorAll('.mxu-menu').length,
      ovl: document.querySelectorAll('#mx-upd,#mx-wa-overlay,#mx-apk,dialog.mx-regions[open]').length,
    };
  }
  function rec(name, ok, note) {
    res.push({ name: name, ok: ok, note: note || '' });
  }
  function check(name, got, want) {
    var bad = Object.keys(want)
      .filter(function (k) {
        return want[k] !== undefined && got[k] !== want[k];
      })
      .map(function (k) {
        return k + ': ожидали ' + want[k] + ', стало ' + got[k];
      });
    tr(
      '— проверка «' +
        name +
        '»: idx=' +
        got.idx +
        ' слоёв=' +
        got.layers +
        (bad.length ? ' ✘' : '') +
        ' записи: ' +
        ents()
    );
    rec(name, !bad.length, bad.join('; '));
  }
  function ents() {
    try {
      return navigation
        .entries()
        .map(function (en, i) {
          var s = null;
          try {
            s = en.getState();
          } catch (x) {}
          var hs = String(en.url || '').split('#')[1];
          return i + ':' + (s && s.mxu ? 'M' : s ? 'W' : '-') + (hs ? '#' + hs.slice(0, 14) : '');
        })
        .join(' ');
    } catch (x) {
      return '';
    }
  }
  function sysBack() {
    tr('— sysBack: idx=' + navIdx() + ' слоёв=' + layers.length);
    try {
      ownBack();
    } catch (e) {}
  }
  function nx(d) {
    return base.idx == null ? undefined : base.idx + d;
  }
  var steps = [];
  steps.push(function () {
    closeAll();
    return wait(500).then(function () {
      base = snap();
      rec('Старт: нет открытых экранов и слоёв', base.layers === 0 && base.dom === 0, JSON.stringify(base));
    });
  });
  SCREENS.forEach(function (k) {
    steps.push(function () {
      try {
        open(k);
      } catch (e) {
        rec(k + ': ошибка открытия', false, String((e && e.message) || e));
        return;
      }
      return wait(450)
        .then(function () {
          check(k + ': экран открыт', snap(), { layers: base.layers + 1, dom: base.dom + 1, idx: nx(1) });
          sysBack();
          return wait(600);
        })
        .then(function () {
          check(k + ': «Назад» закрыл ровно его', snap(), { layers: base.layers, dom: base.dom, idx: nx(0) });
        });
    });
  });
  steps.push(function () {
    open('more');
    open('themes');
    return wait(450)
      .then(function () {
        check('Два экрана подряд: одна страховочная запись на оба', snap(), {
          layers: base.layers + 2,
          dom: base.dom + 2,
          idx: nx(1),
        });
        sysBack();
        return wait(600);
      })
      .then(function () {
        check('«Назад» №1 закрыл только верхний', snap(), {
          layers: base.layers + 1,
          dom: base.dom + 1,
          idx: nx(1),
        });
        sysBack();
        return wait(600);
      })
      .then(function () {
        check('«Назад» №2 закрыл нижний, история на базе', snap(), {
          layers: base.layers,
          dom: base.dom,
          idx: nx(0),
        });
      });
  });
  steps.push(function () {
    open('about');
    open('more');
    return wait(450)
      .then(function () {
        sysBack();
        return wait(60);
      })
      .then(function () {
        sysBack();
        return wait(800);
      })
      .then(function () {
        check('Два быстрых «Назад» подряд (60 мс): всё закрыто, глубже не ушли', snap(), {
          layers: base.layers,
          dom: base.dom,
          idx: nx(0),
        });
      });
  });
  steps.push(function () {
    open('about');
    return wait(450)
      .then(function () {
        showMenu([{ icon: 'info', text: 'Тест', run: function () {} }]);
        return wait(150);
      })
      .then(function () {
        check('Меню открыто поверх экрана', snap(), { layers: base.layers + 2, menu: 1 });
        sysBack();
        return wait(500);
      })
      .then(function () {
        check('«Назад» закрыл МЕНЮ, а не экран под ним', snap(), {
          layers: base.layers + 1,
          dom: base.dom + 1,
          menu: 0,
        });
        sysBack();
        return wait(600);
      })
      .then(function () {
        check('Следующий «Назад» закрыл экран', snap(), {
          layers: base.layers,
          dom: base.dom,
          menu: 0,
          idx: nx(0),
        });
      });
  });
  steps.push(function () {
    showUpdatePrompt({ tag: 'test', url: '#' });
    return wait(300)
      .then(function () {
        check('Окно «новая версия» — слой «Назад»', snap(), { layers: base.layers + 1, ovl: 1, idx: nx(1) });
        sysBack();
        return wait(500);
      })
      .then(function () {
        check('«Назад» закрыл окно «новая версия»', snap(), { layers: base.layers, ovl: 0, idx: nx(0) });
      });
  });
  steps.push(function () {
    apkBegin();
    return wait(300)
      .then(function () {
        check('Окно прогресса загрузки — слой «Назад»', snap(), {
          layers: base.layers + 1,
          ovl: 1,
          idx: nx(1),
        });
        sysBack();
        return wait(500);
      })
      .then(function () {
        check('«Назад» скрыл окно прогресса', snap(), { layers: base.layers, ovl: 0, idx: nx(0) });
      });
  });
  steps.push(function () {
    appOverlay('about:blank');
    appOverlay('about:blank');
    return wait(300)
      .then(function () {
        check('Оверлей мини-приложения — слой «Назад»', snap(), {
          layers: base.layers + 1,
          ovl: 1,
          idx: nx(1),
        });
        sysBack();
        return wait(500);
      })
      .then(function () {
        check('«Назад» закрыл оверлей мини-приложения', snap(), { layers: base.layers, ovl: 0, idx: nx(0) });
      });
  });
  for (const [title, show] of [
    ['Тема чата', () => chooseChatTheme('selftest')],
    ['Отложенные сообщения', () => openSchedule({}, 'Проверка навигации')],
    ['Размытие', () => blurButton(document.createElement('canvas'), { regions: [] }).click()],
    ['Субтитры', () => subtitleButton(null, { cues: [{ text: 'Тест', start: 0, end: 1 }] }).click()],
  ]) {
    steps.push(async () => {
      await show();
      await wait(180);
      check(title, snap(), { layers: base.layers + 1, ovl: 1, idx: nx(1) });
      sysBack();
      await wait(450);
      check(title + ' закрыт', snap(), { layers: base.layers, ovl: 0, idx: nx(0) });
    });
  }
  return steps
    .reduce(function (p, f) {
      return p.then(f);
    }, Promise.resolve())
    .catch(function (e) {
      rec('Проверка прервана', false, String((e && e.message) || e));
    })
    .then(function () {
      closeAll();
      return wait(400);
    })
    .then(function () {
      navSelfTest.running = false;
      restore.forEach(function (f) {
        try {
          f();
        } catch (e) {}
      });
      window.__mxNavTrace = null;
      var okN = res.filter(function (r) {
        return r.ok;
      }).length;
      var text =
        'Проверка навигации: ' +
        okN +
        '/' +
        res.length +
        ' ок (Navigation API: ' +
        (navIdx() == null ? 'нет' : 'есть') +
        ')\n' +
        res
          .map(function (r) {
            return (r.ok ? '✔ ' : '✘ ') + r.name + (r.note ? ' — ' + r.note : '');
          })
          .join('\n');
      text += '\n\nТрасса истории (кто и когда её трогал):\n' + trace.join('\n');
      try {
        console.log(text);
      } catch (e) {}
      var pg = page({ title: 'Проверка навигации' });
      pg.body.appendChild(
        card(
          res.map(function (r) {
            return row({ icon: 'info', title: (r.ok ? '✔ ' : '✘ ') + r.name, sub: r.note || '' });
          })
        )
      );
      pg.body.appendChild(
        card(
          row({
            icon: 'link',
            title: 'Скопировать отчёт',
            chev: 1,
            onclick: function () {
              copy(text, 'Отчёт');
            },
          })
        )
      );
      toast(okN + '/' + res.length + ' проверок пройдено');
    });
}
window.__mxNavSelfTest = navSelfTest;
/* запись навигации «вживую»
   Включаем, закрываем экран отладки и воспроизводим то, что ломается (выбор сообщений → «Назад», любой переход). Через secs секунд (или повторным
   нажатием) открывается отчёт: каждый pushState/back/go, события navigate (со стеком вызова), popstate и — на каждом шаге — внутреннее состояние
   Web K (стек элементов навигации и очередь ignoreNextNavigations из appNavigationController). Отчёт копируется целиком. */
function navRecord(secs) {
  if (navRecord.running) {
    if (navRecord.stop) navRecord.stop();
    return;
  }
  navRecord.running = true;
  secs = secs || 60;
  var trace = [],
    t00 = Date.now(),
    restore = [],
    wk = null,
    badge = null,
    timer = null;
  function tr(s) {
    if (trace.length < 500) trace.push('+' + (Date.now() - t00) + ' ' + s);
  }
  function who() {
    try {
      return (new Error().stack || '')
        .split('\n')
        .slice(3, 8)
        .map(function (x) {
          return x
            .trim()
            .replace(/\(?https?:\/\/[^\/]+\//, '(')
            .slice(0, 90);
        })
        .join(' < ');
    } catch (e) {
      return '?';
    }
  }
  function wks() {
    try {
      return wk
        ? 'WebK[стек=' +
            wk.navigations
              .map(function (x) {
                return x.type + (x.removed ? '(удалён)' : '');
              })
              .join(',') +
            '; ignore=' +
            wk.ignoreNextNavigations.join(',') +
            '; popping=' +
            wk.popping +
            '; busy=' +
            wk.modificationBusy +
            ']'
        : 'WebK[недоступен]';
    } catch (e) {
      return '';
    }
  }
  function mxs() {
    return (
      'mx[слоёв=' +
      layers.length +
      '; sent=' +
      sent +
      '; skipPop=' +
      (skipPop !== null) +
      '; idx=' +
      navIdx() +
      ']'
    );
  }
  function ents() {
    try {
      return navigation
        .entries()
        .map(function (en, i) {
          var st = null;
          try {
            st = en.getState();
          } catch (x) {}
          var hs = String(en.url || '').split('#')[1];
          return i + ':' + (st ? 'W' : '-') + (hs ? '#' + hs.slice(0, 10) : '');
        })
        .join(' ');
    } catch (x) {
      return '';
    }
  }
  window.__mxNavTrace = function (s) {
    tr(s + ' | ' + wks());
  };
  ['pushState', 'replaceState', 'back', 'go'].forEach(function (m) {
    var o = history[m];
    history[m] = function () {
      tr(
        'history.' +
          m +
          '(' +
          Array.from(arguments)
            .filter(function (a) {
              return typeof a === 'number';
            })
            .join() +
          ') ← ' +
          who()
      );
      return o.apply(history, arguments);
    };
    restore.push(function () {
      history[m] = o;
    });
  });
  try {
    if (window.navigation && navigation.addEventListener) {
      var nvF = function (e) {
        var st = e.navigationType !== 'traverse' ? ' ЧЕРЕЗ ' + who() : '';
        tr(
          'navigate ' +
            e.navigationType +
            ' → idx ' +
            (e.destination && e.destination.index) +
            (e.userInitiated ? ' (польз.)' : '') +
            ' | ' +
            mxs() +
            ' ' +
            wks() +
            st
        );
      };
      navigation.addEventListener('navigate', nvF);
      restore.push(function () {
        navigation.removeEventListener('navigate', nvF);
      });
    }
  } catch (e) {}
  try {
    import('./appNavigationController-XRmhFmts.js')
      .then(function (m) {
        wk = m.n;
        tr('контроллер Web K подключён | ' + wks());
      })
      .catch(function (e) {
        tr('нет доступа к контроллеру Web K: ' + ((e && e.message) || e));
      });
  } catch (e) {
    tr('import() недоступен');
  }
  tr('запись началась | ' + mxs() + ' записи: ' + ents());
  function finish() {
    if (!navRecord.running) return;
    navRecord.running = false;
    navRecord.stop = null;
    clearTimeout(timer);
    tr('запись закончена | ' + mxs() + ' ' + wks() + ' записи: ' + ents());
    restore.forEach(function (f) {
      try {
        f();
      } catch (e) {}
    });
    window.__mxNavTrace = null;
    if (badge && badge.parentNode) badge.parentNode.removeChild(badge);
    var text = 'Запись навигации (' + Math.round((Date.now() - t00) / 1000) + ' с)\n' + trace.join('\n');
    try {
      console.log(text);
    } catch (e) {}
    var pg = page({ title: 'Запись навигации' });
    pg.body.appendChild(
      card(
        row({
          icon: 'info',
          title: 'Записано событий: ' + trace.length,
          sub: 'Нажмите «Скопировать отчёт» и пришлите его целиком',
        }),
        row({
          icon: 'link',
          title: 'Скопировать отчёт',
          chev: 1,
          onclick: function () {
            copy(text, 'Отчёт');
          },
        })
      )
    );
  }
  navRecord.stop = finish;
  timer = setTimeout(finish, secs * 1000);
  badge = h(
    'div',
    {
      style:
        'position:fixed;top:calc(env(safe-area-inset-top,0px) + 6px);right:8px;z-index:2147483000;background:#e53935;color:#fff;font:600 12px system-ui;padding:3px 8px;border-radius:10px;pointer-events:none;opacity:.9',
    },
    '● запись навигации'
  );
  document.body.appendChild(badge);
  closeAll(); /* экран отладки закрываем: его слой «Назад» исказил бы то, что записываем */
  toast('Идёт запись навигации ' + secs + ' с — воспроизведите проблему');
}
window.__mxNavRecord = navRecord;

export { navRecord, navSelfTest };
