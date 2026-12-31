import { avatar, btn, card, errBox, field, h, hint, infoRow, row, sec, toast } from './mx-ui-components.js';
import { S, back, page, showMenu } from './mx-ui-navigation.js';
import { rpc } from './mx-ui-rpc.js';

/* управление каналом / группой
   По Komet 0.5.22 (lib/frontend/screens/chats/chat_admin/*, lib/backend/modules/chat_admin.dart):
   права — битовая маска (admin_rights.dart), запросы: 48 (карточка), 55 (настройки), 59 (участники), 77 (админы/заявки/удаление), 257/258 (реакции). */
var ADM_R = {
  editInfo: [8, 'Изменение информации'],
  createPosts: [32 | 256, 'Публикация записей'],
  editPosts: [512, 'Редактирование записей'],
  deletePosts: [1024, 'Удаление записей'],
  deleteMessages: [1, 'Удаление сообщений'],
  pinMessages: [16, 'Закрепление сообщений'],
  manageFollowers: [2 | 128, 'Управление подписчиками'],
  manageMembers: [2, 'Управление участниками'],
  editLink: [128, 'Ссылка-приглашение'],
  viewStats: [2048, 'Статистика'],
  manageAdmins: [4, 'Назначение администраторов'],
};
var ADM_LAYOUT = {
  CHANNEL: [
    ['editInfo'],
    ['createPosts', 'editPosts', 'deletePosts', 'pinMessages'],
    ['manageFollowers'],
    ['viewStats'],
    ['manageAdmins'],
  ],
  CHAT: [['editInfo'], ['deleteMessages', 'pinMessages'], ['manageMembers', 'editLink'], ['manageAdmins']],
};
function admHas(bits, k) {
  var m = ADM_R[k][0];
  return (bits & m) === m;
}
function admKind(i) {
  return i.type === 'CHANNEL' ? 'CHANNEL' : 'CHAT';
}
function admManage(i) {
  return !!i && (i.isOwner || (i.isAdmin && i.rights > 0));
}
function admCan(i, k) {
  return !!i && (i.isOwner || (i.isAdmin && admHas(i.rights, k)));
}
function admDefaultBits(i) {
  var keys =
    i.type === 'CHANNEL'
      ? [].concat.apply([], ADM_LAYOUT.CHANNEL)
      : ['editInfo', 'deleteMessages', 'pinMessages', 'manageMembers'];
  return keys.reduce(
    function (b, k) {
      return b | ADM_R[k][0];
    },
    i.type === 'CHANNEL' ? 0 : 32 | 64
  );
}
function admErr(e) {
  toast('Ошибка: ' + ((e && e.message) || e));
}
function admName(i, id) {
  var n = i.names && i.names[id];
  return n ? n.name : 'ID ' + id;
}

