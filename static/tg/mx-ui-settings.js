import { S, closeAll, open, page } from './mx-ui-navigation.js';
import {
  btn,
  card,
  copy,
  errBox,
  field,
  flag,
  fmtSize,
  h,
  hint,
  icon,
  infoRow,
  jget,
  jpost,
  lsGet,
  lsSet,
  preference,
  row,
  sec,
  toast,
} from './mx-ui-components.js';
import { navRecord, navSelfTest } from './mx-ui-diagnostics.js';
import { openEntryApp } from './mx-ui-apps.js';
import { ghSync } from './mx-ui-webk.js';
import { legacyOpen } from './mx-ui-legacy.js';

S.invite = function () {
  var pg = page({ title: 'Пригласить друзей' });
  var url = 'https://github.com/suscersal/maxclient',
    text = 'Неофициальный клиент MAX — maxclient: ' + url;
  pg.body.appendChild(
    h(
      'div',
      { class: 'mxu-center' },
      h('div', { class: 'mxu-logo' }, icon('gift', 40)),
      h('div', { class: 't mxu-t', style: 'font-size:21px;margin-top:8px' }, 'Расскажите друзьям'),
      h('div', { class: 'mxu-s' }, 'Ссылка на репозиторий maxclient на GitHub')
    )
  );
  pg.body.appendChild(
    card(
      row({
        icon: 'link',
        title: url,
        onclick: function () {
          copy(url, 'Ссылка');
        },
      })
    )
  );
  pg.body.appendChild(
    h(
      'div',
      { class: 'mxu-btns', style: 'justify-content:center' },
      btn(
        'Поделиться',
        '',
        function () {
          if (navigator.share) navigator.share({ text: text, url: url }).catch(function () {});
          else copy(text, 'Ссылка');
        },
        'share'
      ),
      btn(
        'Скопировать',
        'ghost',
        function () {
          copy(text, 'Ссылка');
        },
        'copy'
      )
    )
  );
};

S.notifications = function () {
  var pg = page({ title: 'Уведомления' });
  function render() {
    pg.body.replaceChildren();
    var supported = 'Notification' in window,
      perm = supported ? Notification.permission : 'unsupported';
    var label =
      perm === 'granted'
        ? 'Включены'
        : perm === 'denied'
          ? 'Заблокированы в браузере'
          : perm === 'unsupported'
            ? 'Недоступны в этом окружении'
            : 'Выключены';
    pg.body.appendChild(sec('Push-уведомления'));
    pg.body.appendChild(
      card(
        row({ icon: 'bell', title: 'Уведомления о сообщениях', sub: label }),
        preference('maxclient_notif_preview', 'Текст в уведомлениях', {
          icon: 'bell',
          sub: 'Показывать превью сообщения в push',
          enabled: true,
        })
      )
    );
    var bs = h('div', { class: 'mxu-btns' });
    if (perm === 'default') bs.appendChild(btn('Включить push', '', enablePush, 'bell'));
    if (perm === 'granted')
      bs.appendChild(
        btn(
          'Тестовое уведомление',
          'ghost',
          function () {
            jpost('/api/push/test').then(
              function () {
                toast('Тестовое уведомление отправлено');
              },
              function (e) {
                toast('Ошибка: ' + e.message);
              }
            );
          },
          'bell'
        )
      );
    pg.body.appendChild(bs);
    pg.body.appendChild(
      hint(
        perm === 'unsupported'
          ? 'В Android-приложении уведомления приходят через нативный push-канал — отдельно включать их здесь не нужно.'
          : perm === 'denied'
            ? 'Разрешите уведомления для этого сайта в настройках браузера и откройте экран снова.'
            : 'Работает без Firebase — стандартный Web Push через bridge.py. Нужен HTTPS и pip install pywebpush на сервере.'
      )
    );
  }
  function enablePush() {
    Notification.requestPermission().then(function (perm) {
      if (perm !== 'granted') {
        render();
        return toast('Разрешение не выдано');
      }
      initWebPush().then(
        function () {
          toast('Push-уведомления включены');
          render();
        },
        function (e) {
          toast('Push недоступен: ' + e.message);
          render();
        }
      );
    });
  }
  function initWebPush() {
    if (!('serviceWorker' in navigator) || !('PushManager' in window))
      return Promise.reject(new Error('Web Push не поддерживается'));
    return navigator.serviceWorker.register('/sw.js').then(function (reg) {
      return reg.pushManager.getSubscription().then(function (ex) {
        if (ex) return ex;
        return jget('/api/push/vapid-public-key')
          .then(function (k) {
            return reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: k.publicKey });
          })
          .then(function (sub) {
            return jpost('/api/push/subscribe', sub.toJSON()).then(function () {
              return sub;
            });
          });
      });
    });
  }
  render();
};

