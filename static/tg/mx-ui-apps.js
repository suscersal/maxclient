import { bc, rpc } from './mx-ui-rpc.js';
import { S, layerPush, layerRelease, open, page } from './mx-ui-navigation.js';
import { card, copy, errBox, h, hint, jpost, row, sec, toast } from './mx-ui-components.js';
import { currentPeer } from './mx-ui-webk.js';

/* APK: разрешаем обход X-Frame-Options/CSP frame-ancestors для хоста мини-приложения (MiniAppFrameFix.kt), иначе iframe покажет ERR_BLOCKED_BY_RESPONSE */
function openMiniNative(url, title, bot) {
  /* APK: нативное окно (как в Komet); иначе — iframe-оверлей */
  if (!url) return;
  try {
    if (window.AndroidMiniAppWin && window.AndroidMiniAppWin.open) {
      window.AndroidMiniAppWin.open(String(url), String(title || ''), Number(bot) || 0);
      return;
    }
  } catch (e) {}
  miniHost(url);
  appOverlay(url);
}
function miniHost(url) {
  try {
    if (window.AndroidMiniApp && window.AndroidMiniApp.allowFrameHost)
      window.AndroidMiniApp.allowFrameHost(String(url));
  } catch (e) {}
}

bc?.addEventListener('message', ({ data }) => {
  if (data?.t === 'webapp') miniHost(data.url);
  if (data?.t === 'webapp-open') openMiniNative(data.url, data.title, data.bot);
});

/* Приложения из конфига входа (settings-entry-banners): «Сферум», «Цифровой ID» и всё остальное, что прислал сервер.
   Названия — по файлам иконок; нужен, когда нужного приложения нет под ожидаемым именем. */
