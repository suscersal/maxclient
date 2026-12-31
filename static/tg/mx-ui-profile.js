import {
  avatar,
  card,
  copy,
  errBox,
  fmtDate,
  fmtSize,
  h,
  hashColor,
  hint,
  icon,
  imgUrl,
  infoRow,
  row,
  sec,
  toast,
} from './mx-ui-components.js';
import { S, back, closeAll, open, page, showMenu } from './mx-ui-navigation.js';
import { rpc } from './mx-ui-rpc.js';
import { chooseChatTheme } from './mx-ui-chat-theme.js';
import { exportChat } from './mx-ui-export.js';
import { openSchedule } from './mx-ui-schedule.js';
import { admManage } from './mx-ui-admin.js';

function hero(o) {
  var w = h('div', { class: 'mxu-hero' });
  var ph = h(
    'div',
    { class: 'mxu-hero-ph', style: 'background:' + hashColor(o.title || '?') },
    (o.title || '?').trim().charAt(0).toUpperCase()
  );
  w.appendChild(ph);
  if (o.photo) {
    var img = h('img', { alt: '', src: imgUrl(o.photo) });
    img.onerror = function () {
      if (o.photoSmall && img.dataset.fb !== '1') {
        img.dataset.fb = '1';
        img.src = imgUrl(o.photoSmall);
      } else img.remove();
    };
    w.appendChild(img);
  }
  var top = h(
    'div',
    { class: 'mxu-hero-top' },
    h('button', { class: 'mxu-fab', 'aria-label': 'Назад', onclick: back }, icon('back')),
    h('div', null, o.right || null)
  );
  var sub = h('div', { class: 'mxu-sub' });
  if (o.dot) sub.appendChild(h('span', { class: 'mxu-dot' }));
  if (o.subText) sub.appendChild(h('span', null, o.subText));
  var meta = h(
    'div',
    { class: 'mxu-hero-meta' },
    h(
      'div',
      Object.assign({ class: 'mxu-name' }, o.userId != null ? { 'data-mxb-user': String(o.userId) } : {}),
      o.title || ''
    ),
    sub
  );
  w.appendChild(top);
  w.appendChild(meta);
  w.sub = sub;
  return w;
}

/* профиль: общие куски */
function presenceText(p) {
  if (!p) return '';
  if (p.k === 'online') return { text: 'онлайн', dot: true };
  if (p.k === 'offline' && p.t) {
    var d = new Date(p.t),
      now = new Date(),
      same = d.toDateString() === now.toDateString();
    return {
      text:
        'был(-а) ' +
        (same
          ? 'в ' + d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })
          : d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' })),
    };
  }
  return { text: 'был(-а) недавно' };
}
function maskPhone(ph) {
  var d = String(ph || '').replace(/\D/g, '');
  if (!d) return '';
  return '+' + d.slice(0, d.length > 10 ? d.length - 10 : 1) + ' ••• ••• ••-' + d.slice(-2);
}
function fullPhone(ph) {
  var d = String(ph || '').replace(/\D/g, '');
  return d ? '+' + d : '';
}
function statusLabel(s) {
  return s === 0 || s == null || s === 'ACTIVE' ? 'Активен' : String(s);
}
function genderLabel(g) {
  return g === 1 ? 'мужской' : g === 2 ? 'женский' : '';
}