S.data = function () {
  var pg = page({ title: 'Данные и безопасность' });
  pg.body.appendChild(
    card(
      row({
        icon: 'db',
        title: 'Использование памяти',
        sub: 'Кэш картинок и файлов',
        chev: 1,
        onclick: function () {
          open('storage');
        },
      }),
      row({
        icon: 'shield',
        title: 'Скам-проверка (ИИ)',
        sub: 'Проверка входящих сообщений',
        chev: 1,
        onclick: function () {
          open('scam');
        },
      })
    )
  );
};

S.storage = function () {
  var pg = page({ title: 'Использование памяти' });
  function render() {
    pg.body.replaceChildren();
    var estRow = row({ icon: 'db', title: 'Занято на устройстве', value: '…' });
    pg.body.appendChild(sec('Браузер'));
    pg.body.appendChild(card(estRow));
    if (navigator.storage && navigator.storage.estimate)
      navigator.storage
        .estimate()
        .then(function (e) {
          estRow.querySelector('.mxu-v').textContent =
            fmtSize(e.usage) + (e.quota ? ' из ' + fmtSize(e.quota) : '');
        })
        .catch(function () {
          estRow.querySelector('.mxu-v').textContent = '—';
        });
    var cc = card();
    pg.body.appendChild(sec('Кэш файлов Web K'));
    pg.body.appendChild(cc);
    if (window.caches)
      caches.keys().then(function (names) {
        if (!names.length) cc.appendChild(row({ title: 'Кэш пуст' }));
        names.forEach(function (n) {
          var r = row({
            icon: 'image',
            title: n,
            value: '…',
            onclick: function () {
              if (confirm('Очистить «' + n + '»? Файлы скачаются заново при необходимости.'))
                caches.delete(n).then(function () {
                  toast('Очищено');
                  render();
                });
            },
          });
          cc.appendChild(r);
          caches
            .open(n)
            .then(function (c) {
              return c.keys();
            })
            .then(function (k) {
              r.querySelector('.mxu-v').textContent = k.length + ' шт.';
            });
        });
      });
    pg.body.appendChild(
      hint(
        'Нажмите на кэш, чтобы очистить его. Сами сообщения не удаляются — медиа скачается заново при открытии.'
      )
    );
    pg.body.appendChild(sec('Кэш картинок bridge'));
    var br = row({ icon: 'db', title: 'Аватарки и стикеры на диске', value: '…' });
    pg.body.appendChild(card(br));
    jget('/api/img-cache').then(
      function (d) {
        br.querySelector('.mxu-v').textContent = fmtSize(d.bytes) + ' · ' + d.files + ' шт.';
      },
      function () {
        br.querySelector('.mxu-v').textContent = 'недоступно';
      }
    );
    pg.body.appendChild(
      h(
        'div',
        { class: 'mxu-btns' },
        btn(
          'Очистить кэш картинок',
          'danger',
          function () {
            if (confirm('Очистить дисковый кэш картинок bridge?'))
              jpost('/api/img-cache/clear').then(
                function () {
                  toast('Кэш картинок очищен');
                  render();
                },
                function (e) {
                  toast('Ошибка: ' + e.message);
                }
              );
          },
          'trash'
        )
      )
    );
    pg.body.appendChild(
      hint(
        'Диск bridge хранит аватарки и превью, чтобы после перезапуска они не качались с серверов MAX заново (лимит 150 МБ).'
      )
    );
  }
  render();
};

