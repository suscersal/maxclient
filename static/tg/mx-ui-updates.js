import { layerPush, layerRelease } from './mx-ui-navigation.js';
import { btn, h, jget } from './mx-ui-components.js';

/* уведомление о новой версии (как showUpdatePrompt в roblox-studio-web)
   Сервер (/api/update-check) сравнивает versionCode установленного APK с последним stable-релизом на GitHub; hot-релизы не в счёт.
   Показываем один раз за сессию; «Позже» просто закрывает окно, при следующем запуске приложения напомним снова. */
/* Прогресс скачивания APK: Kotlin (ApkUpdater) раз в 0,5 с вызывает window.__mxApkProgress({s, done, total, reason}).
   «Скрыть» / «Назад» прячут окно, загрузка продолжается (видна в шторке); «Отмена» её отменяет. */
var apkUi = null;
function apkMb(n) {
  return (n / 1048576).toFixed(1);
}
function apkUiClose() {
  if (!apkUi) return;
  var u = apkUi;
  apkUi = null;
  clearTimeout(u.t);
  if (u.L) {
    var x = u.L;
    u.L = null;
    layerRelease(x);
  }
  u.dim.remove();
}
function apkBegin() {
  apkUiClose();
  var bar = h('div', {
    style:
      'height:100%;width:0;border-radius:4px;background:var(--primary-color,#3390ec);transition:width .3s',
  });
  var msg = h('div', { style: 'margin-top:10px;font-size:14px;opacity:.85' }, 'Подключаемся…');
  var btns = h('div', { class: 'mxu-btns', style: 'margin:16px 0 0' });
  var dim = h(
    'div',
    {
      id: 'mx-apk',
      style:
        'position:fixed;inset:0;z-index:2147483000;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;padding:24px',
    },
    h(
      'div',
      {
        style:
          'width:min(92vw,360px);box-sizing:border-box;border-radius:20px;background:var(--surface-color,#212121);color:var(--primary-text-color,#fff);padding:20px;box-shadow:0 10px 40px rgba(0,0,0,.5)',
      },
      h('div', { style: 'font-size:18px;font-weight:600' }, 'Скачиваем обновление'),
      h(
        'div',
        {
          style:
            'margin-top:14px;height:8px;border-radius:4px;background:rgba(128,128,128,.3);overflow:hidden',
        },
        bar
      ),
      msg,
      btns
    )
  );
  var u = { dim: dim, bar: bar, msg: msg, btns: btns, L: null, t: 0 };
  u.setButtons = function (list) {
    btns.replaceChildren();
    list.forEach(function (b) {
      btns.appendChild(btn(b[0], b[1], b[2]));
    });
  };
  u.setButtons([
    [
      'Отмена',
      'ghost',
      function () {
        try {
          window.AndroidApkInstaller.cancel();
        } catch (e) {}
        apkUiClose();
      },
    ],
    ['Скрыть', 'ghost', apkUiClose],
  ]);
  apkUi = u;
  document.body.appendChild(dim);
  u.L = layerPush(function () {
    u.L = null;
    if (apkUi === u) {
      apkUi = null;
      clearTimeout(u.t);
      dim.remove();
    }
  }, false);
}
window.__mxApkProgress = function (d) {
  var u = apkUi;
  if (!u || !d) return;
  if (d.s === 'perm' || d.s === 'cancel') {
    apkUiClose();
    return;
  }
  var total = d.total > 0 ? d.total : 0,
    pct = total ? Math.min(100, Math.round((d.done * 100) / total)) : 0;
  u.bar.style.width = (d.s === 'ok' ? 100 : pct) + '%';
  if (d.s === 'run')
    u.msg.textContent = total
      ? apkMb(d.done) + ' из ' + apkMb(total) + ' МБ · ' + pct + '%'
      : d.done > 0
        ? apkMb(d.done) + ' МБ'
        : 'Подключаемся…';
  else if (d.s === 'pause') u.msg.textContent = 'Ждём сеть…' + (total ? ' ' + pct + '%' : '');
  else if (d.s === 'ok') {
    u.msg.textContent = 'Загрузка завершена. Открываем установщик…';
    u.setButtons([]);
    u.t = setTimeout(apkUiClose, 2500);
  } else if (d.s === 'fail') {
    u.msg.textContent = 'Не удалось скачать обновление (код ' + d.reason + ')';
    u.setButtons([['Закрыть', '', apkUiClose]]);
  }
};
function showUpdatePrompt(rel) {
  if (document.getElementById('mx-upd')) return;
  var label = rel.versionName ? 'v' + rel.versionName : rel.tag;
  var L = null;
  function close() {
    if (L) {
      var x = L;
      L = null;
      layerRelease(x);
    }
    dim.remove();
  }
  function go() {
    close();
    window.open(rel.url, '_blank', 'noopener');
  }
  var canInstall = !!(window.AndroidApkInstaller && window.AndroidApkInstaller.install && rel.apkUrl);
  function install() {
    close();
    apkBegin();
    try {
      window.AndroidApkInstaller.install(rel.apkUrl, rel.apkName || '');
    } catch (e) {
      apkUiClose();
      window.open(rel.url, '_blank', 'noopener');
    }
  }
  var btnRow = h('div', { class: 'mxu-btns', style: 'margin:16px 0 0' });
  (canInstall
    ? [btn('Установить', '', install), btn('Релиз', 'ghost', go), btn('Позже', 'ghost', close)]
    : [btn('Перейти', '', go), btn('Позже', 'ghost', close)]
  ).forEach(function (b) {
    btnRow.appendChild(b);
  });
  var dim = h(
    'div',
    {
      id: 'mx-upd',
      style:
        'position:fixed;inset:0;z-index:2147483000;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;padding:24px',
    },
    h(
      'div',
      {
        style:
          'width:min(92vw,360px);box-sizing:border-box;border-radius:20px;background:var(--surface-color,#212121);color:var(--primary-text-color,#fff);padding:20px;box-shadow:0 10px 40px rgba(0,0,0,.5)',
      },
      h('div', { style: 'font-size:18px;font-weight:600' }, '🚀 Вышла новая версия'),
      h(
        'div',
        { style: 'margin-top:10px;font-size:14px;line-height:1.45;opacity:.85' },
        'Вышла версия ' + label + '. Обновите приложение, чтобы получить новые функции и исправления.'
      ),
      btnRow
    )
  );
  dim.addEventListener('click', function (e) {
    if (e.target === dim) close();
  });
  document.body.appendChild(dim);
  L = layerPush(function () {
    L = null;
    dim.remove();
  }, false); /* системная «Назад» закрывает окно, а не уходит глубже по истории Web K */
}
function checkUpdate() {
  try {
    if (sessionStorage.getItem('mx_upd_shown')) return;
  } catch (e) {}
  jget('/api/update-check').then(
    function (d) {
      if (!d || !d.available || !d.latest) return;
      try {
        sessionStorage.setItem('mx_upd_shown', '1');
      } catch (e) {}
      showUpdatePrompt(d.latest);
    },
    function () {
      /* нет сети — молча: обновление не критично */
    }
  );
}
setTimeout(checkUpdate, 6000);

export { apkBegin, showUpdatePrompt };