function infoCard(p) {
  var extras = [];
  if (p.registrationTime) extras.push(['Дата регистрации', fmtDate(p.registrationTime)]);
  if (p.updateTime) extras.push(['Обновлён', fmtDate(p.updateTime)]);
  if (p.country) extras.push(['Страна', p.country]);
  if (genderLabel(p.gender)) extras.push(['Пол', genderLabel(p.gender)]);
  if (p.phone && !p.self) extras.push(['Телефон', fullPhone(p.phone)]);
  if (p.accountStatus) extras.push(['Статус аккаунта', String(p.accountStatus)]);
  if (p.options && p.options.length) extras.push(['Флаги', p.options.join(', ')]);
  if (p.link) extras.push(['Ссылка', p.link]);
  var c = card();
  const showExtras = p.chatId != null && extras.length > 0;
  if (p.chatId != null) c.append(infoRow('ID чата', String(p.chatId), { copy: true }));
  c.append(infoRow('ID пользователя', String(p.id), { copy: true }));
  const created = showExtras ? p.chatCreated : p.registrationTime || p.chatCreated;
  if (created) c.append(infoRow('Создан', fmtDate(created), { copy: true }));
  c.append(infoRow('Статус', p.chatStatus || statusLabel(p.accountStatus)));
  if (showExtras) {
    const details = h(
      'details',
      { class: 'mxu-details' },
      h('summary', null, 'Дополнительно', icon('chev', 20)),
      extras.map(([label, value]) => infoRow(label, value, { copy: true }))
    );
    c.append(details);
  } else {
    if (p.country) c.append(infoRow('Страна', p.country, { copy: true }));
    if (p.link) c.append(infoRow('Ссылка', p.link, { copy: true }));
  }
  return c;
}

S.profile = function () {
  var pg = page({ hero: true });
  pg.spin();
  rpc('me').then(
    function (p) {
      pg.body.replaceChildren();
      var title = p.name || 'Профиль';
      var h0 = hero({
        title: title,
        photo: p.photo,
        photoSmall: p.photoSmall,
        dot: true,
        subText: 'онлайн',
        userId: p.id,
      });
      if (p.phone) {
        var shown = false,
          ph = h('span', null, maskPhone(p.phone));
        var eye = h('button', { class: 'mxu-eye', 'aria-label': 'Показать номер' }, icon('eyeoff', 22));
        eye.addEventListener('click', function () {
          shown = !shown;
          ph.textContent = shown ? fullPhone(p.phone) : maskPhone(p.phone);
          eye.setAttribute('aria-label', shown ? 'Скрыть номер' : 'Показать номер');
          eye.replaceChildren(icon(shown ? 'eye' : 'eyeoff', 22));
        });
        var line = h('div', { class: 'mxu-sub', style: 'margin-top:4px;font-size:16px' }, ph, eye);
        h0.querySelector('.mxu-hero-meta').appendChild(line);
      }
      pg.body.appendChild(h0);
      pg.body.appendChild(sec('Аккаунт'));
      p.self = true;
      pg.body.appendChild(infoCard(p));
      if (p.desc) {
        pg.body.appendChild(sec('О себе'));
        pg.body.appendChild(
          card(
            h(
              'div',
              { class: 'mxu-row' },
              h(
                'div',
                { class: 'mxu-grow' },
                h(
                  'div',
                  { class: 'mxu-t', style: 'font-weight:400;font-size:17px;white-space:pre-wrap' },
                  p.desc
                )
              )
            )
          )
        );
      }
    },
    function (e) {
      pg.body.replaceChildren();
      pg.body.appendChild(hero({ title: 'Профиль' }));
      pg.body.appendChild(errBox(e));
    }
  );
};

/* Профиль контакта / чата — как в Komet: hero, плитки (Чат / Звук / Звонок), «Добавить в контакты», вкладки */
function tile(ic, text, cb, cls) {
  return h('button', { class: 'mxu-tile' + (cls ? ' ' + cls : ''), onclick: cb }, icon(ic, 28), text);
}

function viewer(url, title) {
  var pg = page({ title: title || 'Фото' });
  pg.el.style.background = '#000';
  pg.el.querySelector('.mxu-bar').style.background = '#000';
  pg.el.querySelector('.mxu-bar').style.color = '#fff';
  pg.body.appendChild(
    h(
      'div',
      { class: 'mxu-viewer', style: 'position:fixed;top:60px;left:0;right:0;bottom:0' },
      h('img', { alt: '', src: imgUrl(url) })
    )
  );
}
function goChat(a) {
  closeAll(function () {
    try {
      location.hash = '#' + (a.group ? -Math.abs(a.id) : a.id);
    } catch (e) {}
  });
}