S.device = function () {
  var pg = page({ title: 'Устройство' });
  function render() {
    pg.spin();
    jget('/api/device-settings').then(
      function (d) {
        pg.body.replaceChildren();
        pg.body.appendChild(
          hint(
            'Эти данные передаются серверу MAX при подключении (какое устройство и версию системы «видит» сервер). Смена профиля или идентификатора устройства не требует новой авторизации; применится со следующего подключения.'
          )
        );
        pg.body.appendChild(sec('Профиль устройства'));
        var c = card();
        Object.keys(d.profiles || {}).forEach(function (id) {
          var rw = row({
            radio: 1,
            sel: d.profile === id,
            title: d.profiles[id],
            onclick: function () {
              jpost('/api/device-settings', { profile: id }).then(
                function () {
                  toast('Профиль изменён');
                  render();
                },
                function (e) {
                  toast('Ошибка: ' + e.message);
                }
              );
            },
          });
          c.appendChild(rw);
        });
        pg.body.appendChild(c);
        pg.body.appendChild(
          card(infoRow('Идентификатор устройства', d.deviceId || '—', { copy: !!d.deviceId }))
        );
        pg.body.appendChild(
          h(
            'div',
            { class: 'mxu-btns' },
            btn(
              'Пересоздать идентификатор',
              'danger',
              function () {
                jpost('/api/device-settings/regenerate').then(
                  function () {
                    toast('Идентификатор устройства пересоздан');
                    render();
                  },
                  function (e) {
                    toast('Ошибка: ' + e.message);
                  }
                );
              },
              'refresh'
            )
          )
        );
        pg.body.appendChild(sec('Каталог Google Play'));
        var inp = h('input', { type: 'text', placeholder: 'Модель: Redmi, Galaxy, Poco…' });
        pg.body.appendChild(
          card(
            field(
              d.catalogCount > 0
                ? 'В каталоге ' + d.catalogCount.toLocaleString('ru-RU') + ' устройств'
                : 'Каталог ещё скачивается — обновите через минуту',
              inp
            )
          )
        );
        const results = card();
        pg.body.append(results);
        let timer;
        inp.addEventListener('input', () => {
          clearTimeout(timer);
          results.replaceChildren();
          const q = inp.value.trim();
          if (q.length < 2) return;
          timer = setTimeout(async () => {
            if (!inp.isConnected) return;
            try {
              const { matches } = await jget('/api/device-catalog?' + new URLSearchParams({ q, limit: 30 }));
              if (inp.value.trim() !== q) return;
              results.replaceChildren(
                ...matches.map((name) =>
                  row({
                    title: name,
                    onclick: () =>
                      jpost('/api/device-settings', { customDeviceName: name }).then(
                        () => {
                          toast('Выбрано: ' + name);
                          render();
                        },
                        (e) => toast(e.message)
                      ),
                  })
                )
              );
              if (!matches.length) results.append(row({ title: 'Ничего не найдено' }));
            } catch (e) {
              if (inp.value.trim() === q) results.replaceChildren(errBox(e));
            }
          }, 250);
        });
        if (d.profile === 'custom' && d.customDeviceName)
          pg.body.appendChild(hint('Сейчас выбрано из каталога: ' + d.customDeviceName));
        pg.body.appendChild(
          h(
            'div',
            { class: 'mxu-btns' },
            btn(
              'Обновить каталог',
              'ghost',
              function () {
                jpost('/api/device-catalog/refresh').then(
                  function () {
                    toast('Обновление идёт в фоне, поиск заработает через 10–20 с');
                  },
                  function (e) {
                    toast('Ошибка: ' + e.message);
                  }
                );
              },
              'refresh'
            )
          )
        );
      },
      function (e) {
        pg.body.replaceChildren();
        pg.body.appendChild(errBox(e));
      }
    );
  }
  render();
};

