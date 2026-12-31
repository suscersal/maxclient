function openOld(id, title) {
  var acc = new URLSearchParams(location.search).get('account');
  var src =
    '/?ui=classic&open=' + encodeURIComponent(id) + (acc ? '&account=' + encodeURIComponent(acc) : '');
  var box = document.createElement('div');
  box.id = 'mx-old';
  box.innerHTML = '<header><button type="button">‹ Назад</button><span></span></header><iframe></iframe>';
  box.querySelector('span').textContent = title;
  box.querySelector('iframe').src = src;
  var rel = null;
  function drop() {
    box.remove();
    window.removeEventListener('message', onMsg);
  }
  function close() {
    drop();
    if (rel) {
      var r = rel;
      rel = null;
      r();
    }
  }
  function onMsg(e) {
    if (
      e.source === box.querySelector('iframe').contentWindow &&
      e.origin === location.origin &&
      e.data?.mxClose
    )
      close();
  }
  box.querySelector('button').onclick = close;
  window.addEventListener('message', onMsg);
  document.body.appendChild(box);
  /* системная «Назад» закрывает фрейм, а не приложение (стек живёт в mx-ui.js) */
  if (window.__mxBackLayer)
    rel = window.__mxBackLayer(function () {
      rel = null;
      drop();
    });
}

function b64u(x) {
  return btoa(String.fromCharCode(...new TextEncoder().encode(x)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}
function joinByLink() {
  var l = window.prompt('Ссылка-приглашение MAX (группа или канал)', '');
  l = l && l.trim();
  if (!l) return;
  // родной попап приглашения Web K: messages.checkChatInvite → «Вступить»
  location.hash = '#?tgaddr=' + encodeURIComponent('tg://join?invite=' + b64u(l));
}
function legacyOpen(id, title) {
  if (id === 'joinLink') {
    joinByLink();
    return;
  }
  if (id === 'switchClassic') {
    var a = new URLSearchParams(location.search).get('account');
    location.href = '/?setui=classic' + (a ? '&account=' + encodeURIComponent(a) : '');
    return;
  }
  openOld(id, title);
}

export { legacyOpen };