S.contact = function (a) {
  a = a || {};
  var pg = page({ hero: true });
  pg.spin();
  rpc(a.group ? 'chat' : 'contact', { id: a.id }).then(
    function (p) {
      pg.body.replaceChildren();
      var ps = a.group ? { text: p.members ? p.members + ' участн.' : '' } : presenceText(p.presence);
      var items = [
        {
          icon: 'copy',
          text: 'Копировать ID',
          run: function () {
            copy(p.id, 'ID');
          },
        },
      ];
      if (p.link)
        items.push({
          icon: 'link',
          text: 'Копировать ссылку',
          run: function () {
            copy(p.link, 'Ссылка');
          },
        });
      if (p.phone && !a.group)
        items.push({
          icon: 'phone',
          text: 'Копировать номер',
          run: function () {
            copy(fullPhone(p.phone), 'Номер');
          },
        });
      var more = h(
        'button',
        {
          class: 'mxu-fab',
          'aria-label': 'Меню',
          onclick: function () {
            showMenu(items);
          },
        },
        icon('more')
      );
      pg.body.appendChild(
        hero({
          title: p.name || 'ID ' + a.id,
          photo: p.photo,
          photoSmall: p.photoSmall,
          dot: ps && ps.dot,
          subText: ps && ps.text,
          right: more,
          userId: a.group ? null : p.id,
        })
      );

      var tiles = h('div', { class: 'mxu-tiles' }),
        muted = !!p.muted;
      tiles.appendChild(
        tile('chat', 'Чат', function () {
          goChat(a);
        })
      );
      var snd;
      function mkSnd() {
        return tile(
          muted ? 'mute' : 'bell',
          muted ? 'Без звука' : 'Звук',
          toggleSound,
          muted ? 'on' : p.canMute ? '' : 'dim'
        );
      }
      function toggleSound() {
        if (!p.canMute) return toast('Сначала откройте чат — диалога ещё нет');
        var want = !muted;
        rpc('mute', { id: a.id, group: !!a.group, mute: want }).then(
          function () {
            muted = want;
            var n = mkSnd();
            snd.replaceWith(n);
            snd = n;
            toast(muted ? 'Уведомления выключены' : 'Уведомления включены');
          },
          function (e) {
            toast('Ошибка: ' + e.message);
          }
        );
      }
      snd = mkSnd();
      tiles.appendChild(snd);
      var canCall = !a.group && !p.bot && !p.self;
      tiles.appendChild(
        tile(
          'phone',
          'Звонок',
          function () {
            if (a.group) return toast('Групповые звонки не поддерживаются');
            if (p.bot || p.self) return toast('Этому контакту позвонить нельзя');
            var ph = p.photoSmall || p.photo;
            ensureCalls().then(
              function (M) {
                M.start(a.id, { name: p.name, avatarUrl: ph ? imgUrl(ph) : null });
              },
              function (e) {
                toast('Звонки: ' + e.message);
              }
            );
          },
          canCall ? '' : 'dim'
        )
      );
      pg.body.appendChild(tiles);
      tiles.after(
        card(
          canCall &&
            row({
              icon: 'phone',
              title: 'Видеозвонок',
              onclick: () =>
                ensureCalls().then(
                  (calls) =>
                    calls.start(a.id, {
                      video: true,
                      name: p.name,
                      avatarUrl: imgUrl(p.photoSmall || p.photo),
                    }),
                  (error) => toast(error.message)
                ),
            }),
          p.chatId != null &&
            row({
              icon: 'image',
              title: 'Оформление чата',
              sub: 'Тема и обои',
              onclick: () => chooseChatTheme(p.chatId),
            }),
          p.chatId != null &&
            row({
              icon: 'db',
              title: 'Экспорт переписки',
              sub: 'ZIP с фотографиями и видео',
              onclick: () => exportChat(p.chatId, toast),
            }),
          p.chatId != null &&
            row({
              icon: 'bell',
              title: 'Отложенные сообщения',
              chev: 1,
              onclick: () =>
                rpc('scheduleContext', { chatId: p.chatId }).then(
                  (context) =>
                    openSchedule(
                      {
                        ...context,
                        protect: (text) =>
                          rpc('scheduleProtect', { chatId: p.chatId, owner: context.owner, text }),
                      },
                      p.name
                    ),
                  (error) => toast(error.message)
                ),
            }),
          row({
            icon: 'db',
            title: 'Папки',
            sub: 'Добавить чат в папку',
            chev: 1,
            onclick: function () {
              open('chatFolders', { id: a.id, group: !!a.group });
            },
          })
        )
      );
      if (a.group)
        rpc('admInfo', { id: a.id }).then(
          function (ai) {
            if (!admManage(ai)) return;
            tiles.after(
              card(
                row({
                  icon: 'gear',
                  title: 'Управление ' + (ai.type === 'CHANNEL' ? 'каналом' : 'группой'),
                  sub: ai.isOwner ? 'Вы владелец' : 'Вы администратор',
                  chev: 1,
                  onclick: function () {
                    open('chatAdmin', { id: a.id });
                  },
                })
              )
            );
          },
          function () {}
        );

      if (!a.group && p.isContact === false && !p.bot && !p.self) {
        var addB = h(
          'button',
          {
            class: 'mxu-wide',
            onclick: function () {
              rpc('addContact', { id: a.id }).then(
                function () {
                  addB.remove();
                  toast('Контакт добавлен');
                },
                function (e) {
                  toast('Ошибка: ' + e.message);
                }
              );
            },
          },
          icon('userplus', 26),
          'Добавить в контакты'
        );
        pg.body.appendChild(addB);
      }

      const tabs = [
        ['info', 'О чате'],
        ['media', 'Медиа'],
        ['files', 'Файлы'],
      ];
      if (!a.group) tabs.push(['common', 'Общие чаты']);
      var chips = h('div', { class: 'mxu-chips' }),
        body = h('div'),
        cache = {},
        TAB = {};
      TAB.info = function (box) {
        if (p.desc)
          box.appendChild(
            card(
              h(
                'div',
                { class: 'mxu-row' },
                h(
                  'div',
                  { class: 'mxu-grow' },
                  h(
                    'div',
                    { class: 'mxu-l', style: 'font-size:14px;color:var(--secondary-text-color,#8e8e93)' },
                    a.group ? 'Описание' : 'О себе'
                  ),
                  h(
                    'div',
                    {
                      class: 'mxu-t',
                      style: 'font-weight:400;font-size:17px;margin-top:3px;white-space:pre-wrap',
                    },
                    p.desc
                  )
                )
              )
            )
          );
        box.appendChild(infoCard(p));
      };
      TAB.common = function (box) {
        box.appendChild(h('div', { class: 'mxu-spin', style: 'margin:30px auto' }));
        rpc('common', { id: a.id }).then(
          function (r) {
            box.replaceChildren();
            if (!r.chats.length) return box.appendChild(h('div', { class: 'mxu-empty' }, 'Общих групп нет'));
            var c = card();
            r.chats.forEach(function (g) {
              c.appendChild(
                h(
                  'button',
                  {
                    class: 'mxu-row click',
                    onclick: function () {
                      goChat({ id: g.id, group: true });
                    },
                  },
                  avatar(g.photo, g.title),
                  h(
                    'div',
                    { class: 'mxu-grow' },
                    h('div', { class: 'mxu-t' }, g.title),
                    g.members ? h('div', { class: 'mxu-s' }, g.members + ' участн.') : null
                  )
                )
              );
            });
            box.appendChild(c);
          },
          function (e) {
            box.replaceChildren();
            box.appendChild(errBox(e));
          }
        );
      };
      TAB.media = function (box) {
        box.appendChild(h('div', { class: 'mxu-spin', style: 'margin:30px auto' }));
        rpc('media', { id: a.id, group: !!a.group, kind: 'media' }).then(
          function (r) {
            box.replaceChildren();
            if (!r.items.length) return box.appendChild(h('div', { class: 'mxu-empty' }, 'Медиафайлов нет'));
            var g = h('div', { class: 'mxu-grid' });
            r.items.forEach(function (it) {
              var cell = h('button', {
                class: 'mxu-gi',
                'aria-label': it.t === 'VIDEO' ? 'Видео' : 'Фото',
                onclick: function () {
                  if (it.url) viewer(it.url, it.t === 'VIDEO' ? 'Видео' : 'Фото');
                },
              });
              if (it.url) {
                var im = h('img', { alt: '', loading: 'lazy', src: imgUrl(it.url) });
                im.onerror = function () {
                  im.remove();
                };
                cell.appendChild(im);
              }
              if (it.t === 'VIDEO') cell.appendChild(h('span', { class: 'mxu-play' }, '▶'));
              g.appendChild(cell);
            });
            box.appendChild(g);
          },
          function (e) {
            box.replaceChildren();
            box.appendChild(errBox(e));
          }
        );
      };
      TAB.files = function (box) {
        box.appendChild(h('div', { class: 'mxu-spin', style: 'margin:30px auto' }));
        rpc('media', { id: a.id, group: !!a.group, kind: 'files' }).then(
          function (r) {
            box.replaceChildren();
            if (!r.items.length) return box.appendChild(h('div', { class: 'mxu-empty' }, 'Файлов нет'));
            var c = card();
            r.items.forEach(function (it) {
              c.appendChild(
                row({
                  icon: 'idcard',
                  title: it.name || 'Файл',
                  sub: [it.size ? fmtSize(it.size) : '', it.time ? fmtDate(it.time) : '']
                    .filter(Boolean)
                    .join(' · '),
                })
              );
            });
            box.appendChild(c);
            box.appendChild(hint('Чтобы скачать файл, откройте его в чате.'));
          },
          function (e) {
            box.replaceChildren();
            box.appendChild(errBox(e));
          }
        );
      };
      function select(k) {
        for (const chip of chips.children) {
          chip.setAttribute('aria-pressed', String(chip.dataset.k === k));
        }
        if (!cache[k]) {
          cache[k] = h('div');
          TAB[k](cache[k]);
        }
        body.replaceChildren(cache[k]);
      }
      tabs.forEach(function (t) {
        chips.appendChild(
          h(
            'button',
            {
              class: 'mxu-chip',
              'data-k': t[0],
              onclick: function () {
                select(t[0]);
              },
            },
            t[1]
          )
        );
      });
      pg.body.appendChild(chips);
      pg.body.appendChild(body);
      select('info');
    },
    function (e) {
      pg.body.replaceChildren();
      pg.body.appendChild(hero({ title: 'Профиль' }));
      pg.body.appendChild(errBox(e));
    }
  );
};