S.scam = function () {
  var pg = page({ title: 'Скам-проверка' });
  var timer = 0;
  function render() {
    clearTimeout(timer);
    if (!pg.el.isConnected) return;
    Promise.all([
      jget('/api/scam-check/settings'),
      jget('/api/scam-check/models').catch(function () {
        return { models: [] };
      }),
      jget('/api/scam-check/model-status').catch(function () {
        return {};
      }),
    ]).then(
      function (r) {
        var cfg = r[0],
          models = r[1].models || [],
          ms = r[2];
        pg.body.replaceChildren();
        pg.body.appendChild(
          hint(
            'Проверка новых сообщений на скам и мошенничество ИИ-моделью. На Android модель работает прямо в приложении (скачивается один раз после включения) — текст сообщений никуда не отправляется.'
          )
        );
        var enabled = !!cfg.enabled,
          model = cfg.onDeviceModelId,
          url = h('input', {
            type: 'text',
            value: cfg.url || '',
            placeholder: 'http://localhost:11434/v1/chat/completions',
          }),
          mdl = h('input', { type: 'text', value: cfg.model || '', placeholder: 'llama3.1' });
        pg.body.appendChild(
          card(
            row({
              icon: 'shield',
              title: 'Включить проверку',
              toggle: {
                on: enabled,
                onchange: function (v) {
                  enabled = v;
                  save();
                },
              },
            })
          )
        );
        if (models.length) {
          pg.body.appendChild(sec('Модель на устройстве'));
          var mc = card();
          models.forEach(function (m) {
            mc.appendChild(
              row({
                radio: 1,
                sel: m.id === (model || r[1].current),
                title: m.label,
                sub: m.downloaded ? 'скачана' : 'не скачана',
                onclick: function () {
                  model = m.id;
                  save();
                },
              })
            );
          });
          pg.body.appendChild(mc);
        }
        var status = !ms.onDeviceSupported
          ? 'On-device модель недоступна (не Android-сборка) — используется внешний сервер ниже.'
          : ms.modelReady
            ? '✅ Модель на устройстве готова, проверка работает автоматически.'
            : ms.downloading
              ? '⏳ Скачивание модели' +
                (ms.totalBytes ? ': ' + Math.round((ms.downloadedBytes / ms.totalBytes) * 100) + '%' : '…')
              : ms.error
                ? '❌ Ошибка загрузки: ' + ms.error
                : ms.llmInitError
                  ? '❌ Не удалось запустить модель: ' + ms.llmInitError
                  : 'Модель ещё не скачана.';
        pg.body.appendChild(hint(status));
        if (ms.downloading && ms.totalBytes)
          pg.body.appendChild(
            h(
              'div',
              { class: 'mxu-bar-prog' },
              h('i', { style: 'width:' + Math.round((ms.downloadedBytes / ms.totalBytes) * 100) + '%' })
            )
          );
        if (ms.onDeviceSupported) {
          var bs = h('div', { class: 'mxu-btns' });
          if (ms.modelReady)
            bs.appendChild(
              btn(
                'Удалить модель',
                'danger',
                function () {
                  jget('/api/scam-check/model', { method: 'DELETE' }).then(function () {
                    toast('Модель удалена');
                    render();
                  });
                },
                'trash'
              )
            );
          else if (!ms.downloading)
            bs.appendChild(
              btn(
                'Скачать заново',
                'ghost',
                function () {
                  jpost('/api/scam-check/model/redownload').then(function () {
                    toast('Загрузка запущена');
                    render();
                  });
                },
                'refresh'
              )
            );
          pg.body.appendChild(bs);
        }
        pg.body.appendChild(sec('Внешний сервер (для десктопа)'));
        pg.body.appendChild(card(field('Адрес API', url), field('Имя модели', mdl)));
        pg.body.appendChild(
          h(
            'div',
            { class: 'mxu-btns' },
            btn(
              'Сохранить',
              '',
              function () {
                save();
              },
              'check'
            )
          )
        );
        pg.body.appendChild(
          hint(
            'Чтобы проверить конкретный чат — используйте классический интерфейс: профиль собеседника → «Проверить чат на скам».'
          )
        );
        function save() {
          jpost('/api/scam-check/settings', {
            enabled: enabled,
            url: url.value.trim(),
            model: mdl.value.trim(),
            onDeviceModelId: model || undefined,
          }).then(
            function () {
              toast('Сохранено');
              render();
            },
            function (e) {
              toast('Ошибка: ' + e.message);
            }
          );
        }
        if (ms.downloading && pg.el.isConnected) timer = setTimeout(render, 2000);
      },
      function (e) {
        pg.body.replaceChildren();
        pg.body.appendChild(errBox(e));
      }
    );
  }
  pg.spin();
  render();
};

S.about = function () {
  var pg = page({ title: 'О приложении' });
  var v = h('div', { class: 'mxu-s' }, 'Версия: загрузка…'),
    hf = h('div', { class: 'mxu-s' }, 'Пакет обновлений: загрузка…');
  pg.body.appendChild(
    h(
      'div',
      { class: 'mxu-center' },
      h('div', { class: 'mxu-logo' }, 'M'),
      h('div', { class: 'mxu-t', style: 'font-size:22px;margin-top:8px' }, 'MAX Client'),
      v,
      hf
    )
  );
  jget('/api/app-version').then(
    function (d) {
      v.textContent =
        d.versionCode != null
          ? 'Версия ' +
            d.versionName +
            ' (сборка ' +
            d.versionCode +
            ') — ' +
            (d.platform === 'android' ? 'Android' : 'десктоп')
          : 'Версия ' + d.versionName + ' — ' + (d.platform === 'android' ? 'Android' : 'десктоп');
    },
    function () {
      v.textContent = 'Версия: не удалось определить';
    }
  );
  jget('/api/hotfix-version').then(
    function (d) {
      var cur = d.current || 'не установлен';
      hf.textContent = !d.latest
        ? 'Пакет обновлений: ' + cur + ' (последнюю версию проверить не удалось)'
        : d.upToDate
          ? 'Пакет обновлений: ' + cur + ' ✅ актуальный'
          : 'Пакет обновлений: ' + cur + ' → доступен ' + d.latest + ' ⚠️';
    },
    function () {
      hf.textContent = 'Пакет обновлений: не удалось определить';
    }
  );
  function ext(u) {
    return function () {
      window.open(u, '_blank', 'noopener');
    };
  }
  pg.body.appendChild(
    card(
      row({
        icon: 'link',
        title: 'Репозиторий на GitHub',
        chev: 1,
        onclick: ext('https://github.com/suscersal/maxclient'),
      }),
      row({
        icon: 'refresh',
        title: 'Проверить обновления',
        sub: 'Версии на GitHub',
        chev: 1,
        onclick: ext('https://github.com/suscersal/maxclient/releases/latest'),
      })
    )
  );

  var b = '';
  try {
    b = localStorage.getItem('mx_tg_build') || '';
  } catch (e) {}
  if (b) pg.body.appendChild(hint('Сборка интерфейса /tg/: ' + b));
};