S.entryApps = function () {
  var pg = page({ title: 'Другие сервисы' });
  pg.spin();
  rpc('entryApps').then(
    function (e) {
      pg.body.replaceChildren();
      var list = (e && e.banners) || [];
      if (!list.length) {
        pg.body.appendChild(
          hint(
            e && e.banners
              ? 'В конфиге аккаунта нет приложений.'
              : 'Конфиг ещё не получен — переподключитесь и откройте экран снова.'
          )
        );
        return;
      }
      pg.body.appendChild(sec('Приложения из конфига аккаунта'));
      pg.body.appendChild(
        card(
          list.map(function (b) {
            var name = entryIconName(b.icon);
            return row({
              icon: 'link',
              title: name,
              sub: 'id ' + b.appid,
              chev: 1,
              onclick: function () {
                toast('Открываем «' + name + '»…');
                launchMini(b.appid, name).catch(function (x) {
                  toast(name + ': ' + ((x && x.message) || x));
                });
              },
            });
          })
        )
      );
      pg.body.appendChild(
        hint('Названия взяты из файлов иконок. Приложение открывается так же, как «Сферум».')
      );
    },
    function (e) {
      pg.body.replaceChildren();
      pg.body.appendChild(errBox(e));
    }
  );
};
/* ссылка max.ru/join/<токен> в чате: вместо открытия сайта — своё меню «Вступить / Не вступать» (op 89 → сведения, op 57 → вступление) */
(function () {
  function joinLinkOf(u) {
    var x;
    try {
      x = new URL(String(u || ''), 'https://max.ru');
    } catch (e) {
      return null;
    }
    if (!/^(www\.)?max\.ru$/i.test(x.hostname)) return null;
    var m = x.pathname.match(/^\/join\/([A-Za-z0-9_\-]{8,})\/?$/);
    return m ? 'https://max.ru/join/' + m[1] : null;
  }
  var busy = false;
  function showInvite(link, d) {
    var ov = h('div', { class: 'mxu-jov' }),
      box = h('div', { class: 'mxu-jbox' });
    const release = window.__mxBackLayer(() => ov.remove());
    function close() {
      ov.remove();
      release();
    }
    var kind = d.type === 'CHANNEL' ? 'Канал' : d.type === 'CHAT' ? 'Группа' : 'Чат';
    box.appendChild(h('div', { class: 'mxu-jt' }, d.title || 'Чат'));
    box.appendChild(
      h(
        'div',
        { class: 'mxu-js' },
        kind + (d.count ? ' · участников: ' + d.count : '') + (d.member ? ' · вы уже здесь' : '')
      )
    );
    if (d.about) box.appendChild(h('div', { class: 'mxu-ja' }, d.about));
    var bar = h('div', { class: 'mxu-jb' }),
      no = h('button', { class: '' }, d.member ? 'Закрыть' : 'Не вступать'),
      yes = h('button', { class: 'mxu-jp' }, d.member ? 'Открыть' : 'Вступить');
    no.onclick = close;
    yes.onclick = function () {
      if (d.member) {
        close();
        try {
          if (d.tgId != null) location.hash = '#-' + d.tgId;
        } catch (e) {}
        return;
      }
      yes.disabled = no.disabled = true;
      yes.textContent = 'Вступаем…';
      rpc('inviteJoin', { link: link }, 30000).then(
        function (r) {
          close();
          toast('Вы вступили: ' + ((r && r.title) || 'чат'));
          try {
            if (r && r.tgId != null) location.hash = '#-' + r.tgId;
          } catch (e) {}
        },
        function (e) {
          yes.disabled = no.disabled = false;
          yes.textContent = 'Вступить';
          toast('Не удалось вступить: ' + ((e && e.message) || e));
        }
      );
    };
    bar.appendChild(no);
    bar.appendChild(yes);
    box.appendChild(bar);
    ov.appendChild(box);
    ov.addEventListener('click', function (e) {
      if (e.target === ov) close();
    });
    document.body.appendChild(ov);
  }
  window.__mxJoinLink = joinLinkOf;
  window.__mxJoinPrompt = function (link) {
    if (busy) return;
    busy = true;
    toast('Проверяем ссылку…');
    rpc('inviteInfo', { link: link }, 20000).then(
      function (d) {
        busy = false;
        showInvite(link, d || {});
      },
      function (e) {
        busy = false;
        toast('Ссылка не открылась: ' + ((e && e.message) || e));
      }
    );
  };
})();
/* ссылка из служебного сообщения «Новый вход» (max.ru/:settings/devices) открывает наш экран, а не сайт */
(function () {
  function openMaxLink(url) {
    if (!url) return false;
    let parsed;
    try {
      parsed = new URL(url, 'https://max.ru');
    } catch {
      return false;
    }
    if (!/^(www\.)?max\.ru$/i.test(parsed.hostname)) return false;
    if (/^\/:settings\/devices\/?$/i.test(parsed.pathname)) {
      open('sessions');
      return true;
    }
    const app = window.__mxAppLink?.(url);
    if (app) {
      window.__mxOpenMaxApp(app);
      return true;
    }
    const invitation = window.__mxJoinLink(url);
    if (invitation) {
      window.__mxJoinPrompt(invitation);
      return true;
    }
    return false;
  }
  document.addEventListener(
    'click',
    function (e) {
      var a = e.target && e.target.closest && e.target.closest('a[href],[data-href],[data-url]');
      var u = a && (a.getAttribute('href') || a.getAttribute('data-href') || a.getAttribute('data-url'));
      if (openMaxLink(u)) {
        e.preventDefault();
        e.stopPropagation();
      }
    },
    true
  );
  var wo = window.open;
  window.open = function (u) {
    if (openMaxLink(u)) return null;
    return wo.apply(window, arguments);
  };
})();

/* мост мини-приложений MAX (по Komet: lib/frontend/screens/webapp/web_app_bridge.dart)
   Web K сам понимает события в стиле Telegram (web_app_ready, device/secure storage, biometry …). Здесь — то, что у MAX по-своему:
   телефон (op 106), «поделиться», ссылки max.ru, скачивание, тактильный отклик, launch_context, viewport, NFC.
   Всё, что отдаёт данные наружу или открывает что-то на устройстве, выполняется ТОЛЬКО после подтверждения пользователя
   (вместо «жеста» из Komet — мы не видим касаний внутри чужого iframe). Имена WebAppXxx из Komet приводятся к web_app_xxx;
   ответ уходит под тем же именем события, что и запрос. Не подтверждено живым мини-приложением: формат сообщений iframe→родитель. */