/* Звонки (static/calls.js). В оболочке старого APK tg/index.html не содержит <script src="/calls.js"> и по OTA не обновляется,
   поэтому, если модуля нет, подгружаем его сами (calls.js и mx-ui.js едут по OTA без пересборки). */
var callsP = null;
function wireCalls(M) {
  if (M.__mxWired) return M;
  M.__mxWired = true;
  /* имя и фото звонящего для экрана входящего звонка */
  M.setResolver(function (id) {
    return rpc('contact', { id: id }).then(function (p) {
      var ph = p && (p.photoSmall || p.photo);
      return { name: p && p.name, avatarUrl: ph ? imgUrl(ph) : null };
    });
  });
  return M;
}
function ensureCalls() {
  if (window.MaxCalls) return Promise.resolve(wireCalls(window.MaxCalls));
  if (callsP) return callsP;
  callsP = new Promise(function (res, rej) {
    var sc = document.createElement('script');
    sc.src = '/calls.js';
    sc.onload = function () {
      window.MaxCalls
        ? res(wireCalls(window.MaxCalls))
        : ((callsP = null), rej(new Error('calls.js загружен, но модуль не создан')));
    };
    sc.onerror = function () {
      callsP = null;
      rej(new Error('не удалось загрузить /calls.js (обнови bridge.py и calls.js)'));
    };
    document.head.appendChild(sc);
  });
  return callsP;
}

ensureCalls().catch(function () {}); /* входящие звонки нужны, даже если профиль не открывали */