/* код-пароль (по Komet 0.5.22: lock/*)
   Экран блокировки на 4 цифры: при запуске и при возврате во вкладку/приложение (с задержкой). Хэш SHA-256 + соль в localStorage. */
var PC_KEY = 'maxclient_passcode',
  pcEl = null,
  hiddenAt = 0;
function pcGet() {
  try {
    return JSON.parse(localStorage.getItem(PC_KEY) || 'null');
  } catch (e) {
    return null;
  }
}
function pcSave(c) {
  try {
    localStorage.setItem(PC_KEY, JSON.stringify(c));
  } catch (e) {}
}
function pcHash(code, salt) {
  var data = new TextEncoder().encode(salt + ':' + code);
  if (window.crypto && crypto.subtle)
    return crypto.subtle.digest('SHA-256', data).then(function (b) {
      return [].map
        .call(new Uint8Array(b), function (x) {
          return ('0' + x.toString(16)).slice(-2);
        })
        .join('');
    });
  var hs = 5381,
    i;
  for (i = 0; i < data.length; i++) hs = ((hs * 33) ^ data[i]) >>> 0;
  return Promise.resolve('f' + hs);
}
function pcAsk(o) {
  var code = '',
    el = h('div', { class: 'mxu-pc' }),
    dots = h('div', { class: 'mxu-pc-dots' }),
    sub = h('div', { class: 'mxu-pc-sub' }, o.sub || ''),
    keys = h('div', { class: 'mxu-pc-keys' });
  function paint() {
    dots.replaceChildren();
    for (var i = 0; i < 4; i++) dots.appendChild(h('span', { class: i < code.length ? 'on' : '' }));
  }
  var api = {
    close: function () {
      el.remove();
    },
    sub: function (t) {
      sub.textContent = t;
    },
    reset: function () {
      code = '';
      paint();
    },
    shake: function () {
      el.classList.add('shake');
      setTimeout(function () {
        el.classList.remove('shake');
        api.reset();
      }, 350);
    },
  };
  function press(d) {
    if (code.length >= 4) return;
    code += d;
    paint();
    if (code.length === 4) {
      var c = code;
      setTimeout(function () {
        o.onCode(c, api);
      }, 80);
    }
  }
  ['1', '2', '3', '4', '5', '6', '7', '8', '9', '', '0', '⌫'].forEach(function (k) {
    keys.appendChild(
      k === ''
        ? h('span')
        : h(
            'button',
            {
              onclick: function () {
                if (k === '⌫') {
                  code = code.slice(0, -1);
                  paint();
                } else press(k);
              },
            },
            k
          )
    );
  });
  el.append(icon('lock', 40), h('div', { class: 'mxu-pc-t' }, o.title), sub, dots, keys);
  if (o.cancel)
    el.appendChild(
      h(
        'button',
        {
          class: 'mxu-pc-x',
          onclick: function () {
            api.close();
            o.cancel();
          },
        },
        'Отмена'
      )
    );
  paint();
  document.body.appendChild(el);
  return api;
}
function pcLock() {
  var cfg = pcGet();
  if (!cfg || pcEl) return;
  pcEl = pcAsk({
    title: 'Введите код-пароль',
    onCode: function (c, api) {
      pcHash(c, cfg.salt).then(function (hh) {
        if (hh === cfg.hash) {
          api.close();
          pcEl = null;
        } else {
          api.sub('Неверный код');
          api.shake();
        }
      });
    },
  });
}
function pcVerify(then) {
  var cfg = pcGet();
  if (!cfg) return then();
  pcAsk({
    title: 'Введите текущий код',
    cancel: function () {},
    onCode: function (c, api) {
      pcHash(c, cfg.salt).then(function (hh) {
        if (hh === cfg.hash) {
          api.close();
          then();
        } else {
          api.sub('Неверный код');
          api.shake();
        }
      });
    },
  });
}
function pcSet(done) {
  var first = null;
  pcAsk({
    title: 'Новый код-пароль',
    sub: 'Введите 4 цифры',
    cancel: function () {},
    onCode: function (c, api) {
      if (first == null) {
        first = c;
        api.reset();
        api.sub('Повторите код');
        return;
      }
      if (c !== first) {
        first = null;
        api.sub('Коды не совпали, начните заново');
        api.shake();
        return;
      }
      var salt = Math.random().toString(36).slice(2),
        old = pcGet() || {};
      pcHash(c, salt).then(function (hh) {
        pcSave({ salt: salt, hash: hh, delay: old.delay || 0 });
        api.close();
        done();
      });
    },
  });
}
S.passcode = function () {
  var pg = page({ title: 'Код-пароль' });
  function render() {
    pg.body.replaceChildren();
    var cfg = pcGet();
    if (!cfg) {
      pg.body.appendChild(
        card(
          row({
            icon: 'lock',
            title: 'Включить код-пароль',
            sub: '4 цифры при запуске и при возврате в приложение',
            chev: 1,
            onclick: function () {
              pcSet(function () {
                toast('Код-пароль включён');
                render();
              });
            },
          })
        )
      );
    } else {
      pg.body.appendChild(
        card(
          row({
            icon: 'lock',
            title: 'Изменить код',
            chev: 1,
            onclick: function () {
              pcVerify(function () {
                pcSet(function () {
                  toast('Код изменён');
                  render();
                });
              });
            },
          }),
          row({
            icon: 'trash',
            title: 'Отключить код-пароль',
            danger: true,
            chev: 1,
            onclick: function () {
              pcVerify(function () {
                try {
                  localStorage.removeItem(PC_KEY);
                } catch (e) {}
                toast('Код-пароль отключён');
                render();
              });
            },
          })
        )
      );
      pg.body.appendChild(sec('Блокировать'));
      pg.body.appendChild(
        card(
          [
            [0, 'Сразу при возврате'],
            [60, 'Через 1 минуту'],
            [300, 'Через 5 минут'],
            [3600, 'Через 1 час'],
          ].map(function (d) {
            return row({
              title: d[1],
              radio: 1,
              sel: (cfg.delay || 0) === d[0],
              onclick: function () {
                cfg.delay = d[0];
                pcSave(cfg);
                render();
              },
            });
          })
        )
      );
    }
    pg.body.appendChild(
      hint('Это защита экрана на этом устройстве: интерфейс закрывается, но данные браузера не шифруются.')
    );
  }
  render();
};
function pcInit() {
  pcLock();
  document.addEventListener('visibilitychange', function () {
    var cfg = pcGet();
    if (!cfg) return;
    if (document.hidden) hiddenAt = Date.now();
    else if (hiddenAt && Date.now() - hiddenAt >= (cfg.delay || 0) * 1000) pcLock();
  });
}