S.chatAdmin = function (a) {
  a = a || {};
  var pg = page({ title: 'Управление' }),
    info = null;
  function load() {
    pg.spin();
    rpc('admInfo', { id: a.id }).then(
      function (i) {
        info = i;
        render();
      },
      function (e) {
        pg.body.replaceChildren();
        pg.body.appendChild(errBox(e));
      }
    );
  }
  function refresh() {
    return rpc('admInfo', { id: a.id }).then(function (i) {
      info = i;
      render();
    }, admErr);
  }
  function setOpt(name, v) {
    var o = {};
    o[name] = v;
    rpc('admEdit', { id: a.id, options: o }).then(
      function (i) {
        info = i;
        toast('Сохранено');
      },
      function (e) {
        admErr(e);
        render();
      }
    );
  }
  function render() {
    var i = info,
      ch = i.type === 'CHANNEL';
    pg.body.replaceChildren();
    pg.setTitle(i.title || (ch ? 'Канал' : 'Группа'));
    pg.body.appendChild(
      card(
        infoRow(ch ? 'Канал' : 'Группа', i.title || '—'),
        infoRow('Ваша роль', i.isOwner ? 'Владелец' : 'Администратор'),
        infoRow(ch ? 'Подписчиков' : 'Участников', String(i.count))
      )
    );
    var main = [];
    if (admCan(i, 'editInfo')) {
      main.push(
        row({
          icon: 'edit',
          title: 'Название и описание',
          sub: i.desc || 'Описание не задано',
          chev: 1,
          onclick: function () {
            admEditInfo(a, i, refresh);
          },
        })
      );
      if (ch)
        main.push(
          row({
            icon: 'globe',
            title: 'Тип канала',
            sub: i.access === 'PUBLIC' ? 'Публичный' : 'Приватный',
            chev: 1,
            onclick: function () {
              admType(a, i);
            },
          })
        );
      main.push(
        row({
          icon: 'bell',
          title: 'Реакции',
          sub: 'Какие реакции можно ставить на сообщения',
          chev: 1,
          onclick: function () {
            admReactions(a, i);
          },
        })
      );
      if (ch)
        main.push(
          row({
            icon: 'chat',
            title: 'Комментарии',
            sub: 'Подписчики могут комментировать записи',
            toggle: {
              on: !!i.options.COMMENTS,
              onchange: function (v) {
                setOpt('COMMENTS', v);
              },
            },
          })
        );
      main.push(
        row({
          icon: 'userplus',
          title: 'Заявки на вступление',
          sub: 'Вступать только после одобрения',
          toggle: {
            on: !!i.options.JOIN_REQUEST,
            onchange: function (v) {
              setOpt('JOIN_REQUEST', v);
            },
          },
        })
      );
      if (!ch && i.access !== 'PUBLIC')
        main.push(
          row({
            icon: 'link',
            title: 'Участники видят ссылку',
            sub: 'Ссылка-приглашение видна всем участникам',
            toggle: {
              on: !!i.options.MEMBERS_CAN_SEE_PRIVATE_LINK,
              onchange: function (v) {
                setOpt('MEMBERS_CAN_SEE_PRIVATE_LINK', v);
              },
            },
          })
        );
    }
    if (main.length) {
      pg.body.appendChild(sec('Основное'));
      pg.body.appendChild(card(main));
    }
    if (i.link) {
      var lk = [infoRow('Ссылка', String(i.link).replace(/^https?:\/\//, ''), { copy: true })];
      pg.body.appendChild(sec('Ссылка'));
      pg.body.appendChild(card(lk));
      if (i.access !== 'PUBLIC' && (i.isOwner || admCan(i, 'editLink'))) {
        pg.body.appendChild(
          h(
            'div',
            { class: 'mxu-btns' },
            btn(
              'Сбросить ссылку',
              'danger',
              function () {
                if (!confirm('Старая ссылка перестанет работать. Создать новую?')) return;
                rpc('admEdit', { id: a.id, revokePrivateLink: true }).then(function (n) {
                  info = n;
                  toast('Ссылка обновлена');
                  render();
                }, admErr);
              },
              'refresh'
            )
          )
        );
      }
    }
    var ppl = [];
    ppl.push(
      row({
        icon: 'shield',
        title: 'Администраторы',
        value: String(Object.keys(i.admins || {}).length),
        chev: 1,
        onclick: function () {
          admPeople(a, i, 'admins', refresh);
        },
      })
    );
    if (admCan(i, ch ? 'manageFollowers' : 'manageMembers'))
      ppl.push(
        row({
          icon: 'user',
          title: ch ? 'Подписчики' : 'Участники',
          value: String(i.count),
          chev: 1,
          onclick: function () {
            admPeople(a, i, 'members', refresh);
          },
        })
      );
    if (admCan(i, ch ? 'manageFollowers' : 'manageMembers') && (i.options.JOIN_REQUEST || i.pending))
      ppl.push(
        row({
          icon: 'userplus',
          title: 'Заявки на вступление',
          value: i.pending ? String(i.pending) : '',
          chev: 1,
          onclick: function () {
            admPeople(a, i, 'requests', refresh);
          },
        })
      );
    pg.body.appendChild(sec('Люди'));
    pg.body.appendChild(card(ppl));
    if (i.isOwner) {
      pg.body.appendChild(sec('Владение'));
      pg.body.appendChild(
        card(
          row({
            icon: 'idcard',
            title: 'Передать владение',
            sub: 'Вы станете обычным администратором',
            chev: 1,
            danger: true,
            onclick: function () {
              admPeople(a, i, 'owner', refresh);
            },
          })
        )
      );
    }
  }
  load();
};

function admEditInfo(a, i, done) {
  var pg = page({ title: 'Название и описание' });
  var t = h('input', { type: 'text', maxlength: '200' }),
    d = h('textarea', { rows: '4', maxlength: '2000' });
  t.value = i.title || '';
  d.value = i.desc || '';
  pg.body.appendChild(card(field('Название', t), field('Описание', d)));
  pg.body.appendChild(
    h(
      'div',
      { class: 'mxu-btns' },
      btn(
        'Сохранить',
        '',
        function (e) {
          var title = t.value.trim();
          if (!title) return toast('Название не может быть пустым');
          var b = e.currentTarget;
          b.setAttribute('disabled', '');
          rpc('admEdit', { id: a.id, theme: title, description: d.value.trim() }).then(
            function () {
              toast('Сохранено');
              done();
              back();
            },
            function (er) {
              b.removeAttribute('disabled');
              admErr(er);
            }
          );
        },
        'check'
      )
    )
  );
  var pf = h('input', {
    type: 'file',
    accept: 'image/*',
    style: 'display:none',
    onchange: function () {
      var f = pf.files[0];
      pf.value = '';
      if (!f) return;
      toast('Загрузка фото…');
      var fd = new FormData();
      fd.append('file', f, f.name || 'avatar.jpg');
      fetch('/api/upload-photo', { method: 'POST', body: fd })
        .then(function (r) {
          return r.json().then(function (j) {
            if (!r.ok || j.error) throw new Error(j.error || 'HTTP ' + r.status);
            return j;
          });
        })
        .then(function (j) {
          return rpc('admEdit', { id: a.id, photoToken: j.photoToken }, 30000);
        })
        .then(function () {
          toast('Фото обновлено');
          done();
        }, admErr);
    },
  });
  pg.body.appendChild(pf);
  pg.body.appendChild(
    card(
      row({
        icon: 'image',
        title: 'Сменить фото',
        chev: 1,
        onclick: function () {
          pf.click();
        },
      })
    )
  );
}

function admRights(a, i, uid, done) {
  var cur = i.admins && i.admins[uid],
    bits = cur ? cur.permissions : admDefaultBits(i),
    pg = page({ title: 'Права: ' + admName(i, uid) });
  var groups = ADM_LAYOUT[admKind(i)];
  groups.forEach(function (g) {
    pg.body.appendChild(
      card(
        g.map(function (k) {
          return row({
            title: ADM_R[k][1],
            toggle: {
              on: admHas(bits, k),
              onchange: function (v) {
                bits = v ? bits | ADM_R[k][0] : bits & ~ADM_R[k][0];
              },
            },
          });
        })
      )
    );
  });
  pg.body.appendChild(
    h(
      'div',
      { class: 'mxu-btns' },
      btn(
        cur ? 'Сохранить права' : 'Назначить администратором',
        '',
        function (e) {
          var any = groups.some(function (g) {
            return g.some(function (k) {
              return (bits & ADM_R[k][0]) !== 0;
            });
          });
          if (!any) return toast('Включите хотя бы одно право');
          var b = e.currentTarget;
          b.setAttribute('disabled', '');
          rpc('admMember', { id: a.id, userId: uid, act: 'setAdmin', permissions: bits }).then(
            function () {
              toast('Готово');
              done();
              back();
            },
            function (er) {
              b.removeAttribute('disabled');
              admErr(er);
            }
          );
        },
        'check'
      )
    )
  );
}

function admPeople(a, i, kind, done) {
  var ch = i.type === 'CHANNEL',
    titles = {
      admins: 'Администраторы',
      members: ch ? 'Подписчики' : 'Участники',
      requests: 'Заявки на вступление',
      owner: 'Новый владелец',
    };
  var pg = page({ title: titles[kind] }),
    list = h('div'),
    marker = 0,
    end = false,
    busy = false,
    seen = {},
    moreBtn = null;
  pg.body.appendChild(list);
  function act(uid, what, ok, ask) {
    if (ask && !confirm(ask)) return;
    rpc('admMember', { id: a.id, userId: uid, act: what }).then(function () {
      toast(ok);
      reload();
      done();
    }, admErr);
  }
  function prow(m, sub, onclick) {
    return h(
      onclick ? 'button' : 'div',
      { class: 'mxu-row' + (onclick ? ' click' : ''), onclick: onclick || null },
      avatar(m.photo, m.name, 42),
      h(
        'div',
        { class: 'mxu-grow', style: 'margin-left:12px' },
        h('div', { class: 't mxu-t' }, m.name),
        sub ? h('div', { class: 'mxu-s' }, sub) : null
      )
    );
  }
  function menuFor(m) {
    if (m.id === i.owner || m.id === i.self) return null;
    var isAdm = !!(i.admins && i.admins[m.id]),
      items = [];
    if (kind === 'requests') {
      return function () {
        showMenu([
          {
            icon: 'check',
            text: 'Принять',
            run: function () {
              act(m.id, 'approve', 'Заявка принята');
            },
          },
          {
            icon: 'minus',
            text: 'Отклонить',
            run: function () {
              act(m.id, 'decline', 'Заявка отклонена');
            },
          },
        ]);
      };
    }
    if (kind === 'owner') {
      return function () {
        if (!confirm('Передать владение пользователю «' + m.name + '»? Вы потеряете права владельца.'))
          return;
        rpc('admEdit', { id: a.id, changeOwnerId: m.id }).then(function () {
          toast('Владение передано');
          done();
          back();
        }, admErr);
      };
    }
    if (admCan(i, 'manageAdmins')) {
      items.push({
        icon: 'shield',
        text: isAdm ? 'Изменить права' : 'Назначить администратором',
        run: function () {
          admRights(a, i, m.id, function () {
            done();
            reload();
          });
        },
      });
      if (isAdm)
        items.push({
          icon: 'minus',
          text: 'Снять с администраторов',
          run: function () {
            act(m.id, 'removeAdmin', 'Права сняты', 'Снять «' + m.name + '» с администраторов?');
          },
        });
    }
    if (kind === 'members' && admCan(i, ch ? 'manageFollowers' : 'manageMembers'))
      items.push({
        icon: 'trash',
        text: ch ? 'Удалить из канала' : 'Удалить из группы',
        run: function () {
          act(m.id, 'kick', 'Удалён', 'Удалить «' + m.name + '»?');
        },
      });
    return items.length
      ? function () {
          showMenu(items);
        }
      : null;
  }
  function draw(ms) {
    ms.forEach(function (m) {
      if (seen[m.id]) return;
      seen[m.id] = 1;
      var sub =
        m.id === i.owner
          ? 'Владелец'
          : i.admins && i.admins[m.id]
            ? 'Администратор' + (i.admins[m.id].alias ? ' · ' + i.admins[m.id].alias : '')
            : '';
      list.appendChild(prow(m, sub, menuFor(m)));
    });
  }
  function reload() {
    list.replaceChildren();
    seen = {};
    marker = 0;
    end = false;
    if (moreBtn) {
      moreBtn.remove();
      moreBtn = null;
    }
    if (kind === 'admins') {
      var ids = Object.keys(i.admins || {}).map(Number);
      if (i.owner != null && ids.indexOf(i.owner) < 0) ids.unshift(i.owner);
      draw(
        ids.map(function (id) {
          var n = (i.names && i.names[id]) || {};
          return { id: id, name: n.name || 'ID ' + id, photo: n.photo || '' };
        })
      );
      if (admCan(i, 'manageAdmins')) {
        list.appendChild(
          h(
            'div',
            { class: 'mxu-btns', style: 'margin-top:14px' },
            btn(
              'Назначить администратора',
              '',
              function () {
                admPeople(a, i, 'members', function () {
                  done();
                });
              },
              'userplus'
            )
          )
        );
      }
      return;
    }
    more();
  }
  function more() {
    if (busy || end) return;
    busy = true;
    if (!list.firstChild) list.appendChild(h('div', { class: 'mxu-spin' }));
    rpc(
      'admMembers',
      { id: a.id, kind: kind === 'requests' ? 'requests' : 'members', marker: marker },
      20000
    ).then(
      function (r) {
        busy = false;
        var sp = list.querySelector('.mxu-spin');
        if (sp) sp.remove();
        var before = Object.keys(seen).length;
        draw(r.members || []);
        if (
          kind === 'requests' ||
          !r.members.length ||
          r.marker === marker ||
          Object.keys(seen).length === before
        )
          end = true;
        marker = r.marker;
        if (!Object.keys(seen).length)
          list.appendChild(hint(kind === 'requests' ? 'Заявок нет.' : 'Список пуст.'));
        if (moreBtn) {
          moreBtn.remove();
          moreBtn = null;
        }
        if (!end) {
          moreBtn = h(
            'div',
            { class: 'mxu-btns', style: 'margin-top:14px' },
            btn('Показать ещё', 'ghost', more)
          );
          pg.body.appendChild(moreBtn);
        }
      },
      function (e) {
        busy = false;
        var sp = list.querySelector('.mxu-spin');
        if (sp) sp.remove();
        list.appendChild(errBox(e));
      }
    );
  }
  reload();
}

/* Тип канала (Komet: channel_type_link_screen.dart). В Komet смена на публичный через API недоступна:
   там показывают «Публичные каналы пока недоступны» и ссылку на бота для бизнес-каналов. Здесь так же. */
var ADM_BIZ_BOT = 'https://max.ru/business_channel_bot';
function admType(a, i) {
  var pg = page({ title: 'Тип канала' }),
    pub = i.access === 'PUBLIC';
  pg.body.appendChild(
    card(
      row({ icon: 'lock', title: 'Приватный', sub: 'Канал доступен только по ссылке', radio: 1, sel: !pub }),
      row({
        icon: 'globe',
        title: 'Публичный',
        sub: 'Канал можно найти в поиске',
        radio: 1,
        sel: pub,
        onclick: pub
          ? null
          : function () {
              toast('Публичные каналы пока недоступны');
            },
      }),
      row({
        icon: 'bot',
        title: 'Публичный для бизнеса',
        sub: 'Для юрлиц, ИП, самозанятых и госорганизаций',
        chev: 1,
        onclick: function () {
          window.open(ADM_BIZ_BOT, '_blank', 'noopener');
        },
      })
    )
  );
  if (i.link)
    pg.body.appendChild(card(infoRow('Ссылка', String(i.link).replace(/^https?:\/\//, ''), { copy: true })));
  pg.body.appendChild(
    hint('Сделать канал публичным через API MAX сейчас нельзя — это делается через бота для бизнес-каналов.')
  );
}

function admReactions(a, i) {
  var pg = page({ title: 'Реакции' }),
    st = { on: true, count: 8, included: false, ids: [] };
  function save() {
    rpc('admReactSet', { id: a.id, on: st.on, count: st.count, included: st.included, ids: st.ids }).then(
      function () {
        toast('Сохранено');
      },
      function (e) {
        admErr(e);
      }
    );
  }
  function render() {
    pg.body.replaceChildren();
    pg.body.appendChild(
      card(
        row({
          icon: 'bell',
          title: 'Реакции в ' + (i.type === 'CHANNEL' ? 'канале' : 'группе'),
          sub: st.on ? 'Включены' : 'Выключены',
          toggle: {
            on: st.on,
            onchange: function (v) {
              st.on = v;
              save();
              render();
            },
          },
        })
      )
    );
    if (st.on) {
      pg.body.appendChild(sec('Максимум разных реакций на сообщении'));
      var bs = h('div', { class: 'mxu-btns' });
      for (var n = 1; n <= 8; n++)
        (function (n) {
          bs.appendChild(
            btn(String(n), n === st.count ? '' : 'ghost', function () {
              st.count = n;
              save();
              render();
            })
          );
        })(n);
      pg.body.appendChild(bs);
      if (st.ids.length)
        pg.body.appendChild(
          hint(
            (st.included ? 'Разрешены только: ' : 'Запрещены: ') +
              st.ids.join(' ') +
              '. Список можно менять в приложении Komet/MAX — здесь он сохраняется как есть.'
          )
        );
    }
  }
  pg.spin();
  rpc('admReactGet', { id: a.id }).then(
    function (r) {
      if (r) {
        st.on = r.active;
        st.count = r.count;
        st.included = r.included;
        st.ids = r.ids;
      }
      render();
    },
    function (e) {
      pg.body.replaceChildren();
      pg.body.appendChild(errBox(e));
    }
  );
}

export { admManage };
