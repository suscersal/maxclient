import { h, toast } from './mx-ui-components.js';

/* RPC к воркеру */
var bc = null,
  pend = {},
  seq = 0;

try {
  bc = new BroadcastChannel('mx-ui');
  bc.onmessage = function (e) {
    var d = e.data;
    if (d && d.t === 'sendFail') {
      retryBar(d);
      return;
    }
    if (d && d.t === 'toast') {
      toast(d.msg);
      return;
    } /* воркер: понятная причина сбоя загрузки файла */

    if (!d || d.t !== 'res') return;
    var p = pend[d.id];
    if (!p) return;
    delete pend[d.id];
    clearTimeout(p.t);
    if (d.e) p.rej(new Error(d.e));
    else p.res(d.r);
  };
  if (window.AndroidMiniAppWin && window.AndroidMiniAppWin.open)
    bc.postMessage({ t: 'cfg', native: true }); /* воркер: запуски мини-приложений отдавать нативному окну */
} catch (e) {
  bc = null;
}
var retryEl = null,
  retryT = 0;
function retryBar(d) {
  /* сообщение не ушло: кнопка «Повторить» вместо дубля текста */
  if (!retryEl) {
    retryEl = h('div', { class: 'mxu-toast mxu-retry' });
    document.body.appendChild(retryEl);
  }
  retryEl.replaceChildren();
  retryEl.append(
    'Не отправлено' + (d.text ? ': «' + d.text + '»' : ''),
    h(
      'button',
      {
        onclick: function () {
          retryEl.classList.remove('on');
          rpc('retrySend', { oid: d.oid }).catch(function (e) {
            toast('Ошибка: ' + e.message);
          });
        },
      },
      'Повторить'
    )
  );
  retryEl.classList.add('on');
  clearTimeout(retryT);
  retryT = setTimeout(function () {
    retryEl.classList.remove('on');
  }, 15000);
}
function rpc(m, a, ms) {
  return new Promise(function (res, rej) {
    if (!bc) return rej(new Error('BroadcastChannel недоступен'));
    var id = ++seq + '-' + Date.now();
    pend[id] = {
      res: res,
      rej: rej,
      t: setTimeout(function () {
        delete pend[id];
        rej(new Error('воркер не ответил (подождите, пока загрузятся чаты)'));
      }, ms || 12000),
    };
    const account = Number(new URLSearchParams(location.search).get('account')) || 1;
    bc.postMessage({ t: 'req', id, m, a: a || {}, account });
  });
}

export { bc, rpc };