var snow = { cv: null, raf: 0, onresize: null };

/* сезонный снег (по Komet 0.5.24: seasonal_snow.dart)
   Лёгкий снег с 1 декабря по 3 января; можно включить/выключить в «Ещё». */
function snowSeason() {
  var d = new Date();
  return d.getMonth() === 11 || (d.getMonth() === 0 && d.getDate() <= 3);
}
function snowWanted() {
  var v = lsGet('maxclient_snow', '');
  return v === '1' || (v !== '0' && snowSeason());
}
function snowStop() {
  cancelAnimationFrame(snow.raf);
  snow.raf = 0;
  if (snow.onresize) {
    removeEventListener('resize', snow.onresize);
    snow.onresize = null;
  }
  if (snow.cv) {
    snow.cv.remove();
    snow.cv = null;
  }
}
function snowStart() {
  if (snow.cv || !document.body) return;
  if (
    window.matchMedia &&
    matchMedia('(prefers-reduced-motion: reduce)').matches &&
    lsGet('maxclient_snow', '') !== '1'
  )
    return;
  var cv = h('canvas', { class: 'mxu-snow' }),
    cx = cv.getContext('2d'),
    W = 0,
    H = 0,
    fl = [],
    n,
    i;
  function size() {
    W = cv.width = innerWidth;
    H = cv.height = innerHeight;
  }
  size();
  snow.onresize = size;
  addEventListener('resize', size);
  n = Math.max(24, Math.min(70, Math.round(innerWidth / 18)));
  for (i = 0; i < n; i++)
    fl.push({
      x: Math.random() * W,
      y: Math.random() * H,
      r: 1 + Math.random() * 2.2,
      v: 0.4 + Math.random() * 0.9,
      p: Math.random() * 6.28,
    });
  function tick() {
    snow.raf = requestAnimationFrame(tick);
    if (document.hidden) return;
    cx.clearRect(0, 0, W, H);
    cx.fillStyle = 'rgba(255,255,255,.85)';
    fl.forEach(function (f) {
      f.y += f.v;
      f.p += 0.01;
      f.x += Math.sin(f.p) * 0.35;
      if (f.y > H + 4) {
        f.y = -4;
        f.x = Math.random() * W;
      }
      cx.beginPath();
      cx.arc(f.x, f.y, f.r, 0, 6.283);
      cx.fill();
    });
  }
  document.body.appendChild(cv);
  snow.cv = cv;
  tick();
}
pcInit();
if (snowWanted()) snowStart();

S.gif = function () {
  var pg = page({ title: 'Просмотр GIF' });
  var img = h('img', { class: 'mxu-gif', alt: '', src: '/loading.gif' });
  var miss = h('div', { class: 'mxu-err', style: 'display:none' }, 'Файл /loading.gif не найден');
  img.onerror = function () {
    img.style.display = 'none';
    miss.style.display = 'block';
  };
  pg.body.appendChild(img);
  pg.body.appendChild(miss);
};