var WA = (function () {
  /* slug'и кодов ошибок — как _methodSlugs в Komet; для всего остального — unsupported_method */
  var SLUG = {
    request_phone: 'request_phone',
    open_max_link: 'open_max_link',
    share: 'web_app_share',
    max_share: 'web_app_max_share',
    download_file: 'download_file',
    open_code_reader: 'open_code_reader',
    change_screen_brightness: 'change_screen_brightness',
    nfc_emulate_nfc_tag: 'nfc_emulate_nfc_tag',
    nfc_open_system_settings: 'nfc_open_system_settings',
    verify_mobile_id: 'verify_mobile_id',
    get_launch_context: 'launch_context',
    get_viewport_size: 'get_viewport_size',
    device_storage_save_key: 'device_storage_save_key',
    device_storage_get_key: 'device_storage_get_key',
    device_storage_clear: 'device_storage_clear',
    secure_storage_save_key: 'secure_storage_save_key',
    secure_storage_get_key: 'secure_storage_get_key',
    secure_storage_clear: 'secure_storage_clear',
  };
  var SILENT = { WebAppReady: 1, WebAppStat: 1, WebAppUrlInterceptor: 1, WebAppBackButtonPressed: 1 };
  var deny = {};

  function isAppFrame(src) {
    if (!src || src === window) return false;
    var fr = document.getElementsByTagName('iframe');
    for (var i = 0; i < fr.length; i++) {
      try {
        if (fr[i].contentWindow === src) return true;
      } catch (e) {}
    }
    return false;
  }
  function frameEl(src) {
    var fr = document.getElementsByTagName('iframe');
    for (var i = 0; i < fr.length; i++) {
      try {
        if (fr[i].contentWindow === src) return fr[i];
      } catch (e) {}
    }
    return null;
  }
  function parse(d) {
    var m = d;
    if (typeof d === 'string') {
      try {
        m = JSON.parse(d);
      } catch (e) {
        return null;
      }
    }
    if (!m || typeof m !== 'object') return null;
    var type = m.eventType || m.method || m.name || m.event;
    if (typeof type !== 'string') return null;
    var data = m.eventData !== undefined ? m.eventData : m.data !== undefined ? m.data : m.payload;
    if (typeof data === 'string') {
      try {
        data = JSON.parse(data);
      } catch (e) {
        data = {};
      }
    }
    if (!data || typeof data !== 'object') data = {};
    return { type: type, data: data };
  }
  function norm(t) {
    if (/^WebApp[A-Z]/.test(t))
      return (
        'web_app_' +
        t
          .slice(6)
          .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
          .toLowerCase()
      );
    return t;
  }
  function slug(n) {
    return SLUG[n.replace(/^web_app_/, '')] || 'unsupported_method';
  }
  function rid(d) {
    return d.requestId != null ? String(d.requestId) : undefined;
  }
  function reply(src, type, data) {
    try {
      src.postMessage(JSON.stringify({ eventType: type, eventData: data || {} }), '*');
    } catch (e) {}
  }
  function ok(src, type, d, status) {
    var o = { status: status };
    if (rid(d)) o.requestId = rid(d);
    reply(src, type, o);
  }
  function fail(src, type, n, d, reason) {
    var id = rid(d);
    if (!id) return;
    reply(src, type, { requestId: id, error: { code: 'client.' + slug(n) + '.' + reason } });
  }
  function ask(kind, text) {
    var now = Date.now();
    if (deny[kind] && now - deny[kind] < 10000)
      return false; /* после отказа не засыпаем окнами подтверждения */
    var yes = false;
    try {
      yes = confirm(text);
    } catch (e) {}
    if (!yes) deny[kind] = now;
    return yes;
  }
  function cut(t, n) {
    t = String(t == null ? '' : t);
    return t.length > n ? t.slice(0, n) + '…' : t;
  }
  function safeUrl(u) {
    u = String(u || '').trim();
    if (u.charAt(0) === '/') u = 'https://max.ru' + u;
    try {
      var x = new URL(u);
      return x.protocol === 'https:' || x.protocol === 'http:' ? x.href : null;
    } catch (e) {
      return null;
    }
  }
  function hostOf(u) {
    try {
      return new URL(u).host;
    } catch (e) {
      return '';
    }
  }
  function shareText(d) {
    var parts = [];
    if (d.text != null && String(d.text) !== '') parts.push(String(d.text));
    if (d.link != null && String(d.link) !== '') parts.push(String(d.link));
    return parts.length ? parts.join('\n') : null;
  }
  /* Ссылка из мини-приложения: в APK — встроенный браузер (сайт остаётся внутри приложения, возврат externalCallback=1 перехватывается),
     в обычном браузере — новая вкладка. */
  function openInApp(u) {
    try {
      if (window.AndroidInAppBrowser && window.AndroidInAppBrowser.open) {
        window.AndroidInAppBrowser.open(u);
        return;
      }
    } catch (e) {}
    window.open(u, '_blank', 'noopener');
  }
  /* https://max.ru/<имя>?startapp[=параметр] → {name, link, startApp}; служебные маршруты (:auth, :share …) и прочие ссылки — null.
     Как MaxLink._parseContent в Komet, но «?startapp» без значения тоже считаем ссылкой на приложение (так её присылает «Цифровой ID»). */
  function maxWebAppLink(u) {
    var x;
    try {
      x = new URL(u);
    } catch (e) {
      return null;
    }
    if (!/^(www\.)?max\.ru$/i.test(x.hostname)) return null;
    var seg = x.pathname.split('/').filter(Boolean);
    if (seg.length !== 1 || !/^[A-Za-z0-9_.\-]{3,64}$/.test(seg[0])) return null;
    if (!x.searchParams.has('startapp') && !x.searchParams.has('startApp')) return null;
    var sp = x.searchParams.get('startapp') || x.searchParams.get('startApp') || '';
    return { name: seg[0], link: 'https://max.ru/' + seg[0], startApp: sp.split('&')[0] };
  }
  /* /api/link-info (opcode 89) → id бота (контакт, либо диалог: id чата XOR id аккаунта) → web-app-init(startParam) → нативное окно */
  function openMaxWebApp(wa) {
    toast('Открываем «' + wa.name + '»…');
    Promise.all([jpost('/api/link-info', { link: wa.link }), rpc('entryApps')])
      .then(function (r) {
        var li = r[0] || {},
          me = r[1] || {},
          bot = li.contactId;
        if (!bot && li.chatId && li.chatType === 'DIALOG' && me.self) {
          try {
            bot = Number(BigInt(li.chatId) ^ BigInt(me.self));
          } catch (e) {}
        }
        if (!bot) throw new Error('приложение не найдено');
        var extra = { startParam: wa.startApp };
        if (me.self) {
          try {
            extra.chatId = Number(BigInt(me.self) ^ BigInt(bot));
          } catch (e) {}
        }
        return launchMini(bot, wa.name, extra);
      })
      .catch(function (e) {
        toast('«' + wa.name + '»: ' + ((e && e.message) || e));
      });
  }
  function vib(p) {
    try {
      if (navigator.vibrate) navigator.vibrate(p);
    } catch (e) {}
  }

  var H = {
    /* номер телефона → op 106 (после подтверждения) */
    web_app_request_phone: function (src, type, n, d) {
      var bot =
        src && src.__botId > 0
          ? src.__botId
          : currentPeer(); /* нативное окно знает своего бота, iframe — по открытому чату */
      if (bot == null || bot <= 0) return fail(src, type, n, d, 'request_error');
      if (!ask('phone', 'Передать номер телефона?\n\nМини-приложение получит ваш номер телефона.'))
        return fail(src, type, n, d, 'user_refused_provide_phone_number');
      jpost('/api/web-app-phone', { botId: bot }).then(
        function (r) {
          var o = { phone: r.phone, hash: r.hash, authDate: r.authDate };
          if (rid(d)) o.requestId = rid(d);
          reply(src, type, o);
        },
        function () {
          fail(src, type, n, d, 'request_error');
        }
      );
    },
    /* ссылка max.ru / внешняя */
    web_app_open_max_link: function (src, type, n, d) {
      var u = safeUrl(d.url || d.path_full);
      if (!u) return;
      var wa = maxWebAppLink(u);
      if (wa) {
        /* max.ru/<бот>?startapp — это приложение бота: открываем его у себя, а не страницу на сайте */
        if (!ask('link', 'Мини-приложение хочет открыть приложение «' + wa.name + '».\n\nОткрыть?')) return;
        openMaxWebApp(wa);
        return;
      }
      if (!ask('link', 'Мини-приложение хочет открыть ссылку:\n\n' + cut(u, 200) + '\n\nОткрыть?')) return;
      openInApp(u);
    },
    /* поделиться текстом */
    web_app_share: function (src, type, n, d) {
      share(src, type, n, d, false);
    },
    web_app_max_share: function (src, type, n, d) {
      share(src, type, n, d, true);
    },
    /* скачать файл */
    web_app_download_file: function (src, type, n, d) {
      var u = safeUrl(d.url);
      if (!u || u.indexOf('https:') !== 0) return fail(src, type, n, d, 'invalid_request');
      var name = String(d.file_name || d.fileName || '') || 'webapp_' + Date.now();
      if (
        !ask(
          'download',
          'Мини-приложение хочет скачать файл «' + cut(name, 80) + '» с ' + hostOf(u) + '.\n\nСкачать?'
        )
      )
        return ok(src, type, d, 'cancelled');
      var a = document.createElement('a');
      a.href = u;
      a.download = name;
      a.target = '_blank';
      a.rel = 'noopener';
      document.body.appendChild(a);
      a.click();
      a.remove();
      ok(src, type, d, 'success');
    },
    /* тактильный отклик (данных наружу не отдаёт — без подтверждения) */
    web_app_haptic_feedback_impact: function (src, type, n, d) {
      var s = String(d.impactStyle || '');
      vib(s === 'heavy' || s === 'rigid' ? 35 : s === 'medium' ? 20 : 10);
      ok(src, type, d, 'impactOccured');
    },
    web_app_haptic_feedback_notification: function (src, type, n, d) {
      vib(d.notificationType === 'error' ? [40, 40, 40] : [15, 40, 15]);
      ok(src, type, d, 'notificationOccured');
    },
    web_app_haptic_feedback_selection_change: function (src, type, n, d) {
      vib(8);
      ok(src, type, d, 'selectionChanged');
    },
    /* справочные ответы */
    web_app_get_launch_context: function (src, type, n, d) {
      var o = { entryPoint: 'web_app' };
      if (rid(d)) o.requestId = rid(d);
      reply(src, type, o);
    },
    web_app_get_viewport_size: function (src, type, n, d) {
      var el = frameEl(src),
        o = {
          height: Math.round(el ? el.clientHeight : window.innerHeight),
          width: Math.round(el ? el.clientWidth : window.innerWidth),
          isStateStable: true,
        };
      if (rid(d)) o.requestId = rid(d);
      reply(src, type, o);
    },
    web_app_setup_screen_capture_behavior: function (src, type, n, d) {
      var o = { isScreenCaptureEnabled: d.isScreenCaptureEnabled === true };
      if (rid(d)) o.requestId = rid(d);
      reply(src, type, o);
    },
    web_app_nfc_get_info: function (src, type, n, d) {
      var o = { available: false, enabled: false };
      if (rid(d)) o.requestId = rid(d);
      reply(src, type, o);
    },
  };
  H.web_app_open_link =
    H.web_app_open_max_link; /* у Web K open_link молча не работает (пустой web_app_allowed_protocols) */
  [
    'web_app_change_screen_brightness',
    'web_app_nfc_emulate_nfc_tag',
    'web_app_nfc_open_system_settings',
    'web_app_open_code_reader',
    'web_app_verify_mobile_id',
  ].forEach(function (k) {
    H[k] = function (src, type, n, d) {
      fail(src, type, n, d, 'not_supported');
    };
  });

  function share(src, type, n, d, toChat) {
    var txt = shareText(d);
    if (!txt) return fail(src, type, n, d, 'invalid_request');
    var q =
      'Мини-приложение хочет поделиться:\n\n«' +
      cut(txt, 300) +
      '»\n\n' +
      (toChat ? 'Скопировать текст, чтобы отправить его в нужный чат?' : 'Открыть меню «Поделиться»?');
    if (!ask('share', q)) return ok(src, type, d, 'cancelled');
    if (toChat) {
      /* в Komet тут выбор чата и отправка; в Web K выбора чата из этого кода нет — отдаём текст через буфер */
      copy(txt, 'Текст');
      return ok(src, type, d, 'cancelled');
    }
    var done = function () {
      ok(src, type, d, 'shared');
    };
    if (navigator.share) {
      navigator.share({ text: txt }).then(done, function (e) {
        if (e && e.name === 'AbortError') return ok(src, type, d, 'cancelled');
        copy(txt, 'Текст');
        done();
      });
    } else {
      copy(txt, 'Текст');
      done();
    }
  }

  function onMessage(ev) {
    if (ev.__mxWa || !isAppFrame(ev.source)) return;
    var m = parse(ev.data);
    if (!m) return;
    var n = norm(m.type),
      h = H[n];
    if (h) {
      ev.stopImmediatePropagation(); /* у Web K для этих имён другая (Telegram) семантика */
      try {
        h(ev.source, m.type, n, m.data);
      } catch (e) {
        fail(ev.source, m.type, n, m.data, 'request_error');
      }
      return;
    }
    /* незнакомое имя в стиле Komet (WebAppXxx): Web K его не понимает — отвечаем ошибкой, как Komet */
    if (/^WebApp[A-Z]/.test(m.type) && !SILENT[m.type])
      fail(ev.source, m.type, n, m.data, 'unsupported_method');
  }
  /* Нативное окно мини-приложения (MiniAppWindow.kt): WebViewHandler.postEvent приходит сюда; ответы идут через AndroidMiniAppWin.deliver. */
  /* Хранилища мини-приложений (WebApp{Device,Secure}Storage{SaveKey,GetKey,Clear}) — только для нативного окна: в iframe Web K у этих имён
     своя (Telegram) семантика. Как в Komet: localStorage на бота, лимит ключей 512 (device) / 128 (secure), null = удалить. */
  var HN = {};
  function waStore(src, backend) {
    var k = 'mx_wa_' + backend + '_' + (src.__botId || 0),
      o = {};
    try {
      o = JSON.parse(localStorage.getItem(k) || '{}') || {};
    } catch (e) {}
    return {
      o: o,
      save: function () {
        try {
          localStorage.setItem(k, JSON.stringify(o));
          return true;
        } catch (e) {
          return false;
        }
      },
    };
  }
  ['device', 'secure'].forEach(function (be) {
    var limit = be === 'secure' ? 128 : 512;
    HN['web_app_' + be + '_storage_save_key'] = function (src, type, n, d) {
      var key = d.key != null ? String(d.key) : '';
      if (!key) return fail(src, type, n, d, 'invalid_request');
      var st = waStore(src, be);
      if (d.value == null) {
        delete st.o[key];
        st.save();
        return ok(src, type, d, 'removed');
      }
      if (!(key in st.o) && Object.keys(st.o).length >= limit) return fail(src, type, n, d, 'too_many_keys');
      st.o[key] = String(d.value);
      if (!st.save()) return fail(src, type, n, d, 'too_many_keys');
      ok(src, type, d, 'updated');
    };
    HN['web_app_' + be + '_storage_get_key'] = function (src, type, n, d) {
      var key = d.key != null ? String(d.key) : '';
      if (!key) return fail(src, type, n, d, 'invalid_request');
      var st = waStore(src, be);
      if (!(key in st.o)) return fail(src, type, n, d, 'not_found');
      var o = { key: key, value: st.o[key] };
      if (rid(d)) o.requestId = rid(d);
      reply(src, type, o);
    };
    HN['web_app_' + be + '_storage_clear'] = function (src, type, n, d) {
      var st = waStore(src, be);
      st.o = {};
      try {
        localStorage.removeItem('mx_wa_' + be + '_' + (src.__botId || 0));
      } catch (e) {}
      ok(src, type, d, 'cleared');
    };
  });
  window.__mxWinEvent = function (winId, name, raw, botId) {
    var d = {};
    try {
      d = JSON.parse(raw || '{}') || {};
    } catch (e) {}
    var src = {
      __botId: botId,
      postMessage: function (json) {
        try {
          var m = JSON.parse(json);
          window.AndroidMiniAppWin.deliver(winId, m.eventType, JSON.stringify(m.eventData || {}));
        } catch (e) {}
      },
    };
    var n = norm(name),
      h = H[n] || HN[n];
    try {
      if (h) h(src, name, n, d);
      else if (/^WebApp[A-Z]/.test(name) && !SILENT[name]) fail(src, name, n, d, 'unsupported_method');
    } catch (e) {
      fail(src, name, n, d, 'request_error');
    }
  };
  window.__mxAppLink = maxWebAppLink;
  window.__mxOpenMaxApp = openMaxWebApp; /* для перехвата ссылок max.ru/<бот>?startapp в чате (см. выше) */
  window.addEventListener('message', onMessage, true);
  return { norm: norm, parse: parse, handlers: H };
})();
/* Возврат из внешнего сценария (Цифровой ID и т.п.): APK перехватывает переход на адрес с externalCallback=1 (как web_app_screen.dart в Komet)
   и вызывает эту функцию. Дальше: opcode 105 -> opcode 160 -> окно мини-приложения перезагружается новым адресом. */
