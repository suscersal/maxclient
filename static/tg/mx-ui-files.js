import { saveAndroidBlob } from './mx-ui-download.js';
import { S, page, showMenu } from './mx-ui-navigation.js';
import { btn, card, errBox, fmtDate, fmtSize, h, hint, row, sec, toast } from './mx-ui-components.js';
import { rpc } from './mx-ui-rpc.js';

S.cloud = function () {
  var pg = page({ title: 'Облачное хранилище' }),
    list = h('div'),
    oldest = 0,
    end = false,
    busy = false,
    moreBtn = null,
    seen = {};
  function fail(e) {
    toast('Ошибка: ' + ((e && e.message) || e));
  }
  function setup() {
    pg.body.replaceChildren();
    pg.body.appendChild(
      card(
        row({
          icon: 'db',
          title: 'Облако ещё не создано',
          sub: 'Скрытая группа, куда вы отправляете файлы сами себе. Название CLST и число из id группы — по ним клиент находит хранилище.',
        })
      )
    );
    pg.body.appendChild(
      h(
        'div',
        { class: 'mxu-btns' },
        btn(
          'Создать хранилище',
          '',
          function (e) {
            var b = e.currentTarget;
            b.setAttribute('disabled', '');
            rpc('cloudSetup', {}, 30000).then(
              function () {
                toast('Хранилище создано');
                start();
              },
              function (er) {
                b.removeAttribute('disabled');
                fail(er);
              }
            );
          },
          'plus'
        )
      )
    );
  }
  function upload(f) {
    if (!f) return;
    toast('Загрузка «' + f.name + '»…');
    var fd = new FormData();
    fd.append('file', f, f.name);
    fetch('/api/upload-file', { method: 'POST', body: fd })
      .then(function (r) {
        return r.json().then(function (j) {
          if (!r.ok || j.error) throw new Error(j.error || 'HTTP ' + r.status);
          return j;
        });
      })
      .then(function (j) {
        return rpc('cloudSend', { token: j.token }, 30000);
      })
      .then(function () {
        toast('Файл загружен');
        setTimeout(reload, 700);
      }, fail);
  }
  function frow(f) {
    return row({
      icon: 'idcard',
      title: f.name,
      sub: fmtSize(f.size) + ' · ' + fmtDate(f.time),
      chev: 1,
      onclick: function () {
        showMenu([
          {
            icon: 'share',
            text: 'Скачать',
            run: function () {
              rpc('cloudUrl', { fileId: f.fileId, messageId: f.messageId }, 20000).then(function (r) {
                var a = h('a', { href: r.url, target: '_blank', rel: 'noopener', download: f.name });
                document.body.appendChild(a);
                a.click();
                a.remove();
              }, fail);
            },
          },
          {
            icon: 'trash',
            text: 'Удалить',
            run: function () {
              if (!confirm('Удалить «' + f.name + '» из облака?')) return;
              rpc('cloudDelete', { messageId: f.messageId }).then(function () {
                toast('Удалено');
                reload();
              }, fail);
            },
          },
        ]);
      },
    });
  }
  function more() {
    if (busy || end) return;
    busy = true;
    rpc('cloudList', { before: oldest }, 20000).then(
      function (r) {
        busy = false;
        var sp = list.querySelector('.mxu-spin');
        if (sp) sp.remove();
        var add0 = 0;
        r.files.forEach(function (f) {
          var k = f.messageId + ':' + f.fileId;
          if (seen[k]) return;
          seen[k] = 1;
          add0++;
          list.appendChild(card(frow(f)));
        });
        if (!r.count || (oldest && r.oldest >= oldest) || !r.oldest) end = true;
        oldest = r.oldest || oldest;
        if (!Object.keys(seen).length && end)
          list.appendChild(hint('Файлов пока нет. Нажмите «Загрузить файл».'));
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
  function reload() {
    list.replaceChildren();
    list.appendChild(h('div', { class: 'mxu-spin' }));
    oldest = 0;
    end = false;
    seen = {};
    if (moreBtn) {
      moreBtn.remove();
      moreBtn = null;
    }
    more();
  }
  function start() {
    pg.body.replaceChildren();
    var inp = h('input', {
      type: 'file',
      style: 'display:none',
      onchange: function () {
        upload(inp.files[0]);
        inp.value = '';
      },
    });
    pg.body.appendChild(inp);
    pg.body.appendChild(
      h(
        'div',
        { class: 'mxu-btns' },
        btn(
          'Загрузить файл',
          '',
          function () {
            inp.click();
          },
          'plus'
        )
      )
    );
    pg.body.appendChild(list);
    reload();
  }
  pg.spin();
  rpc('cloudInfo', {}).then(
    function (r) {
      if (r.chatId == null) setup();
      else start();
    },
    function (e) {
      pg.body.replaceChildren();
      pg.body.appendChild(errBox(e));
    }
  );
};

/* папки чата (по Komet 0.5.24: chat_folders_sheet.dart) */
S.chatFolders = function (a) {
  a = a || {};
  var pg = page({ title: 'Папки' }),
    busy = {};
  function render(fs) {
    pg.body.replaceChildren();
    if (!fs.length) {
      pg.body.appendChild(
        hint('У вас пока нет папок. Создайте их в приложении MAX или Komet — они появятся здесь.')
      );
      return;
    }
    pg.body.appendChild(sec('Добавить в папку'));
    pg.body.appendChild(
      card(
        fs.map(function (f) {
          return row({
            icon: 'db',
            title: (f.emoji ? f.emoji + ' ' : '') + f.title,
            sub: f.edit ? f.count + ' чат.' : 'Состав менять нельзя',
            toggle: f.edit
              ? {
                  on: f.has,
                  onchange: function (v) {
                    if (busy[f.id]) return;
                    busy[f.id] = 1;
                    rpc('foldToggle', { id: a.id, group: !!a.group, folderId: f.id, add: v })
                      .then(
                        function () {
                          f.has = v;
                          f.count += v ? 1 : -1;
                          toast(v ? 'Добавлено в «' + f.title + '»' : 'Убрано из «' + f.title + '»');
                        },
                        function (e) {
                          toast('Ошибка: ' + ((e && e.message) || e));
                          render(fs);
                        }
                      )
                      .then(function () {
                        delete busy[f.id];
                      });
                  },
                }
              : null,
          });
        })
      )
    );
  }
  pg.spin();
  rpc('foldGet', { id: a.id, group: !!a.group }, 20000).then(
    function (r) {
      render(r.folders);
    },
    function (e) {
      pg.body.replaceChildren();
      pg.body.appendChild(errBox(e));
    }
  );
};

/* Android-оболочка: Web K сохраняет файл как <a download href="blob:…">, а WebView отдаёт такие ссылки в DownloadManager, и тот падает
   («Can not handle uri: blob:…»). Читаем blob кусками и передаём нативному мосту AndroidDownload (MediaStore: Загрузки / Изображения / Видео).
   Старый APK без потокового моста: изображения и видео сохраняем через saveFile (галерея), остальное — понятное сообщение. */
(function () {
  var recent = {};
  window.__mxSaveBlob = function (url, name, hintMime) {
    /* тот же blob уже сохраняется/сохранён (клик по ссылке + DownloadListener оболочки) — второй раз не сохраняем: иначе файл дублируется с именем-UUID */
    var now = Date.now();
    if (recent[url] && now - recent[url] < 8000) return Promise.resolve();
    recent[url] = now;
    return fetch(url)
      .then(function (r) {
        return r.blob();
      })
      .then((blob) => saveAndroidBlob(blob, name, hintMime));
  };
  function handle(a) {
    var name = a.getAttribute('download') || '';
    window.__mxSaveBlob(a.href, name).catch(function (e) {
      toast('Не удалось сохранить: ' + ((e && e.message) || e));
    });
  }
  function ours(a) {
    try {
      return !!(
        a &&
        a.hasAttribute &&
        a.hasAttribute('download') &&
        /^blob:/i.test(a.href) &&
        window.AndroidDownload
      );
    } catch (e) {
      return false;
    }
  }
  /* программный a.click() (в том числе у элемента не в DOM) не доходит до document — перехватываем сам метод */
  var click0 = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function () {
    if (ours(this)) {
      handle(this);
      return;
    }
    return click0.apply(this, arguments);
  };
  document.addEventListener(
    'click',
    function (e) {
      var a = e.target && e.target.closest && e.target.closest('a[download]');
      if (ours(a)) {
        e.preventDefault();
        e.stopPropagation();
        handle(a);
      }
    },
    true
  );
})();