function debugEnabled() {
  return flag('maxclient_tg_debug', false) && flag('mx_dbg_btn', true);
}

function setDebugEnabled(enabled) {
  lsSet('maxclient_tg_debug', enabled ? '1' : '0');
  try {
    localStorage.removeItem('mx_dbg_btn');
  } catch {
    /* Хранилище недоступно. */
  }
  showDebugToggle(enabled);
}

function showDebugToggle(enabled) {
  document.getElementById('debugConsoleToggle')?.classList.toggle('mx-floating', enabled);
}

showDebugToggle(debugEnabled());

S.debug = function () {
  var pg = page({ title: 'Отладка' });

  pg.body.appendChild(
    card(
      preference('maxclient_log_panel_enabled', 'Панель логов', { restart: true }),
      preference('maxclient_debug_dump_enabled', 'Дамп отладки', {
        sub: 'Сохранять подробный дамп запросов',
        restart: true,
      }),

      row({
        icon: 'bug',
        title: 'Кнопка отладочной консоли',
        sub: 'Показывать поверх интерфейса',
        toggle: { on: debugEnabled(), onchange: setDebugEnabled },
      }),

      row({
        icon: 'bug',
        title: 'Открыть консоль',
        chev: 1,
        onclick: function () {
          var b = document.getElementById('debugConsoleToggle');
          if (b) {
            closeAll(function () {
              if (b.getAttribute('aria-expanded') !== 'true') b.click();
            });
          } else toast('Консоль недоступна');
        },
      }),
      row({
        icon: 'info',
        title: 'Журнал bridge (pylog)',
        sub: 'Последние строки логов сервера',
        chev: 1,
        onclick: function () {
          window.open('/api/debug/pylog', '_blank');
        },
      }),
      row({
        icon: 'bug',
        title: 'Проверка навигации',
        sub: 'Открывает все экраны MAX и проверяет кнопку «Назад»',
        chev: 1,
        onclick: function () {
          navSelfTest();
        },
      }),
      row({
        icon: 'bug',
        title: 'Запись навигации (60 с)',
        sub: 'Включите, воспроизведите проблему (выбор сообщений → «Назад»), дождитесь отчёта',
        chev: 1,
        onclick: function () {
          navRecord(60);
        },
      }),
      row({
        icon: 'info',
        title: 'Мой ID',
        sub: 'Копирует ваш MAX ID — для реестра поддержавших',
        chev: 1,
        onclick: function () {
          window.__mxBadgeIds.mine();
        },
      }),
      row({
        icon: 'info',
        title: 'ID человека из открытого чата',
        sub: 'Откройте чат с ним, затем сюда: копирует его ID для реестра',
        chev: 1,
        onclick: function () {
          window.__mxBadgeIds.chat();
        },
      })
    )
  );
  pg.body.appendChild(
    hint(
      'Строки «sync: …», «stories: …», «deleted: …» и «e2e: …» в консоли показывают, где тратится время при старте и что происходит с историями и шифрованием.'
    )
  );
};