/* «Сферум» и «Цифровой ID» — мини-приложения; их id приходят в конфиге входа (воркер: __mxNoteConfig), как в Komet (fetchSferum / fetchDigitalId) */
function launchMini(id, title, extra) {
  /* id → web-app-init → нативное окно (APK, как в Komet) или iframe-оверлей */
  var body = { botId: id };
  if (extra) {
    if (extra.startParam) body.startParam = extra.startParam;
    if (extra.chatId) body.chatId = extra.chatId;
  }
  return jpost('/api/web-app-init', body).then(function (r) {
    if (!r || !r.url) throw new Error('сервер не вернул адрес приложения');
    if (window.AndroidMiniAppWin && window.AndroidMiniAppWin.open) {
      window.AndroidMiniAppWin.open(r.url, title, Number(id) || 0);
      return;
    }
    miniHost(r.url);
    appOverlay(r.url);
  });
}
function entryIconName(icon) {
  /* https://st.max.ru/icons/sferum_with_padding.png → «sferum with padding» */
  var n = String(icon || '')
    .split('?')[0]
    .split('/')
    .pop()
    .replace(/\.[a-z0-9]+$/i, '')
    .replace(/[_-]+/g, ' ')
    .trim();
  return n || 'без названия';
}
var DIGITAL_BOT = 632; /* «Стикеры в MAX»: диалог 32375211 = id владельца 32375763 XOR 632 (скриншот владельца), start_param digitalid */
function openEntryApp(key, title) {
  toast('Открываем «' + title + '»…');
  var KEY = 'mx_entry_apps';
  rpc('entryApps')
    .then(function (e) {
      var saved = {};
      try {
        saved = JSON.parse(localStorage.getItem(KEY) || '{}') || {};
      } catch (x) {}
      var cur = {};
      if (e && e.sferum) cur.sferum = e.sferum;
      if (e && e.digital) cur.digital = e.digital;
      if (cur.sferum || cur.digital) {
        try {
          localStorage.setItem(KEY, JSON.stringify(Object.assign(saved, cur)));
        } catch (x) {}
      } /* запоминаем: после перезапуска воркера конфиг приходит не сразу */
      var id = cur[key] || saved[key],
        extra = null;
      if (!id && key === 'digital') {
        /* баннера «Цифровой ID» в конфиге нет — запускаем так, как бот «Стикеры в MAX» по кнопке «Подключить Цифровой ID»:
         web-app-init(бот 632, startParam 'digitalid', chatId = диалог с этим ботом = ваш id XOR 632) */
        id = DIGITAL_BOT;
        extra = { startParam: 'digitalid' };
        try {
          if (e && e.self) extra.chatId = Number(BigInt(e.self) ^ BigInt(DIGITAL_BOT));
        } catch (x) {}
      }
      if (!id)
        throw new Error(
          e && e.banners
            ? 'в конфиге аккаунта нет такого приложения. «Другие сервисы» покажут всё, что пришло'
            : 'конфиг ещё не получен, переподключитесь и попробуйте снова'
        );
      return launchMini(id, title, extra);
    })
    .catch(function (e) {
      toast(title + ': ' + ((e && e.message) || e));
    });
}
function appOverlay(url) {
  const old = document.querySelector('#mx-wa-overlay iframe');
  if (old) {
    old.src = url;
    return;
  }
  var box = document.createElement('div'),
    L = null;
  box.id = 'mx-wa-overlay';
  function close() {
    if (L) {
      var q = L;
      L = null;
      layerRelease(q);
    }
    box.remove();
  }
  box.style.cssText =
    'position:fixed;inset:0;z-index:2147483000;background:#0f1216;display:flex;flex-direction:column';
  var bar = document.createElement('div');
  bar.style.cssText = 'display:flex;justify-content:flex-end;gap:8px;padding:8px';
  var x = document.createElement('button');
  x.textContent = 'Закрыть';
  x.style.cssText =
    'padding:8px 14px;border:0;border-radius:10px;background:#3a4452;color:#fff;font-size:14px';
  x.onclick = close;
  var out = document.createElement('button');
  out.textContent = 'Снаружи';
  out.style.cssText = x.style.cssText;
  out.onclick = function () {
    window.open(f.src, '_blank', 'noopener');
  };
  var f = document.createElement('iframe');
  f.src = url;
  f.style.cssText = 'flex:1;border:0;width:100%';
  f.setAttribute('allow', 'clipboard-write');
  bar.appendChild(out);
  bar.appendChild(x);
  box.appendChild(bar);
  box.appendChild(f);
  document.body.appendChild(box);
  L = layerPush(function () {
    L = null;
    box.remove();
  }, false);
}
window.__mxExternalCallback = function (url) {
  var ok = false;
  try {
    ok = new URL(url).searchParams.get('externalCallback') === '1';
  } catch (e) {}
  if (!ok) return;
  toast('Завершаем вход…');
  jpost('/api/external-callback', { url: url }).then(
    function (r) {
      if (!r || !r.url) throw new Error('сервер не вернул адрес');
      try {
        if (
          window.AndroidMiniAppWin &&
          window.AndroidMiniAppWin.isOpen &&
          window.AndroidMiniAppWin.isOpen()
        ) {
          window.AndroidMiniAppWin.reload(r.url);
          return;
        }
      } catch (e) {}
      var fr = document.getElementsByTagName('iframe'),
        target = null;
      for (var i = 0; i < fr.length; i++) {
        var h = '';
        try {
          h = new URL(fr[i].src).hostname;
        } catch (e) {}
        if (h && h !== '127.0.0.1' && h !== 'localhost')
          target = fr[i]; /* окно мини-приложения (не наш legacy-iframe) */
      }
      if (target) target.src = r.url;
      else appOverlay(r.url);
    },
    function (e) {
      toast('Не удалось завершить вход: ' + ((e && e.message) || e));
    }
  );
};

export { appOverlay, openEntryApp };