S.more = function () {
  var pg = page({ title: 'Дополнительно' });
  pg.body.appendChild(
    card(
      row({
        icon: 'image',
        title: 'Тема оформления',
        chev: 1,
        onclick: function () {
          open('themes');
        },
      }),
      row({
        icon: 'device',
        title: 'Устройства',
        sub: 'Активные сеансы аккаунта',
        chev: 1,
        onclick: function () {
          open('sessions');
        },
      }),
      row({
        icon: 'shield',
        title: 'Данные и безопасность',
        sub: 'Память, скам-проверка',
        chev: 1,
        onclick: function () {
          open('data');
        },
      })
    )
  );
  pg.body.appendChild(sec('Сервисы MAX'));
  pg.body.appendChild(
    card(
      row({
        icon: 'info',
        title: 'Сферум',
        sub: 'Школьная платформа MAX',
        chev: 1,
        onclick: function () {
          openEntryApp('sferum', 'Сферум');
        },
      }),
      row({
        icon: 'link',
        title: 'Цифровой ID',
        sub: 'Документы и вход через Госуслуги',
        chev: 1,
        onclick: function () {
          openEntryApp('digital', 'Цифровой ID');
        },
      }),
      row({
        icon: 'info',
        title: 'Другие сервисы',
        sub: 'Приложения, доступные вашему аккаунту',
        chev: 1,
        onclick: function () {
          open('entryApps');
        },
      })
    )
  );
  pg.body.appendChild(sec('Общее'));
  pg.body.appendChild(
    card(
      row({
        icon: 'db',
        title: 'Облачное хранилище',
        sub: 'Файлы в скрытой группе',
        chev: 1,
        onclick: function () {
          open('cloud');
        },
      }),
      row({
        icon: 'gift',
        title: 'Снег',
        sub: 'Лёгкий снег с 1 декабря по 3 января',
        toggle: {
          on: snowWanted(),
          onchange: function (v) {
            lsSet('maxclient_snow', v ? '1' : '0');
            if (v) snowStart();
            else snowStop();
          },
        },
      }),
      row({
        icon: 'lock',
        title: 'Код-пароль',
        sub: pcGet() ? 'Включён' : 'Выключен',
        chev: 1,
        onclick: function () {
          open('passcode');
        },
      }),
      row({
        icon: 'eyeoff',
        title: 'Анти-прочтение',
        sub: 'Читать локально; «прочитано» уходит только после ответа или реакции',
        toggle: {
          on: lsGet('maxclient_antiread', '0') === '1',
          onchange: function (v) {
            lsSet('maxclient_antiread', v ? '1' : '0');
            ghSync();
            toast(v ? 'Анти-прочтение включено' : 'Анти-прочтение выключено');
          },
        },
      }),
      row({
        icon: 'check',
        title: 'Отправить отложенные «прочитано»',
        chev: 1,
        onclick: function () {
          jpost('/api/ghost/reveal').then(
            function (r) {
              toast(r.sent ? 'Отправлено: ' + r.sent : 'Отложенных отметок нет');
            },
            function (e) {
              toast('Ошибка: ' + e.message);
            }
          );
        },
      }),
      row({
        icon: 'image',
        title: 'Просмотр GIF',
        chev: 1,
        onclick: function () {
          open('gif');
        },
      }),
      row({
        icon: 'bug',
        title: 'Отладка',
        chev: 1,
        onclick: function () {
          open('debug');
        },
      }),
      row({
        icon: 'info',
        title: 'О приложении',
        chev: 1,
        onclick: function () {
          open('about');
        },
      })
    )
  );
  pg.body.appendChild(sec('Только в классическом интерфейсе'));
  pg.body.appendChild(
    card(
      row({
        icon: 'bot',
        title: 'Кастомные боты',
        sub: 'Чаты с локальными ботами живут в классическом чате',
        chev: 1,
        onclick: function () {
          legacyOpen('bots', 'Кастомные боты');
        },
      }),
      row({
        icon: 'classic',
        title: 'Переключиться на классический интерфейс',
        chev: 1,
        onclick: function () {
          legacyOpen('switchClassic', 'Классический интерфейс');
        },
      })
    )
  );
};

/* Устройства (сеансы аккаунта) */
S.sessions = function () {
  var pg = page({ title: 'Устройства' });
  function when(t) {
    if (!t) return '';
    var d = new Date(t > 1e11 ? t : t * 1000);
    return isNaN(d)
      ? ''
      : d.toLocaleString('ru-RU', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' });
  }
  function srow(x) {
    return row({
      icon: 'device',
      title: x.client || 'Устройство',
      sub: [x.info, x.location, when(x.time)].filter(Boolean).join(' · '),
    });
  }
  function render() {
    pg.spin();
    jget('/api/sessions').then(
      function (d) {
        pg.body.replaceChildren();
        var list = d.sessions || [],
          cur = list.filter(function (x) {
            return x.current;
          }),
          rest = list.filter(function (x) {
            return !x.current;
          });
        if (cur.length) {
          pg.body.appendChild(sec('Это устройство'));
          pg.body.appendChild(card(cur.map(srow)));
        }
        pg.body.appendChild(sec('Другие сеансы'));
        pg.body.appendChild(rest.length ? card(rest.map(srow)) : hint('Других активных сеансов нет.'));
        pg.body.appendChild(
          h(
            'div',
            { class: 'mxu-btns' },
            btn(
              'Выйти на всех устройствах, кроме этого',
              'danger',
              function () {
                if (!confirm('Завершить все сеансы, кроме текущего?')) return;
                jpost('/api/sessions/close').then(
                  function () {
                    toast('Другие сеансы завершены');
                    render();
                  },
                  function (e) {
                    toast('Ошибка: ' + e.message);
                  }
                );
              },
              'trash'
            )
          )
        );
        pg.body.appendChild(
          hint('Если вход с неизвестного устройства — не ваш, завершите остальные сеансы.')
        );
        pg.body.appendChild(sec('Клиент'));
        pg.body.appendChild(
          card(
            row({
              icon: 'device',
              title: 'Протокол клиента',
              sub: 'Как клиент представляется серверу MAX',
              chev: 1,
              onclick: function () {
                open('device');
              },
            })
          )
        );
      },
      function (e) {
        pg.body.replaceChildren();
        pg.body.appendChild(errBox(e));
      }
    );
  }
  render();
};
