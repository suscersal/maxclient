/* mx-ui.js — нативные экраны MAX для интерфейса /tg/ (вместо фрейма со старым интерфейсом).
   Оформление — как в Komet: hero-фото профиля, скруглённые карточки, строки с иконками, переключатели.
   Цвета берутся из CSS-переменных Web K (--surface-color и т.д.), поэтому следуют выбранной теме.
   Данные профиля приходят из воркера по BroadcastChannel "mx-ui" (см. ext6 в index.worker-*.js),
   остальное — из REST-ручек bridge (/api/...). Точка входа: window.__mxOpen(id, title). */
(function () {
  var snow = { cv: null, raf: 0, onresize: null };
  'use strict';
  if (window.__mxUi) return;

  /* ------------------------------------------------------------ утилиты */
  function add(el, c) {
    if (c == null || c === false) return;
    if (Array.isArray(c)) { c.forEach(function (x) { add(el, x); }); return; }
    el.appendChild(c.nodeType ? c : document.createTextNode(String(c)));
  }
  function h(tag, attrs) {
    var el = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (k) {
      var v = attrs[k];
      if (v == null || v === false) return;
      if (k === 'class') el.className = v;
      else if (k === 'style') el.style.cssText = v;
      else if (k === 'html') el.innerHTML = v;
      else if (k.slice(0, 2) === 'on' && typeof v === 'function') el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : v);
    });
    for (var i = 2; i < arguments.length; i++) add(el, arguments[i]);
    return el;
  }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  function fmtBytes(b) {
    if (!b) return '0 КБ';
    if (b >= 1073741824) return (b / 1073741824).toFixed(2) + ' ГБ';
    if (b >= 1048576) return (b / 1048576).toFixed(1) + ' МБ';
    return Math.max(1, Math.round(b / 1024)) + ' КБ';
  }
  function fmtDT(ms) {
    if (!ms) return '';
    try { return new Date(ms).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }); } catch (e) { return String(ms); }
  }
  function imgUrl(u) { return u ? '/img?url=' + encodeURIComponent(u) : ''; }
  function hashColor(s) {
    var n = 0, i;
    for (i = 0; i < s.length; i++) n = (n * 31 + s.charCodeAt(i)) >>> 0;
    var hue = n % 360;
    return 'linear-gradient(160deg,hsl(' + hue + ',55%,42%),hsl(' + ((hue + 40) % 360) + ',60%,28%))';
  }
  function jget(url, opt) {
    return fetch(url, opt).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) { if (!r.ok && !(j && (j.ok || j.success))) throw new Error((j && j.error) || ('HTTP ' + r.status)); return j; });
    });
  }
  function jpost(url, body) { return jget(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) }); }

  /* ------------------------------------------------------------ иконки */
  var P = {
    back: '<path d="M19 12H5M11 6l-6 6 6 6"/>',
    chev: '<path d="M9 6l6 6-6 6"/>',
    more: '<circle cx="12" cy="5" r="1.4"/><circle cx="12" cy="12" r="1.4"/><circle cx="12" cy="19" r="1.4"/>',
    chat: '<path d="M4 6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H9l-5 4z"/>',
    bell: '<path d="M6 16v-5a6 6 0 0 1 12 0v5l1.6 2H4.4z"/><path d="M10 21h4"/>',
    phone: '<path d="M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v3a2 2 0 0 1-2 2A15 15 0 0 1 3 6a2 2 0 0 1 2-2z"/>',
    userplus: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0"/><path d="M19 8v6M16 11h6"/>',
    idcard: '<rect x="3" y="5" width="18" height="14" rx="2.5"/><circle cx="9" cy="11" r="2"/><path d="M6 16c.6-1.6 1.8-2.3 3-2.3s2.4.7 3 2.3M14.5 10h4M14.5 13.5h3"/>',
    info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v6"/><circle cx="12" cy="7.6" r=".6"/>',
    copy: '<rect x="8" y="8" width="12" height="12" rx="2.5"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>',
    plus: '<circle cx="12" cy="12" r="9"/><path d="M12 8v8M8 12h8"/>',
    minus: '<circle cx="12" cy="12" r="9"/><path d="M8 12h8"/>',
    eye: '<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
    eyeoff: '<path d="M3 3l18 18"/><path d="M10.6 6.1A9.6 9.6 0 0 1 12 6c6.4 0 10 6 10 6a17 17 0 0 1-3.2 3.9M6.5 7.6A17 17 0 0 0 2 12s3.6 6 10 6a9.7 9.7 0 0 0 4.2-.9"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/>',
    db: '<ellipse cx="12" cy="6" rx="7.5" ry="3"/><path d="M4.5 6v6c0 1.7 3.4 3 7.5 3s7.5-1.3 7.5-3V6M4.5 12v6c0 1.7 3.4 3 7.5 3s7.5-1.3 7.5-3v-6"/>',
    device: '<rect x="7" y="2.5" width="10" height="19" rx="2.5"/><path d="M11 18.5h2"/>',
    shield: '<path d="M12 3l7.5 3v5.5c0 4.6-3.1 8.2-7.5 9.5-4.4-1.3-7.5-4.9-7.5-9.5V6z"/><path d="M9 12l2.2 2.2L15.5 10"/>',
    image: '<rect x="3" y="4" width="18" height="16" rx="2.5"/><circle cx="9" cy="10" r="1.6"/><path d="M4 18l5-5 4 4 3-3 4 4"/>',
    bug: '<rect x="8" y="7" width="8" height="12" rx="4"/><path d="M12 7V4M8 12H4M16 12h4M8 17l-3 2M16 17l3 2M9 5l-1.5-1.5M15 5l1.5-1.5"/>',
    share: '<circle cx="6" cy="12" r="2.5"/><circle cx="17" cy="6" r="2.5"/><circle cx="17" cy="18" r="2.5"/><path d="M8.2 10.8l6.6-3.6M8.2 13.2l6.6 3.6"/>',
    link: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3A4 4 0 0 0 11 18.7l1-1"/>',
    gift: '<rect x="3.5" y="9" width="17" height="11" rx="2"/><path d="M3 9h18v3H3zM12 9v11M12 9c-2.5 0-4.5-.6-4.5-2.4S9 4.2 12 9zM12 9c2.5 0 4.5-.6 4.5-2.4S15 4.2 12 9z"/>',
    bot: '<rect x="4" y="8" width="16" height="11" rx="3"/><path d="M12 8V4.5M8.5 13.5h.01M15.5 13.5h.01M9 16.5h6"/><circle cx="12" cy="4" r="1"/>',
    edit: '<path d="M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16z"/><path d="M13.5 6.5l4 4"/>',
    check: '<path d="M5 12.5l4.5 4.5L19 7"/>',
    trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3"/>',
    refresh: '<path d="M20 11a8 8 0 0 0-14.5-4.5L4 8M4 4v4h4M4 13a8 8 0 0 0 14.5 4.5L20 16M20 20v-4h-4"/>',
    globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.6 3.8 5.6 3.8 9S14.500 18.400 12 21c-2.500-2.600-3.800-5.600-3.800-9S9.500 5.600 12 3z"/>',
    mute: '<path d="M6 16v-5a6 6 0 0 1 9-5.2M18 11v5l1.6 2H5M10 21h4M3 3l18 18"/>',
    classic: '<rect x="3" y="4" width="18" height="14" rx="2.5"/><path d="M8 21h8M12 18v3"/>',
    user: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
    gear: '<circle cx="12" cy="12" r="3"/><path d="M12 2.8l1.6 2.3 2.7-.6.9 2.6 2.6.9-.6 2.7L21.5 12l-2.3 1.6.6 2.7-2.6.9-.9 2.6-2.7-.6L12 21.2l-1.6-2.3-2.7.6-.9-2.6-2.6-.9.6-2.7L2.5 12l2.3-1.6-.6-2.7 2.6-.9.9-2.6 2.7.6z"/>',
    lock: '<rect x="5" y="10.5" width="14" height="10" rx="2.5"/><path d="M8 10.5V8a4 4 0 0 1 8 0v2.5"/>'
  };
  function icon(n, size) {
    var s = size || 24;
    return h('span', { class: 'mxu-ic', html: '<svg viewBox="0 0 24 24" width="' + s + '" height="' + s + '" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' + (P[n] || '') + '</svg>' });
  }

  /* ------------------------------------------------------------ стили */
  var CSS = [
    '.mxu-root{position:fixed;inset:0;z-index:2147483000;background:var(--background-color,#0b0b0d);color:var(--primary-text-color,#fff);overflow:hidden;-webkit-tap-highlight-color:transparent;line-height:1.3}',
    '.mxu-root *{box-sizing:border-box}',
    '.mxu-page{position:absolute;inset:0;isolation:isolate;overflow-y:auto;overflow-x:hidden;background:var(--background-color,#0b0b0d);padding-bottom:calc(36px + env(safe-area-inset-bottom,0px));transform:translateX(100%);transition:transform .26s cubic-bezier(.4,0,.2,1);overscroll-behavior:contain}',
    '.mxu-page.mxu-in{transform:none}',
    '.mxu-bar{position:sticky;top:0;z-index:5;display:flex;align-items:center;gap:6px;padding:calc(8px + env(safe-area-inset-top,0px)) 10px 8px;background:var(--background-color,#0b0b0d)}',
    '.mxu-bar h1{margin:0;font-size:21px;font-weight:700;flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.mxu-ib{width:44px;height:44px;border:0;border-radius:50%;background:transparent;color:inherit;display:grid;place-items:center;cursor:pointer;flex:none}',
    '.mxu-ib:active{background:rgba(128,128,128,.2)}',
    '.mxu-ic{display:inline-flex;flex:none}',
    '.mxu-hero{position:relative;height:min(56vh,480px);min-height:320px;overflow:hidden;background:#1c1c1e}',
    '.mxu-hero>img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}',
    '.mxu-hero-ph{position:absolute;inset:0;display:grid;place-items:center;font-size:120px;font-weight:700;color:rgba(255,255,255,.85)}',
    '.mxu-hero:after{content:"";position:absolute;inset:0;pointer-events:none;background:linear-gradient(to bottom,rgba(0,0,0,.38) 0,rgba(0,0,0,0) 26%,rgba(0,0,0,0) 48%,var(--mxu-fade,rgba(0,0,0,.82)) 100%)}',
    '.mxu-hero-top{position:absolute;left:0;right:0;top:0;z-index:2;display:flex;justify-content:space-between;padding:calc(14px + env(safe-area-inset-top,0px)) 14px 0}',
    '.mxu-fab{width:46px;height:46px;border:0;border-radius:50%;background:rgba(0,0,0,.42);-webkit-backdrop-filter:blur(8px);backdrop-filter:blur(8px);color:#fff;display:grid;place-items:center;cursor:pointer}',
    '.mxu-fab:active{background:rgba(0,0,0,.6)}',
    '.mxu-hero-meta{position:absolute;left:0;right:0;bottom:0;z-index:2;padding:0 24px 16px;color:#fff}',
    '.mxu-name{font-size:34px;line-height:1.08;font-weight:700;text-shadow:0 1px 14px rgba(0,0,0,.55);word-break:break-word}',
    '.mxu-sub{margin-top:8px;font-size:18px;color:rgba(255,255,255,.78);display:flex;align-items:center;gap:8px;text-shadow:0 1px 8px rgba(0,0,0,.5);min-height:24px}',
    '.mxu-dot{width:12px;height:12px;border-radius:50%;background:var(--green-color,#4fcf6e);flex:none}',
    '.mxu-sub .mxu-eye{margin-left:4px;border:0;background:none;color:inherit;cursor:pointer;display:inline-flex;padding:2px}',
    '.mxu-tiles{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin:2px 16px 10px}',
    '.mxu-tile{border:0;border-radius:22px;background:var(--surface-color,#17171a);color:inherit;padding:16px 6px 13px;display:flex;flex-direction:column;align-items:center;gap:8px;font:inherit;font-size:16px;cursor:pointer}',
    '.mxu-tile:active{filter:brightness(1.25)}',
    '.mxu-wide{display:flex;align-items:center;justify-content:center;gap:12px;margin:0 16px 10px;width:calc(100% - 32px);border:0;border-radius:22px;background:var(--surface-color,#17171a);color:inherit;padding:18px;font:inherit;font-size:19px;font-weight:500;cursor:pointer}',
    '.mxu-chips{display:flex;gap:10px;overflow-x:auto;padding:6px 16px 12px;scrollbar-width:none}',
    '.mxu-chips::-webkit-scrollbar{display:none}',
    '.mxu-chip{flex:none;border:0;border-radius:999px;background:var(--surface-color,#17171a);color:inherit;font:inherit;font-size:18px;padding:14px 22px;cursor:pointer}',
    '.mxu-chip.on{background:rgba(128,128,128,.34);font-weight:600}',
    '.mxu-card{margin:0 16px 14px;border-radius:26px;background:var(--surface-color,#17171a);overflow:hidden}',
    '.mxu-sec{margin:20px 28px 8px;font-size:13px;font-weight:600;letter-spacing:.04em;text-transform:uppercase;color:var(--secondary-text-color,#8e8e93)}',
    '.mxu-hint{margin:6px 28px 16px;font-size:13.5px;line-height:1.45;color:var(--secondary-text-color,#8e8e93)}',
    '.mxu-row{display:flex;align-items:center;gap:16px;padding:17px 20px;min-height:62px;position:relative;cursor:default}',
    '.mxu-row.click{cursor:pointer}',
    '.mxu-row.click:active{background:rgba(128,128,128,.14)}',
    '.mxu-row+.mxu-row:before{content:"";position:absolute;left:20px;right:0;top:0;height:1px;background:var(--border-color,rgba(128,128,128,.22))}',
    '.mxu-row.ic+.mxu-row.ic:before{left:60px}',
    '.mxu-row .mxu-ic{color:var(--secondary-text-color,#9a9aa0)}',
    '.mxu-grow{flex:1;min-width:0}',
    '.mxu-t{font-size:18px;font-weight:500;word-break:break-word}',
    '.mxu-s{margin-top:2px;font-size:13.5px;color:var(--secondary-text-color,#8e8e93);word-break:break-word}',
    '.mxu-v{font-size:14px;color:var(--secondary-text-color,#8e8e93);text-align:right;max-width:46%;word-break:break-word}',
    '.mxu-row.danger .mxu-t{color:var(--danger-color,#ff5a52)}',
    '.mxu-info{flex-direction:row}',
    '.mxu-info .mxu-l{font-size:14px;color:var(--secondary-text-color,#8e8e93)}',
    '.mxu-info .mxu-val{margin-top:3px;font-size:19px;font-weight:500;word-break:break-all}',
    '.mxu-extra{display:none}',
    '.mxu-extra.open{display:block}',
    '.mxu-sw{width:52px;height:32px;border-radius:16px;background:rgba(128,128,128,.4);position:relative;flex:none;cursor:pointer;transition:background .18s}',
    '.mxu-sw:after{content:"";position:absolute;left:3px;top:3px;width:26px;height:26px;border-radius:50%;background:#fff;transition:transform .18s;box-shadow:0 1px 3px rgba(0,0,0,.4)}',
    '.mxu-sw.on{background:var(--primary-color,#8774e1)}',
    '.mxu-sw.on:after{transform:translateX(20px)}',
    '.mxu-btn{display:inline-flex;align-items:center;justify-content:center;gap:10px;border:0;border-radius:16px;background:var(--primary-color,#8774e1);color:#fff;font:inherit;font-size:17px;font-weight:600;padding:14px 22px;cursor:pointer}',
    '.mxu-btn.ghost{background:rgba(128,128,128,.22);color:inherit}',
    '.mxu-btn.danger{background:rgba(255,90,82,.16);color:var(--danger-color,#ff5a52)}',
    '.mxu-btn[disabled]{opacity:.45;pointer-events:none}',
    '.mxu-btns{display:flex;flex-wrap:wrap;gap:10px;margin:0 16px 14px}',
    '.mxu-field{display:block;padding:12px 20px 14px;position:relative}',
    '.mxu-field+.mxu-field:before{content:"";position:absolute;left:20px;right:0;top:0;height:1px;background:var(--border-color,rgba(128,128,128,.22))}',
    '.mxu-field span{display:block;font-size:13px;color:var(--secondary-text-color,#8e8e93);margin-bottom:5px}',
    '.mxu-field input,.mxu-field select,.mxu-field textarea{resize:none;width:100%;border:0;outline:0;background:transparent;color:inherit;font:inherit;font-size:17px;padding:2px 0}',
    '.mxu-field select option{color:#000}',
    '.mxu-radio{width:24px;height:24px;border-radius:50%;border:2px solid rgba(128,128,128,.6);flex:none;display:grid;place-items:center}',
    '.mxu-row.sel .mxu-radio{border-color:var(--primary-color,#8774e1);background:var(--primary-color,#8774e1);color:#fff}',
    '.mxu-row.sel .mxu-radio:after{content:"";width:8px;height:8px;border-radius:50%;background:#fff}',
    '.mxu-bar-prog{height:6px;border-radius:3px;background:rgba(128,128,128,.25);overflow:hidden;margin:6px 20px 14px}',
    '.mxu-bar-prog i{display:block;height:100%;background:var(--green-color,#4fcf6e);width:0;transition:width .3s}',
    '.mxu-center{display:flex;flex-direction:column;align-items:center;gap:6px;padding:24px 20px 14px;text-align:center}',
    '.mxu-logo{width:84px;height:84px;border-radius:24px;background:linear-gradient(135deg,var(--primary-color,#8774e1),#4ea4f6);display:grid;place-items:center;color:#fff;font-size:40px;font-weight:700}',
    '.mxu-spin{width:30px;height:30px;border-radius:50%;border:3px solid rgba(128,128,128,.3);border-top-color:var(--primary-color,#8774e1);animation:mxu-r .8s linear infinite;margin:60px auto}',
    '@keyframes mxu-r{to{transform:rotate(360deg)}}',
    '.mxu-toast{pointer-events:none;position:fixed;left:50%;bottom:calc(36px + env(safe-area-inset-bottom,0px));transform:translate(-50%,20px);opacity:0;background:rgba(40,40,44,.96);color:#fff;border-radius:14px;padding:12px 18px;font-size:15px;z-index:2147483100;transition:.2s;max-width:86vw;text-align:center}',
    '.mxu-toast.on{pointer-events:auto;opacity:1;transform:translate(-50%,0)}',
    '.mxu-retry:not(.on){pointer-events:none}',
    '.mxu-snow{position:fixed;inset:0;width:100%;height:100%;pointer-events:none;z-index:2147482000}',
    '.mxu-pc{position:fixed;inset:0;z-index:2147483600;background:var(--background-color,#0b0b0d);color:var(--primary-text-color,#fff);display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;padding:20px}',
    '.mxu-pc-t{font-size:22px;font-weight:700}',
    '.mxu-pc-sub{min-height:20px;color:var(--secondary-text-color,#8e8e93);text-align:center}',
    '.mxu-pc-dots{display:flex;gap:16px;margin:8px 0 18px}',
    '.mxu-pc-dots span{width:14px;height:14px;border-radius:50%;border:2px solid currentColor}',
    '.mxu-pc-dots span.on{background:currentColor}',
    '.mxu-pc-keys{display:grid;grid-template-columns:repeat(3,76px);gap:14px}',
    '.mxu-pc-keys button{height:76px;border:0;border-radius:50%;background:var(--surface-color,#17171a);color:inherit;font-size:28px;cursor:pointer}',
    '.mxu-pc-keys button:active{background:rgba(128,128,128,.35)}',
    '.mxu-pc-x{border:0;background:none;color:inherit;font:inherit;margin-top:8px;cursor:pointer}',
    '.mxu-pc.shake{animation:mxpc .35s}',
    '@keyframes mxpc{0%,100%{transform:none}25%{transform:translateX(-12px)}75%{transform:translateX(12px)}}',
    '.mxu-retry button{margin-left:8px;border:0;border-radius:10px;padding:6px 12px;font:inherit;font-weight:600;background:var(--primary-color,#4da3ff);color:#fff;cursor:pointer}',
    '.mxu-err{margin:30px 28px;text-align:center;color:var(--secondary-text-color,#8e8e93);font-size:15px}',
    '.mxu-gif{display:block;max-width:calc(100% - 32px);max-height:60vh;margin:10px auto;border-radius:20px}',
    '.mxu-tile.dim{opacity:.5}',
    '.mxu-tile.on{background:rgba(128,128,128,.3)}',
    '.mxu-wide .mxu-ic{color:var(--primary-color,#8774e1)}',
    '.mxu-grid{display:grid;grid-template-columns:repeat(3,1fr);gap:3px;margin:0 16px 14px;border-radius:22px;overflow:hidden}',
    '.mxu-gi{position:relative;aspect-ratio:1;background:rgba(128,128,128,.22);overflow:hidden;cursor:pointer}',
    '.mxu-gi img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}',
    '.mxu-gi .mxu-play{position:absolute;right:6px;bottom:6px;width:26px;height:26px;border-radius:50%;background:rgba(0,0,0,.55);color:#fff;display:grid;place-items:center;font-size:11px}',
    '.mxu-ava{width:46px;height:46px;border-radius:50%;object-fit:cover;flex:none;display:grid;place-items:center;color:#fff;font-weight:700;font-size:19px;overflow:hidden}',
    '.mxu-ava img{width:100%;height:100%;object-fit:cover}',
    '.mxu-menu-bg{position:fixed;inset:0;z-index:2147483050}',
    '.mxu-menu{position:fixed;right:14px;top:calc(68px + env(safe-area-inset-top,0px));min-width:220px;border-radius:18px;background:var(--surface-color,#17171a);box-shadow:0 8px 30px rgba(0,0,0,.45);overflow:hidden;padding:6px 0;z-index:2147483051}',
    '.mxu-menu button{display:flex;align-items:center;gap:14px;width:100%;border:0;background:none;color:inherit;font:inherit;font-size:16px;padding:13px 18px;text-align:left;cursor:pointer}',
    '.mxu-menu button:active{background:rgba(128,128,128,.18)}',
    '.mxu-menu .mxu-ic{color:var(--secondary-text-color,#8e8e93)}',
    '.mxu-viewer{position:absolute;inset:0;background:#000;display:grid;place-items:center}',
    '.mxu-viewer img{max-width:100%;max-height:100%;object-fit:contain}',
    '.mxu-empty{padding:34px 24px;text-align:center;color:var(--secondary-text-color,#8e8e93);font-size:15px}',
    '@media (min-width:900px){.mxu-root{background:rgba(0,0,0,.6)}.mxu-page{width:560px;left:50%;right:auto;margin-left:-280px;box-shadow:0 0 40px rgba(0,0,0,.5)}}'
  ].join('\n');
  var st = document.createElement('style'); st.id = 'mxu-css'; st.textContent = CSS; document.head.appendChild(st);

  /* ------------------------------------------------------------ RPC к воркеру */
  var bc = null, pend = {}, seq = 0;
  /* APK: разрешаем обход X-Frame-Options/CSP frame-ancestors для хоста мини-приложения (MiniAppFrameFix.kt), иначе iframe покажет ERR_BLOCKED_BY_RESPONSE */
  function openMiniNative(url, title, bot) {   /* APK: нативное окно (как в Komet); иначе — iframe-оверлей */
    if (!url) return;
    try { if (window.AndroidMiniAppWin && window.AndroidMiniAppWin.open) { window.AndroidMiniAppWin.open(String(url), String(title || ''), Number(bot) || 0); return; } } catch (e) { }
    miniHost(url); appOverlay(url);
  }
  function miniHost(url) {
    try { if (window.AndroidMiniApp && window.AndroidMiniApp.allowFrameHost) window.AndroidMiniApp.allowFrameHost(String(url)); } catch (e) { }
  }
  try {
    bc = new BroadcastChannel('mx-ui');
    bc.onmessage = function (e) {
      var d = e.data;
      if (d && d.t === 'sendFail') { retryBar(d); return; }
      if (d && d.t === 'toast') { toast(d.msg); return; }   /* воркер: понятная причина сбоя загрузки файла */
      if (d && d.t === 'webapp') { miniHost(d.url); return; }
      if (d && d.t === 'webapp-open') { openMiniNative(d.url, d.title, d.bot); return; }   /* кнопка бота / меню бота → нативное окно */   /* воркер выдал адрес мини-приложения (requestWebView) */
      if (!d || d.t !== 'res') return;
      var p = pend[d.id]; if (!p) return;
      delete pend[d.id]; clearTimeout(p.t);
      if (d.e) p.rej(new Error(d.e)); else p.res(d.r);
    };
    if (window.AndroidMiniAppWin && window.AndroidMiniAppWin.open) bc.postMessage({ t: 'cfg', native: true });   /* воркер: запуски мини-приложений отдавать нативному окну */
  } catch (e) { bc = null; }
  var retryEl = null, retryT = 0;
  function retryBar(d) {   /* сообщение не ушло: кнопка «Повторить» вместо дубля текста */
    if (!retryEl) { retryEl = h('div', { class: 'mxu-toast mxu-retry' }); document.body.appendChild(retryEl); }
    retryEl.innerHTML = '';
    add(retryEl, ['Не отправлено' + (d.text ? ': «' + d.text + '»' : ''), h('button', { onclick: function () { retryEl.classList.remove('on'); rpc('retrySend', { oid: d.oid }).catch(function (e) { toast('Ошибка: ' + e.message); }); } }, 'Повторить')]);
    retryEl.classList.add('on'); clearTimeout(retryT); retryT = setTimeout(function () { retryEl.classList.remove('on'); }, 15000);
  }
  function rpc(m, a, ms) {
    return new Promise(function (res, rej) {
      if (!bc) return rej(new Error('BroadcastChannel недоступен'));
      var id = (++seq) + '-' + Date.now();
      pend[id] = { res: res, rej: rej, t: setTimeout(function () { delete pend[id]; rej(new Error('воркер не ответил (подождите, пока загрузятся чаты)')); }, ms || 12000) };
      bc.postMessage({ t: 'req', id: id, m: m, a: a || {} });
    });
  }

  /* ------------------------------------------------------------ каркас страниц */
  /* Системная «Назад» (Android-жест/кнопка, кнопка браузера) закрывает верхний экран, а не выходит из приложения.
     Пока открыт хоть один слой, в истории лежит одна «страховочная» запись; popstate снимает верхний слой.
     Слоями могут быть и чужие оверлеи (фрейм классического UI): window.__mxBackLayer(close) → release(). */
  var root = null, pages = [], layers = [], sent = false, sentIdx = null, skipPop = null, foreign = 0;
  /* Web K сам вызывает history.back()/go(), когда закрывает меню, вкладку настроек или попап. Если такой вызов придётся
     на нашу запись-страховку, это не «Назад» пользователя. Системная «Назад» JS-вызовов не делает — так их и различаем. */
  var nativeBack = history.back, nativeGo = history.go;
  history.back = function () { foreign = Date.now(); return nativeBack.apply(history, arguments); };
  history.go = function () { foreign = Date.now(); return nativeGo.apply(history, arguments); };
  function ownBack() { return nativeBack.call(history); }
  function navIdx() { try { return window.navigation && navigation.currentEntry ? navigation.currentEntry.index : null; } catch (e) { return null; } }
  /* history.back() выполняется асинхронно. Если слой закрыли и тут же открыли новый (окно обновления → окно прогресса, меню → экран),
     pushState до завершения прежнего ownBack() ставит запись не туда: sentIdx устаревает, и следующая «Назад» закрывает наш слой раньше экрана Web K.
     Поэтому новую запись откладываем до popstate от ownBack (страховочный таймер — на случай, если событие не придёт). */
  var pushAfterSkip = false, afterCbs = [], skipSeq = 0;
  function flushAfterSkip() {
    if (!pushAfterSkip) return;
    pushAfterSkip = false;
    var cbs = afterCbs.splice(0); syncSent();
    cbs.forEach(function (c) { try { c(); } catch (e) { } });
  }
  function syncSent(cb) {
    if (layers.length && !sent) {
      if (skipPop !== null) { pushAfterSkip = true; if (cb) afterCbs.push(cb); return; }
      try { history.pushState({ mxu: 1 }, ''); sent = true; sentIdx = navIdx(); } catch (e) { } if (cb) cb();
    }
    else if (!layers.length && sent) {
      sent = false; skipPop = cb || true;
      var seq = ++skipSeq;
      try {
        ownBack();
        setTimeout(function () { if (skipSeq === seq && skipPop !== null) { var f = skipPop; skipPop = null; if (typeof f === 'function') f(); flushAfterSkip(); } }, 600);
      } catch (e) { skipPop = null; if (cb) cb(); }
    }
    else if (cb) cb();
  }
  function layerPush(close, isPage) { var L = { close: close, page: !!isPage }; layers.push(L); syncSent(); return L; }
  function layerRelease(L) { var i = layers.indexOf(L); if (i >= 0) layers.splice(i, 1); syncSent(); }
  window.addEventListener('popstate', function (e) {
    if (window.__mxNavTrace) window.__mxNavTrace('popstate state=' + (e.state ? (e.state.mxu ? 'M' : 'W') : '-') + ' idx=' + navIdx() + ' sent=' + sent + ' sentIdx=' + sentIdx + ' skipPop=' + (skipPop !== null) + ' слоёв=' + layers.length + ' чужой back ' + (foreign ? (Date.now() - foreign) + ' мс назад' : 'нет'));
    if (skipPop !== null) { var f = skipPop; skipPop = null; e.stopImmediatePropagation(); if (typeof f === 'function') f(); flushAfterSkip(); return; }
    if (!sent) return;
    var idx = navIdx();
    if (idx != null && sentIdx != null && idx >= sentIdx) return;      // не откат назад (чужой hash/pushState) — не наше событие
    if (foreign && Date.now() - foreign < 800) {                       // Web K сам сделал back и снял нашу запись: вернём её
      foreign = 0; sent = false; setTimeout(syncSent, 0); return;      // событие не глушим — Web K ждёт его для своих окон
    }
    e.stopImmediatePropagation(); sent = false;           // запись-страховку браузер уже снял
    var L = layers.pop(); if (L) { try { L.close(); } catch (er) { } }
    syncSent();                                           // остались слои — вернём запись
  }, true);
  /* Web K (appNavigationController) в режиме Navigation API слушает не popstate, а navigate: любой traverse он считает «Назад на корне»
     и, когда его стек пуст, ставит НОВУЮ запись (navigation.navigate … history:'push'). Так возвращается запись, которую мы только что сняли,
     и история растёт на каждом втором закрытии. Поэтому возврат с НАШЕЙ страховочной записи скрываем от Web K:
     ранний слушатель (inline в index.html, до модулей Web K) спрашивает window.__mxNavHide. Чужой back (Web K закрывает своё окно) не трогаем. */
  window.__mxNavHide = function (e) {
    try {
      if (!e || e.navigationType !== 'traverse' || !e.destination) return false;
      var cur = navIdx(), dst = e.destination.index;
      if (cur == null || dst == null || dst >= cur) return false;
      var mine = (skipPop !== null) || (sent && sentIdx != null && cur === sentIdx && !(foreign && Date.now() - foreign < 800));
      if (mine && window.__mxNavTrace) window.__mxNavTrace('navigate скрыт от Web K (возврат с нашей записи) idx ' + cur + ' → ' + dst);
      return mine;
    } catch (x) { return false; }
  };
  function ensureRoot() {
    if (root) return root;
    root = h('div', { class: 'mxu-root' });
    document.body.appendChild(root);
    updateTheme();
    document.addEventListener('keydown', onKey, true);
    return root;
  }
  function updateTheme() {
    if (!root) return;
    var bg = getComputedStyle(root).backgroundColor, m = bg.match(/\d+(\.\d+)?/g) || [11, 11, 13];
    var lum = (0.2126 * m[0] + 0.7152 * m[1] + 0.0722 * m[2]) / 255;
    root.style.setProperty('--mxu-fade', lum < 0.5 ? bg : 'rgba(0,0,0,.78)');
  }
  function dropRoot() { if (root) { root.remove(); root = null; document.removeEventListener('keydown', onKey, true); } }
  function onKey(e) { if (e.key === 'Escape' && layers.length) { e.stopPropagation(); back(); } }
  function removePage(pg) {
    var i = pages.indexOf(pg); if (i >= 0) pages.splice(i, 1);
    pg.el.classList.remove('mxu-in');
    setTimeout(function () { pg.el.remove(); if (!pages.length) dropRoot(); }, 270);
  }
  /* кнопка «назад» в интерфейсе = то же, что системная */
  function back() {
    var L = layers[layers.length - 1]; if (!L) return;
    if (sent) { try { ownBack(); return; } catch (e) { } }
    layers.pop(); L.close(); syncSent();
  }
  /* Кнопки Web K на сенсорных экранах слушают mousedown, а не click: el.click() там ничего не делает */
  function press(el) { if ('ontouchstart' in window) el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 })); else el.click(); }
  /* Свайп вправо = назад: наш экран → вкладка настроек / правая панель → открытый чат.
     На iOS не включаем: там у Web K свой свайп, иначе «назад» сработало бы дважды. */
  (function () {
    if (/iPad|iPhone|iPod/.test(navigator.userAgent)) return;
    var st = null;
    function scrolled(el) { for (; el && el !== document.body; el = el.parentElement) if (el.scrollLeft > 0 && el.scrollWidth > el.clientWidth) return true; return false; }
    function shown(el) { var r = el.getBoundingClientRect(); return r.width > 0 && r.right > 0 && r.left < innerWidth && getComputedStyle(el).visibility !== 'hidden'; }
    function goBack() {
      if (layers.length) return back();
      var cl = document.body.classList, sel = null;
      if (cl.contains('is-right-column-shown')) sel = '#column-right .sidebar-slider-item.active .sidebar-close-button';
      else if (cl.contains('is-left-column-shown')) sel = '#column-left .sidebar-slider-item.active:not(.item-main) .sidebar-close-button';
      else if (innerWidth < 900) return history.back();   /* открыт чат */
      var b = sel && [].slice.call(document.querySelectorAll(sel)).filter(shown)[0];
      if (b) b.click();
    }
    document.addEventListener('touchstart', function (e) {
      st = null;
      var t = e.target;
      if (e.touches.length !== 1 || !t.closest || t.closest('input, textarea, [contenteditable="true"], canvas, .media-viewer-whole, #stories-viewer, .stories-viewer, .popup, .btn-menu, .menu-horizontal-div')) return;
      if (document.querySelector('.popup.active, .btn-menu.active, .media-viewer-whole, .chat-input.is-selecting') || scrolled(t)) return;
      st = { x: e.touches[0].clientX, y: e.touches[0].clientY, t: Date.now() };
    }, { capture: true, passive: true });
    document.addEventListener('touchend', function (e) {
      var a = st; st = null; if (!a) return;
      var dx = e.changedTouches[0].clientX - a.x, dy = Math.abs(e.changedTouches[0].clientY - a.y);
      if (dx > 90 && dy < dx / 2 && Date.now() - a.t < 600) goBack();
    }, { capture: true, passive: true });
    document.addEventListener('touchcancel', function () { st = null; }, { capture: true, passive: true });
  })();
  /* закрыть все экраны MAX (например, перед переходом в чат); cb вызовется, когда история приведена в порядок */
  function closeAll(cb) {
    var ps = pages.slice(); pages.length = 0; ps.forEach(function (p) { p.el.remove(); });
    layers = layers.filter(function (l) { return !l.page; });
    dropRoot();
    syncSent(cb);
  }
  function page(opts) {
    ensureRoot();
    var el = h('div', { class: 'mxu-page' }), body = h('div', { class: 'mxu-body' });
    var title = h('h1', null, opts.title || '');
    if (!opts.hero) el.appendChild(h('div', { class: 'mxu-bar' }, h('button', { class: 'mxu-ib', 'aria-label': 'Назад', onclick: back }, icon('back')), title, opts.right || null));
    el.appendChild(body);
    root.appendChild(el);
    var pg = { el: el, body: body, title: title, setTitle: function (t) { title.textContent = t; }, spin: function () { body.innerHTML = ''; body.appendChild(h('div', { class: 'mxu-spin' })); } };
    pages.push(pg);
    layerPush(function () { removePage(pg); }, true);
    requestAnimationFrame(function () { requestAnimationFrame(function () { el.classList.add('mxu-in'); }); });
    return pg;
  }
  var toastEl = null, toastT = 0;
  function toast(msg) {
    if (!toastEl) { toastEl = h('div', { class: 'mxu-toast' }); document.body.appendChild(toastEl); }
    toastEl.textContent = msg; toastEl.classList.add('on');
    clearTimeout(toastT); toastT = setTimeout(function () { toastEl.classList.remove('on'); }, 2200);
  }
  function copy(text, what) {
    function done() { toast((what || 'Значение') + ' скопировано'); }
    try { navigator.clipboard.writeText(String(text)).then(done, fallback); } catch (e) { fallback(); }
    function fallback() {
      var t = h('textarea', { style: 'position:fixed;opacity:0' }); t.value = String(text); document.body.appendChild(t); t.select();
      try { document.execCommand('copy'); done(); } catch (e) { toast('Не удалось скопировать'); } t.remove();
    }
  }
  function errBox(e) { return h('div', { class: 'mxu-err' }, '⚠️ ' + (e && e.message || e)); }

  /* ------------------------------------------------------------ компоненты */
  function card() { var c = h('div', { class: 'mxu-card' }); add(c, [].slice.call(arguments)); return c; }
  function sec(t) { return h('div', { class: 'mxu-sec' }, t); }
  function hint(t) { return h('div', { class: 'mxu-hint' }, t); }
  function row(o) {
    var r = h('div', { class: 'mxu-row' + (o.icon ? ' ic' : '') + (o.onclick ? ' click' : '') + (o.danger ? ' danger' : '') + (o.sel ? ' sel' : ''), onclick: o.onclick || null });
    if (o.icon) r.appendChild(icon(o.icon));
    if (o.radio) r.appendChild(h('span', { class: 'mxu-radio' }));
    r.appendChild(h('div', { class: 'mxu-grow' }, h('div', { class: 't mxu-t' }, o.title), o.sub ? h('div', { class: 'mxu-s' }, o.sub) : null));
    if (o.value != null) r.appendChild(h('div', { class: 'mxu-v' }, o.value));
    if (o.toggle) r.appendChild(sw(o.toggle.on, o.toggle.onchange));
    if (o.chev) r.appendChild(icon('chev', 20));
    return r;
  }
  function sw(on, cb) {
    var s = h('div', { class: 'mxu-sw' + (on ? ' on' : ''), role: 'switch', 'aria-checked': on ? 'true' : 'false' });
    s.addEventListener('click', function (e) {
      e.stopPropagation(); var v = !s.classList.contains('on');
      s.classList.toggle('on', v); s.setAttribute('aria-checked', v ? 'true' : 'false'); if (cb) cb(v);
    });
    return s;
  }
  function infoRow(label, value, o) {
    o = o || {};
    var r = h('div', { class: 'mxu-row mxu-info' + (o.copy ? ' click' : ''), onclick: o.copy ? function () { copy(value, label); } : null },
      h('div', { class: 'mxu-grow' }, h('div', { class: 'mxu-l' }, label), h('div', { class: 'mxu-val' }, value)));
    if (o.copy) r.appendChild(h('span', { style: 'color:var(--secondary-text-color,#8e8e93)' }, icon('copy', 22)));
    return r;
  }
  function field(label, input) { return h('label', { class: 'mxu-field' }, h('span', null, label), input); }
  function btn(text, cls, cb, ic) { return h('button', { class: 'mxu-btn' + (cls ? ' ' + cls : ''), onclick: cb }, ic ? icon(ic, 20) : null, text); }

  function hero(o) {
    var w = h('div', { class: 'mxu-hero' });
    var ph = h('div', { class: 'mxu-hero-ph', style: 'background:' + hashColor(o.title || '?') }, (o.title || '?').trim().charAt(0).toUpperCase());
    w.appendChild(ph);
    if (o.photo) {
      var img = h('img', { alt: '', src: imgUrl(o.photo) });
      img.onerror = function () {
        if (o.photoSmall && img.dataset.fb !== '1') { img.dataset.fb = '1'; img.src = imgUrl(o.photoSmall); } else img.remove();
      };
      w.appendChild(img);
    }
    var top = h('div', { class: 'mxu-hero-top' }, h('button', { class: 'mxu-fab', 'aria-label': 'Назад', onclick: back }, icon('back')), h('div', null, o.right || null));
    var sub = h('div', { class: 'mxu-sub' });
    if (o.dot) sub.appendChild(h('span', { class: 'mxu-dot' }));
    if (o.subText) sub.appendChild(h('span', null, o.subText));
    var meta = h('div', { class: 'mxu-hero-meta' }, h('div', Object.assign({ class: 'mxu-name' }, o.userId != null ? { 'data-mxb-user': String(o.userId) } : {}), o.title || ''), sub);
    w.appendChild(top); w.appendChild(meta);
    w.sub = sub;
    return w;
  }

  /* ------------------------------------------------------------ профиль: общие куски */
  function presenceText(p) {
    if (!p) return '';
    if (p.k === 'online') return { text: 'онлайн', dot: true };
    if (p.k === 'offline' && p.t) {
      var d = new Date(p.t), now = new Date(), same = d.toDateString() === now.toDateString();
      return { text: 'был(-а) ' + (same ? 'в ' + d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' }) : d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' })) };
    }
    return { text: 'был(-а) недавно' };
  }
  function maskPhone(ph) {
    var d = String(ph || '').replace(/\D/g, ''); if (!d) return '';
    return '+' + d.slice(0, d.length > 10 ? d.length - 10 : 1) + ' ••• ••• ••-' + d.slice(-2);
  }
  function fullPhone(ph) { var d = String(ph || '').replace(/\D/g, ''); return d ? '+' + d : ''; }
  function statusLabel(s) { return s === 0 || s == null ? 'ACTIVE' : String(s); }
  function genderLabel(g) { return g === 1 ? 'мужской' : g === 2 ? 'женский' : ''; }

  /* Карточка Info: ID чата / ID пользователя / Создан / Статус (как в Komet), «⊕» раскрывает доп. поля контакта */
  function infoCard(p) {
    var extras = [];
    if (p.registrationTime) extras.push(['Дата регистрации', fmtDT(p.registrationTime)]);
    if (p.updateTime) extras.push(['Обновлён', fmtDT(p.updateTime)]);
    if (p.country) extras.push(['Страна', p.country]);
    if (genderLabel(p.gender)) extras.push(['Пол', genderLabel(p.gender)]);
    if (p.phone && !p.self) extras.push(['Телефон', fullPhone(p.phone)]);
    if (p.accountStatus) extras.push(['Статус аккаунта', String(p.accountStatus)]);
    if (p.options && p.options.length) extras.push(['Флаги', p.options.join(', ')]);
    if (p.link) extras.push(['Ссылка', p.link]);
    var c = card();
    if (p.chatId != null) {
      var first = infoRow('ID чата', String(p.chatId), { copy: true });
      if (extras.length) {
        var ex = h('div', { class: 'mxu-extra' }), tog = h('button', { class: 'mxu-ib', 'aria-label': 'Дополнительно', style: 'margin:-8px -10px -8px 0;color:var(--secondary-text-color,#8e8e93)' }, icon('plus', 26));
        extras.forEach(function (x) { ex.appendChild(infoRow(x[0], x[1], { copy: true })); });
        tog.addEventListener('click', function (e) {
          e.stopPropagation(); var o = ex.classList.toggle('open');
          tog.innerHTML = ''; tog.appendChild(icon(o ? 'minus' : 'plus', 26));
        });
        first.querySelector('span').replaceWith(tog);
        c.appendChild(first); c.appendChild(infoRow('ID пользователя', String(p.id), { copy: true }));
        if (p.chatCreated) c.appendChild(infoRow('Создан', fmtDT(p.chatCreated), { copy: true }));
        c.appendChild(infoRow('Статус', p.chatStatus || statusLabel(p.accountStatus), {}));
        c.appendChild(ex);
        return c;
      }
      c.appendChild(first);
    }
    c.appendChild(infoRow('ID пользователя', String(p.id), { copy: true }));
    if (p.registrationTime) c.appendChild(infoRow('Создан', fmtDT(p.registrationTime), { copy: true }));
    else if (p.chatCreated) c.appendChild(infoRow('Создан', fmtDT(p.chatCreated), { copy: true }));
    c.appendChild(infoRow('Статус', p.chatStatus || statusLabel(p.accountStatus), {}));
    if (p.country) c.appendChild(infoRow('Страна', p.country, { copy: true }));
    if (p.link) c.appendChild(infoRow('Ссылка', p.link, { copy: true }));
    return c;
  }

  /* ------------------------------------------------------------ экраны */
  var S = {};

  /* Мой профиль — hero + Info + все пункты MAX */
  S.profile = function () {
    var pg = page({ hero: true });
    pg.spin();
    rpc('me').then(function (p) {
      pg.body.innerHTML = '';
      var title = p.name || 'Профиль';
      var h0 = hero({ title: title, photo: p.photo, photoSmall: p.photoSmall, dot: true, subText: 'онлайн', userId: p.id });
      if (p.phone) {
        var shown = false, ph = h('span', null, maskPhone(p.phone));
        var eye = h('button', { class: 'mxu-eye', 'aria-label': 'Показать номер' }, icon('eyeoff', 22));
        eye.addEventListener('click', function () { shown = !shown; ph.textContent = shown ? fullPhone(p.phone) : maskPhone(p.phone); eye.innerHTML = ''; eye.appendChild(icon(shown ? 'eye' : 'eyeoff', 22)); });
        var line = h('div', { class: 'mxu-sub', style: 'margin-top:4px;font-size:16px' }, ph, eye);
        h0.querySelector('.mxu-hero-meta').appendChild(line);
      }
      pg.body.appendChild(h0);
      pg.body.appendChild(sec('Аккаунт'));
      p.self = true; pg.body.appendChild(infoCard(p));
      if (p.desc) { pg.body.appendChild(sec('О себе')); pg.body.appendChild(card(h('div', { class: 'mxu-row' }, h('div', { class: 'mxu-grow' }, h('div', { class: 'mxu-t', style: 'font-weight:400;font-size:17px;white-space:pre-wrap' }, p.desc))))); }
    }, function (e) { pg.body.innerHTML = ''; pg.body.appendChild(hero({ title: 'Профиль' })); pg.body.appendChild(errBox(e)); });
  };

  /* Профиль контакта / чата — как в Komet: hero, плитки (Чат / Звук / Звонок), «Добавить в контакты», вкладки */
  function tile(ic, text, cb, cls) { return h('button', { class: 'mxu-tile' + (cls ? ' ' + cls : ''), onclick: cb }, icon(ic, 28), text); }
  function avatar(photo, title, size) {
    var el = h('div', { class: 'mxu-ava', style: 'background:' + hashColor(title || '?') + (size ? ';width:' + size + 'px;height:' + size + 'px' : '') }, (title || '?').trim().charAt(0).toUpperCase());
    if (photo) { var im = h('img', { alt: '', src: imgUrl(photo) }); im.onerror = function () { im.remove(); }; el.appendChild(im); }
    return el;
  }
  function showMenu(items) {
    ensureRoot();
    var bg = h('div', { class: 'mxu-menu-bg' }), m = h('div', { class: 'mxu-menu' }), L = null;
    function close() { if (L) { var x = L; L = null; layerRelease(x); } bg.remove(); m.remove(); }
    items.forEach(function (it) { m.appendChild(h('button', { onclick: function () { close(); it.run(); } }, icon(it.icon, 22), it.text)); });
    bg.addEventListener('click', close);
    root.appendChild(bg); root.appendChild(m);
    L = layerPush(function () { L = null; bg.remove(); m.remove(); }, false);   /* системная «Назад» закрывает меню, а не экран под ним */
  }
  function viewer(url, title) {
    var pg = page({ title: title || 'Фото' });
    pg.el.style.background = '#000'; pg.el.querySelector('.mxu-bar').style.background = '#000'; pg.el.querySelector('.mxu-bar').style.color = '#fff';
    pg.body.appendChild(h('div', { class: 'mxu-viewer', style: 'position:fixed;top:60px;left:0;right:0;bottom:0' }, h('img', { alt: '', src: imgUrl(url) })));
  }
  function goChat(a) { closeAll(function () { try { location.hash = '#' + (a.group ? -Math.abs(a.id) : a.id); } catch (e) { } }); }

  S.contact = function (a) {
    a = a || {};
    var pg = page({ hero: true });
    pg.spin();
    rpc(a.group ? 'chat' : 'contact', { id: a.id }).then(function (p) {
      pg.body.innerHTML = '';
      var ps = a.group ? { text: p.members ? p.members + ' участн.' : '' } : presenceText(p.presence);
      var items = [{ icon: 'copy', text: 'Копировать ID', run: function () { copy(p.id, 'ID'); } }];
      if (p.link) items.push({ icon: 'link', text: 'Копировать ссылку', run: function () { copy(p.link, 'Ссылка'); } });
      if (p.phone && !a.group) items.push({ icon: 'phone', text: 'Копировать номер', run: function () { copy(fullPhone(p.phone), 'Номер'); } });
      var more = h('button', { class: 'mxu-fab', 'aria-label': 'Меню', onclick: function () { showMenu(items); } }, icon('more'));
      pg.body.appendChild(hero({ title: p.name || ('ID ' + a.id), photo: p.photo, photoSmall: p.photoSmall, dot: ps && ps.dot, subText: ps && ps.text, right: more, userId: a.group ? null : p.id }));

      var tiles = h('div', { class: 'mxu-tiles' }), muted = !!p.muted;
      tiles.appendChild(tile('chat', 'Чат', function () { goChat(a); }));
      var snd;
      function mkSnd() { return tile(muted ? 'mute' : 'bell', muted ? 'Без звука' : 'Звук', toggleSound, muted ? 'on' : (p.canMute ? '' : 'dim')); }
      function toggleSound() {
        if (!p.canMute) return toast('Сначала откройте чат — диалога ещё нет');
        var want = !muted;
        rpc('mute', { id: a.id, group: !!a.group, mute: want }).then(function () {
          muted = want; var n = mkSnd(); snd.replaceWith(n); snd = n;
          toast(muted ? 'Уведомления выключены' : 'Уведомления включены');
        }, function (e) { toast('Ошибка: ' + e.message); });
      }
      snd = mkSnd();
      tiles.appendChild(snd);
      var canCall = !a.group && !p.bot && !p.self;
      tiles.appendChild(tile('phone', 'Звонок', function () {
        if (a.group) return toast('Групповые звонки не поддерживаются');
        if (p.bot || p.self) return toast('Этому контакту позвонить нельзя');
        var ph = p.photoSmall || p.photo;
        ensureCalls().then(function (M) {
          M.start(a.id, { name: p.name, avatarUrl: ph ? imgUrl(ph) : null });
        }, function (e) { toast('Звонки: ' + e.message); });
      }, canCall ? '' : 'dim'));
      pg.body.appendChild(tiles);
      tiles.after(card(row({ icon: 'db', title: 'Папки', sub: 'Добавить чат в папку', chev: 1, onclick: function () { open('chatFolders', { id: a.id, group: !!a.group }); } })));
      if (a.group) rpc('admInfo', { id: a.id }).then(function (ai) {
        if (!admManage(ai)) return;
        tiles.after(card(row({ icon: 'gear', title: 'Управление ' + (ai.type === 'CHANNEL' ? 'каналом' : 'группой'), sub: ai.isOwner ? 'Вы владелец' : 'Вы администратор', chev: 1, onclick: function () { open('chatAdmin', { id: a.id }); } })));
      }, function () { });

      if (!a.group && p.isContact === false && !p.bot && !p.self) {
        var addB = h('button', { class: 'mxu-wide', onclick: function () {
          rpc('addContact', { id: a.id }).then(function () { addB.remove(); toast('Контакт добавлен'); }, function (e) { toast('Ошибка: ' + e.message); });
        } }, icon('userplus', 26), 'Добавить в контакты');
        pg.body.appendChild(addB);
      }

      var tabs = a.group ? [['media', 'Медиа'], ['info', 'Info'], ['files', 'Файлы']] : [['common', 'Общие чаты'], ['media', 'Медиа'], ['info', 'Info'], ['files', 'Файлы']];
      var chips = h('div', { class: 'mxu-chips' }), body = h('div'), cache = {}, TAB = {};
      TAB.info = function (box) {
        if (p.desc) box.appendChild(card(h('div', { class: 'mxu-row' }, h('div', { class: 'mxu-grow' }, h('div', { class: 'mxu-l', style: 'font-size:14px;color:var(--secondary-text-color,#8e8e93)' }, a.group ? 'Описание' : 'О себе'), h('div', { class: 'mxu-t', style: 'font-weight:400;font-size:17px;margin-top:3px;white-space:pre-wrap' }, p.desc)))));
        box.appendChild(infoCard(p));
      };
      TAB.common = function (box) {
        box.appendChild(h('div', { class: 'mxu-spin', style: 'margin:30px auto' }));
        rpc('common', { id: a.id }).then(function (r) {
          box.innerHTML = '';
          if (!r.chats.length) return box.appendChild(h('div', { class: 'mxu-empty' }, 'Общих групп нет'));
          var c = card();
          r.chats.forEach(function (g) {
            c.appendChild(h('div', { class: 'mxu-row click', onclick: function () { goChat({ id: g.id, group: true }); } }, avatar(g.photo, g.title), h('div', { class: 'mxu-grow' }, h('div', { class: 'mxu-t' }, g.title), g.members ? h('div', { class: 'mxu-s' }, g.members + ' участн.') : null)));
          });
          box.appendChild(c);
        }, function (e) { box.innerHTML = ''; box.appendChild(errBox(e)); });
      };
      TAB.media = function (box) {
        box.appendChild(h('div', { class: 'mxu-spin', style: 'margin:30px auto' }));
        rpc('media', { id: a.id, group: !!a.group, kind: 'media' }).then(function (r) {
          box.innerHTML = '';
          if (!r.items.length) return box.appendChild(h('div', { class: 'mxu-empty' }, 'Медиафайлов нет'));
          var g = h('div', { class: 'mxu-grid' });
          r.items.forEach(function (it) {
            var cell = h('div', { class: 'mxu-gi', onclick: function () { if (it.url) viewer(it.url, it.t === 'VIDEO' ? 'Видео' : 'Фото'); } });
            if (it.url) { var im = h('img', { alt: '', loading: 'lazy', src: imgUrl(it.url) }); im.onerror = function () { im.remove(); }; cell.appendChild(im); }
            if (it.t === 'VIDEO') cell.appendChild(h('span', { class: 'mxu-play' }, '▶'));
            g.appendChild(cell);
          });
          box.appendChild(g);
        }, function (e) { box.innerHTML = ''; box.appendChild(errBox(e)); });
      };
      TAB.files = function (box) {
        box.appendChild(h('div', { class: 'mxu-spin', style: 'margin:30px auto' }));
        rpc('media', { id: a.id, group: !!a.group, kind: 'files' }).then(function (r) {
          box.innerHTML = '';
          if (!r.items.length) return box.appendChild(h('div', { class: 'mxu-empty' }, 'Файлов нет'));
          var c = card();
          r.items.forEach(function (it) { c.appendChild(row({ icon: 'idcard', title: it.name || 'Файл', sub: [it.size ? fmtBytes(it.size) : '', it.time ? fmtDT(it.time) : ''].filter(Boolean).join(' · ') })); });
          box.appendChild(c); box.appendChild(hint('Чтобы скачать файл, откройте его в чате.'));
        }, function (e) { box.innerHTML = ''; box.appendChild(errBox(e)); });
      };
      function select(k) {
        [].forEach.call(chips.children, function (c) { c.classList.toggle('on', c.getAttribute('data-k') === k); });
        body.innerHTML = '';
        if (!cache[k]) { cache[k] = h('div'); TAB[k](cache[k]); }
        body.appendChild(cache[k]);
      }
      tabs.forEach(function (t) { chips.appendChild(h('button', { class: 'mxu-chip', 'data-k': t[0], onclick: function () { select(t[0]); } }, t[1])); });
      pg.body.appendChild(chips); pg.body.appendChild(body);
      select('info');
    }, function (e) { pg.body.innerHTML = ''; pg.body.appendChild(hero({ title: 'Профиль' })); pg.body.appendChild(errBox(e)); });
  };

  S.invite = function () {
    var pg = page({ title: 'Пригласить друзей' });
    var url = 'https://github.com/suscersal/maxclient', text = 'Неофициальный клиент MAX — maxclient: ' + url;
    pg.body.appendChild(h('div', { class: 'mxu-center' }, h('div', { class: 'mxu-logo' }, icon('gift', 40)), h('div', { class: 't mxu-t', style: 'font-size:21px;margin-top:8px' }, 'Расскажите друзьям'), h('div', { class: 'mxu-s' }, 'Ссылка на репозиторий maxclient на GitHub')));
    pg.body.appendChild(card(row({ icon: 'link', title: url, onclick: function () { copy(url, 'Ссылка'); } })));
    pg.body.appendChild(h('div', { class: 'mxu-btns', style: 'justify-content:center' },
      btn('Поделиться', '', function () {
        if (navigator.share) navigator.share({ text: text, url: url }).catch(function () { });
        else copy(text, 'Ссылка');
      }, 'share'),
      btn('Скопировать', 'ghost', function () { copy(text, 'Ссылка'); }, 'copy')));
  };

  S.notifications = function () {
    var pg = page({ title: 'Уведомления' });
    function render() {
      pg.body.innerHTML = '';
      var supported = 'Notification' in window, perm = supported ? Notification.permission : 'unsupported';
      var label = perm === 'granted' ? 'Включены' : perm === 'denied' ? 'Заблокированы в браузере' : perm === 'unsupported' ? 'Недоступны в этом окружении' : 'Выключены';
      pg.body.appendChild(sec('Push-уведомления'));
      pg.body.appendChild(card(row({ icon: 'bell', title: 'Уведомления о сообщениях', sub: label }),
        tog({ icon: 'bell', title: 'Текст в уведомлениях', sub: 'Показывать превью сообщения в push', on: function () { return lsGet('maxclient_notif_preview', '1') !== '0'; }, set: function (v) { lsSet('maxclient_notif_preview', v ? '1' : '0'); } })));
      var bs = h('div', { class: 'mxu-btns' });
      if (perm === 'default') bs.appendChild(btn('Включить push', '', enablePush, 'bell'));
      if (perm === 'granted') bs.appendChild(btn('Тестовое уведомление', 'ghost', function () { jpost('/api/push/test').then(function () { toast('Тестовое уведомление отправлено'); }, function (e) { toast('Ошибка: ' + e.message); }); }, 'bell'));
      pg.body.appendChild(bs);
      pg.body.appendChild(hint(perm === 'unsupported'
        ? 'В Android-приложении уведомления приходят через нативный push-канал — отдельно включать их здесь не нужно.'
        : perm === 'denied' ? 'Разрешите уведомления для этого сайта в настройках браузера и откройте экран снова.'
          : 'Работает без Firebase — стандартный Web Push через bridge.py. Нужен HTTPS и pip install pywebpush на сервере.'));
    }
    function enablePush() {
      Notification.requestPermission().then(function (perm) {
        if (perm !== 'granted') { render(); return toast('Разрешение не выдано'); }
        initWebPush().then(function () { toast('Push-уведомления включены'); render(); }, function (e) { toast('Push недоступен: ' + e.message); render(); });
      });
    }
    function initWebPush() {
      if (!('serviceWorker' in navigator) || !('PushManager' in window)) return Promise.reject(new Error('Web Push не поддерживается'));
      return navigator.serviceWorker.register('/sw.js').then(function (reg) {
        return reg.pushManager.getSubscription().then(function (ex) {
          if (ex) return ex;
          return jget('/api/push/vapid-public-key').then(function (k) { return reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: k.publicKey }); })
            .then(function (sub) { return jpost('/api/push/subscribe', sub.toJSON()).then(function () { return sub; }); });
        });
      });
    }
    render();
  };

  S.data = function () {
    var pg = page({ title: 'Данные и безопасность' });
    pg.body.appendChild(card(
      row({ icon: 'db', title: 'Использование памяти', sub: 'Кэш картинок и файлов', chev: 1, onclick: function () { open('storage'); } }),
      row({ icon: 'shield', title: 'Скам-проверка (ИИ)', sub: 'Проверка входящих сообщений', chev: 1, onclick: function () { open('scam'); } })
    ));
  };

  S.storage = function () {
    var pg = page({ title: 'Использование памяти' });
    function render() {
      pg.body.innerHTML = '';
      var estRow = row({ icon: 'db', title: 'Занято на устройстве', value: '…' });
      pg.body.appendChild(sec('Браузер'));
      pg.body.appendChild(card(estRow));
      if (navigator.storage && navigator.storage.estimate) navigator.storage.estimate().then(function (e) {
        estRow.querySelector('.mxu-v').textContent = fmtBytes(e.usage) + (e.quota ? ' из ' + fmtBytes(e.quota) : '');
      }).catch(function () { estRow.querySelector('.mxu-v').textContent = '—'; });
      var cc = card(); pg.body.appendChild(sec('Кэш файлов Web K')); pg.body.appendChild(cc);
      if (window.caches) caches.keys().then(function (names) {
        if (!names.length) cc.appendChild(row({ title: 'Кэш пуст' }));
        names.forEach(function (n) {
          var r = row({ icon: 'image', title: n, value: '…', onclick: function () { if (confirm('Очистить «' + n + '»? Файлы скачаются заново при необходимости.')) caches.delete(n).then(function () { toast('Очищено'); render(); }); } });
          cc.appendChild(r);
          caches.open(n).then(function (c) { return c.keys(); }).then(function (k) { r.querySelector('.mxu-v').textContent = k.length + ' шт.'; });
        });
      });
      pg.body.appendChild(hint('Нажмите на кэш, чтобы очистить его. Сами сообщения не удаляются — медиа скачается заново при открытии.'));
      pg.body.appendChild(sec('Кэш картинок bridge'));
      var br = row({ icon: 'db', title: 'Аватарки и стикеры на диске', value: '…' });
      pg.body.appendChild(card(br));
      jget('/api/img-cache').then(function (d) { br.querySelector('.mxu-v').textContent = fmtBytes(d.bytes) + ' · ' + d.files + ' шт.'; }, function () { br.querySelector('.mxu-v').textContent = 'недоступно'; });
      pg.body.appendChild(h('div', { class: 'mxu-btns' }, btn('Очистить кэш картинок', 'danger', function () {
        if (confirm('Очистить дисковый кэш картинок bridge?')) jpost('/api/img-cache/clear').then(function () { toast('Кэш картинок очищен'); render(); }, function (e) { toast('Ошибка: ' + e.message); });
      }, 'trash')));
      pg.body.appendChild(hint('Диск bridge хранит аватарки и превью, чтобы после перезапуска они не качались с серверов MAX заново (лимит 150 МБ).'));
    }
    render();
  };

  S.device = function () {
    var pg = page({ title: 'Устройство' });
    function render() {
      pg.spin();
      jget('/api/device-settings').then(function (d) {
        pg.body.innerHTML = '';
        pg.body.appendChild(hint('Эти данные передаются серверу MAX при подключении (какое устройство и версию системы «видит» сервер). Смена профиля или Device ID не требует новой авторизации; применится со следующего подключения.'));
        pg.body.appendChild(sec('Профиль устройства'));
        var c = card();
        Object.keys(d.profiles || {}).forEach(function (id) {
          var rw = row({ radio: 1, sel: d.profile === id, title: d.profiles[id], onclick: function () { jpost('/api/device-settings', { profile: id }).then(function () { toast('Профиль изменён'); render(); }, function (e) { toast('Ошибка: ' + e.message); }); } });
          c.appendChild(rw);
        });
        pg.body.appendChild(c);
        pg.body.appendChild(sec('Device ID'));
        pg.body.appendChild(card(infoRow('Идентификатор', d.deviceId || '—', { copy: !!d.deviceId })));
        pg.body.appendChild(h('div', { class: 'mxu-btns' }, btn('Пересоздать Device ID', 'danger', function () {
          jpost('/api/device-settings/regenerate').then(function () { toast('Device ID пересоздан'); render(); }, function (e) { toast('Ошибка: ' + e.message); });
        }, 'refresh')));
        pg.body.appendChild(sec('Каталог Google Play'));
        var inp = h('input', { type: 'text', placeholder: 'Модель: Redmi, Galaxy, Poco…' }), res = h('div');
        pg.body.appendChild(card(field(d.catalogCount > 0 ? 'В каталоге ' + d.catalogCount.toLocaleString('ru-RU') + ' устройств' : 'Каталог ещё скачивается — обновите через минуту', inp)));
        var rc = card(); rc.style.display = 'none'; pg.body.appendChild(rc);
        var tm = 0;
        inp.addEventListener('input', function () {
          clearTimeout(tm); tm = setTimeout(function () {
            var q = inp.value.trim(); rc.innerHTML = ''; if (q.length < 2) { rc.style.display = 'none'; return; }
            jget('/api/device-catalog?q=' + encodeURIComponent(q) + '&limit=30').then(function (r) {
              rc.style.display = ''; if (!r.matches.length) rc.appendChild(row({ title: 'Ничего не найдено' }));
              r.matches.forEach(function (name) { rc.appendChild(row({ title: name, onclick: function () { jpost('/api/device-settings', { customDeviceName: name }).then(function () { toast('Выбрано: ' + name); render(); }, function (e) { toast('Ошибка: ' + e.message); }); } })); });
            }, function () { });
          }, 250);
        });
        if (d.profile === 'custom' && d.customDeviceName) pg.body.appendChild(hint('Сейчас выбрано из каталога: ' + d.customDeviceName));
        pg.body.appendChild(h('div', { class: 'mxu-btns' }, btn('Обновить каталог', 'ghost', function () { jpost('/api/device-catalog/refresh').then(function () { toast('Обновление идёт в фоне, поиск заработает через 10–20 с'); }, function (e) { toast('Ошибка: ' + e.message); }); }, 'refresh')));
      }, function (e) { pg.body.innerHTML = ''; pg.body.appendChild(errBox(e)); });
    }
    render();
  };

  S.scam = function () {
    var pg = page({ title: 'Скам-проверка' });
    var timer = 0;
    function render() {
      clearTimeout(timer);
      Promise.all([jget('/api/scam-check/settings'), jget('/api/scam-check/models').catch(function () { return { models: [] }; }), jget('/api/scam-check/model-status').catch(function () { return {}; })]).then(function (r) {
        var cfg = r[0], models = r[1].models || [], ms = r[2];
        pg.body.innerHTML = '';
        pg.body.appendChild(hint('Проверка новых сообщений на скам и мошенничество ИИ-моделью. На Android модель работает прямо в приложении (скачивается один раз после включения) — текст сообщений никуда не отправляется.'));
        var enabled = !!cfg.enabled, model = cfg.onDeviceModelId, url = h('input', { type: 'text', value: cfg.url || '', placeholder: 'http://localhost:11434/v1/chat/completions' }), mdl = h('input', { type: 'text', value: cfg.model || '', placeholder: 'llama3.1' });
        pg.body.appendChild(card(row({ icon: 'shield', title: 'Включить проверку', toggle: { on: enabled, onchange: function (v) { enabled = v; save(); } } })));
        if (models.length) {
          pg.body.appendChild(sec('Модель на устройстве'));
          var mc = card();
          models.forEach(function (m) { mc.appendChild(row({ radio: 1, sel: m.id === (model || r[1].current), title: m.label, sub: m.downloaded ? 'скачана' : 'не скачана', onclick: function () { model = m.id; save(); } })); });
          pg.body.appendChild(mc);
        }
        var status = !ms.onDeviceSupported ? 'On-device модель недоступна (не Android-сборка) — используется внешний сервер ниже.'
          : ms.modelReady ? '✅ Модель на устройстве готова, проверка работает автоматически.'
            : ms.downloading ? ('⏳ Скачивание модели' + (ms.totalBytes ? ': ' + Math.round(ms.downloadedBytes / ms.totalBytes * 100) + '%' : '…'))
              : ms.error ? '❌ Ошибка загрузки: ' + ms.error : ms.llmInitError ? '❌ Не удалось запустить модель: ' + ms.llmInitError : 'Модель ещё не скачана.';
        pg.body.appendChild(hint(status));
        if (ms.downloading && ms.totalBytes) pg.body.appendChild(h('div', { class: 'mxu-bar-prog' }, h('i', { style: 'width:' + Math.round(ms.downloadedBytes / ms.totalBytes * 100) + '%' })));
        if (ms.onDeviceSupported) {
          var bs = h('div', { class: 'mxu-btns' });
          if (ms.modelReady) bs.appendChild(btn('Удалить модель', 'danger', function () { jget('/api/scam-check/model', { method: 'DELETE' }).then(function () { toast('Модель удалена'); render(); }); }, 'trash'));
          else if (!ms.downloading) bs.appendChild(btn('Скачать заново', 'ghost', function () { jpost('/api/scam-check/model/redownload').then(function () { toast('Загрузка запущена'); render(); }); }, 'refresh'));
          pg.body.appendChild(bs);
        }
        pg.body.appendChild(sec('Внешний сервер (для десктопа)'));
        pg.body.appendChild(card(field('Адрес API', url), field('Имя модели', mdl)));
        pg.body.appendChild(h('div', { class: 'mxu-btns' }, btn('Сохранить', '', function () { save(); }, 'check')));
        pg.body.appendChild(hint('Чтобы проверить конкретный чат — используйте классический интерфейс: профиль собеседника → «Проверить чат на скам».'));
        function save() {
          jpost('/api/scam-check/settings', { enabled: enabled, url: url.value.trim(), model: mdl.value.trim(), onDeviceModelId: model || undefined }).then(function () { toast('Сохранено'); render(); }, function (e) { toast('Ошибка: ' + e.message); });
        }
        if (ms.downloading) timer = setTimeout(render, 2000);
      }, function (e) { pg.body.innerHTML = ''; pg.body.appendChild(errBox(e)); });
    }
    pg.spin(); render();
    pg.el.addEventListener('mxu-gone', function () { clearTimeout(timer); });
  };

  S.about = function () {
    var pg = page({ title: 'О приложении' });
    var v = h('div', { class: 'mxu-s' }, 'Версия: загрузка…'), hf = h('div', { class: 'mxu-s' }, 'Hotfix: загрузка…');
    pg.body.appendChild(h('div', { class: 'mxu-center' }, h('div', { class: 'mxu-logo' }, 'M'), h('div', { class: 'mxu-t', style: 'font-size:22px;margin-top:8px' }, 'MAX Client'), v, hf));
    jget('/api/app-version').then(function (d) { v.textContent = d.versionCode != null ? 'Версия ' + d.versionName + ' (build ' + d.versionCode + ') — ' + (d.platform === 'android' ? 'Android' : 'десктоп') : 'Версия ' + d.versionName + ' — ' + (d.platform === 'android' ? 'Android' : 'десктоп'); }, function () { v.textContent = 'Версия: не удалось определить'; });
    jget('/api/hotfix-version').then(function (d) {
      var cur = d.current || 'не установлен';
      hf.textContent = !d.latest ? 'Hotfix: ' + cur + ' (последнюю версию проверить не удалось)' : d.upToDate ? 'Hotfix: ' + cur + ' ✅ актуальный' : 'Hotfix: ' + cur + ' → доступен ' + d.latest + ' ⚠️';
    }, function () { hf.textContent = 'Hotfix: не удалось определить'; });
    function ext(u) { return function () { window.open(u, '_blank', 'noopener'); }; }
    pg.body.appendChild(card(
      row({ icon: 'link', title: 'Репозиторий на GitHub', chev: 1, onclick: ext('https://github.com/suscersal/maxclient') }),
      row({ icon: 'refresh', title: 'Проверить обновления', sub: 'Releases на GitHub', chev: 1, onclick: ext('https://github.com/suscersal/maxclient/releases/latest') })
    ));
    var dbg = false; try { dbg = localStorage.getItem('maxclient_tg_debug') === '1'; } catch (e) { }
    pg.body.appendChild(card(row({ icon: 'gear', title: 'Debug-консоль', sub: 'Кнопка 🐞 поверх интерфейса', toggle: { on: dbg, onchange: function (v) {
      try { localStorage.setItem('maxclient_tg_debug', v ? '1' : '0'); } catch (e) { toast('Не удалось сохранить'); return; }
      location.reload();
    } } })));
    var b = ''; try { b = localStorage.getItem('mx_tg_build') || ''; } catch (e) { }
    if (b) pg.body.appendChild(hint('Сборка интерфейса /tg/: ' + b));
  };

  /* ------------------------------------------------------------ управление каналом / группой
     По Komet 0.5.22 (lib/frontend/screens/chats/chat_admin/*, lib/backend/modules/chat_admin.dart):
     права — битовая маска (admin_rights.dart), запросы: 48 (карточка), 55 (настройки), 59 (участники), 77 (админы/заявки/удаление), 257/258 (реакции). */
  var ADM_R = {
    editInfo: [8, 'Изменение информации'], createPosts: [32 | 256, 'Публикация записей'], editPosts: [512, 'Редактирование записей'],
    deletePosts: [1024, 'Удаление записей'], deleteMessages: [1, 'Удаление сообщений'], pinMessages: [16, 'Закрепление сообщений'],
    manageFollowers: [2 | 128, 'Управление подписчиками'], manageMembers: [2, 'Управление участниками'], editLink: [128, 'Ссылка-приглашение'],
    viewStats: [2048, 'Статистика'], manageAdmins: [4, 'Назначение администраторов']
  };
  var ADM_LAYOUT = {
    CHANNEL: [['editInfo'], ['createPosts', 'editPosts', 'deletePosts', 'pinMessages'], ['manageFollowers'], ['viewStats'], ['manageAdmins']],
    CHAT: [['editInfo'], ['deleteMessages', 'pinMessages'], ['manageMembers', 'editLink'], ['manageAdmins']]
  };
  function admHas(bits, k) { var m = ADM_R[k][0]; return (bits & m) === m; }
  function admKind(i) { return i.type === 'CHANNEL' ? 'CHANNEL' : 'CHAT'; }
  function admManage(i) { return !!i && (i.isOwner || (i.isAdmin && i.rights > 0)); }
  function admCan(i, k) { return !!i && (i.isOwner || (i.isAdmin && admHas(i.rights, k))); }
  function admDefaultBits(i) {
    var keys = i.type === 'CHANNEL' ? [].concat.apply([], ADM_LAYOUT.CHANNEL) : ['editInfo', 'deleteMessages', 'pinMessages', 'manageMembers'];
    return keys.reduce(function (b, k) { return b | ADM_R[k][0]; }, i.type === 'CHANNEL' ? 0 : (32 | 64));
  }
  function admErr(e) { toast('Ошибка: ' + (e && e.message || e)); }
  function admName(i, id) { var n = i.names && i.names[id]; return n ? n.name : 'ID ' + id; }

  S.chatAdmin = function (a) {
    a = a || {};
    var pg = page({ title: 'Управление' }), info = null;
    function load() { pg.spin(); rpc('admInfo', { id: a.id }).then(function (i) { info = i; render(); }, function (e) { pg.body.innerHTML = ''; pg.body.appendChild(errBox(e)); }); }
    function refresh() { return rpc('admInfo', { id: a.id }).then(function (i) { info = i; render(); }, admErr); }
    function setOpt(name, v) {
      var o = {}; o[name] = v;
      rpc('admEdit', { id: a.id, options: o }).then(function (i) { info = i; toast('Сохранено'); }, function (e) { admErr(e); render(); });
    }
    function render() {
      var i = info, ch = i.type === 'CHANNEL';
      pg.body.innerHTML = ''; pg.setTitle(i.title || (ch ? 'Канал' : 'Группа'));
      pg.body.appendChild(card(infoRow(ch ? 'Канал' : 'Группа', i.title || '—'), infoRow('Ваша роль', i.isOwner ? 'Владелец' : 'Администратор'),
        infoRow(ch ? 'Подписчиков' : 'Участников', String(i.count))));
      var main = [];
      if (admCan(i, 'editInfo')) {
        main.push(row({ icon: 'edit', title: 'Название и описание', sub: i.desc || 'Описание не задано', chev: 1, onclick: function () { admEditInfo(a, i, refresh); } }));
        if (ch) main.push(row({ icon: 'globe', title: 'Тип канала', sub: i.access === 'PUBLIC' ? 'Публичный' : 'Приватный', chev: 1, onclick: function () { admType(a, i); } }));
        main.push(row({ icon: 'bell', title: 'Реакции', sub: 'Какие реакции можно ставить на сообщения', chev: 1, onclick: function () { admReactions(a, i); } }));
        if (ch) main.push(row({ icon: 'chat', title: 'Комментарии', sub: 'Подписчики могут комментировать записи', toggle: { on: !!i.options.COMMENTS, onchange: function (v) { setOpt('COMMENTS', v); } } }));
        main.push(row({ icon: 'userplus', title: 'Заявки на вступление', sub: 'Вступать только после одобрения', toggle: { on: !!i.options.JOIN_REQUEST, onchange: function (v) { setOpt('JOIN_REQUEST', v); } } }));
        if (!ch && i.access !== 'PUBLIC') main.push(row({ icon: 'link', title: 'Участники видят ссылку', sub: 'Ссылка-приглашение видна всем участникам', toggle: { on: !!i.options.MEMBERS_CAN_SEE_PRIVATE_LINK, onchange: function (v) { setOpt('MEMBERS_CAN_SEE_PRIVATE_LINK', v); } } }));
      }
      if (main.length) { pg.body.appendChild(sec('Основное')); pg.body.appendChild(card.apply(null, main)); }
      if (i.link) {
        var lk = [infoRow('Ссылка', String(i.link).replace(/^https?:\/\//, ''), { copy: true })];
        pg.body.appendChild(sec('Ссылка'));
        pg.body.appendChild(card.apply(null, lk));
        if (i.access !== 'PUBLIC' && (i.isOwner || admCan(i, 'editLink'))) {
          pg.body.appendChild(h('div', { class: 'mxu-btns' }, btn('Сбросить ссылку', 'danger', function () {
            if (!confirm('Старая ссылка перестанет работать. Создать новую?')) return;
            rpc('admEdit', { id: a.id, revokePrivateLink: true }).then(function (n) { info = n; toast('Ссылка обновлена'); render(); }, admErr);
          }, 'refresh')));
        }
      }
      var ppl = [];
      ppl.push(row({ icon: 'shield', title: 'Администраторы', value: String(Object.keys(i.admins || {}).length), chev: 1, onclick: function () { admPeople(a, i, 'admins', refresh); } }));
      if (admCan(i, ch ? 'manageFollowers' : 'manageMembers')) ppl.push(row({ icon: 'user', title: ch ? 'Подписчики' : 'Участники', value: String(i.count), chev: 1, onclick: function () { admPeople(a, i, 'members', refresh); } }));
      if (admCan(i, ch ? 'manageFollowers' : 'manageMembers') && (i.options.JOIN_REQUEST || i.pending)) ppl.push(row({ icon: 'userplus', title: 'Заявки на вступление', value: i.pending ? String(i.pending) : '', chev: 1, onclick: function () { admPeople(a, i, 'requests', refresh); } }));
      pg.body.appendChild(sec('Люди')); pg.body.appendChild(card.apply(null, ppl));
      if (i.isOwner) {
        pg.body.appendChild(sec('Владение'));
        pg.body.appendChild(card(row({ icon: 'idcard', title: 'Передать владение', sub: 'Вы станете обычным администратором', chev: 1, danger: true, onclick: function () { admPeople(a, i, 'owner', refresh); } })));
      }
    }
    load();
  };

  function admEditInfo(a, i, done) {
    var pg = page({ title: 'Название и описание' });
    var t = h('input', { type: 'text', maxlength: '200' }), d = h('textarea', { rows: '4', maxlength: '2000' });
    t.value = i.title || ''; d.value = i.desc || '';
    pg.body.appendChild(card(field('Название', t), field('Описание', d)));
    pg.body.appendChild(h('div', { class: 'mxu-btns' }, btn('Сохранить', '', function (e) {
      var title = t.value.trim();
      if (!title) return toast('Название не может быть пустым');
      var b = e.currentTarget; b.setAttribute('disabled', '');
      rpc('admEdit', { id: a.id, theme: title, description: d.value.trim() }).then(function () { toast('Сохранено'); done(); back(); }, function (er) { b.removeAttribute('disabled'); admErr(er); });
    }, 'check')));
    var pf = h('input', { type: 'file', accept: 'image/*', style: 'display:none', onchange: function () {
      var f = pf.files[0]; pf.value = ''; if (!f) return;
      toast('Загрузка фото…');
      var fd = new FormData(); fd.append('file', f, f.name || 'avatar.jpg');
      fetch('/api/upload-photo', { method: 'POST', body: fd }).then(function (r) { return r.json().then(function (j) { if (!r.ok || j.error) throw new Error(j.error || ('HTTP ' + r.status)); return j; }); })
        .then(function (j) { return rpc('admEdit', { id: a.id, photoToken: j.photoToken }, 30000); })
        .then(function () { toast('Фото обновлено'); done(); }, admErr);
    } });
    pg.body.appendChild(pf);
    pg.body.appendChild(card(row({ icon: 'image', title: 'Сменить фото', chev: 1, onclick: function () { pf.click(); } })));
  }

  function admRights(a, i, uid, done) {
    var cur = i.admins && i.admins[uid], bits = cur ? cur.permissions : admDefaultBits(i), pg = page({ title: 'Права: ' + admName(i, uid) });
    var groups = ADM_LAYOUT[admKind(i)];
    groups.forEach(function (g) {
      pg.body.appendChild(card.apply(null, g.map(function (k) {
        return row({ title: ADM_R[k][1], toggle: { on: admHas(bits, k), onchange: function (v) { bits = v ? (bits | ADM_R[k][0]) : (bits & ~ADM_R[k][0]); } } });
      })));
    });
    pg.body.appendChild(h('div', { class: 'mxu-btns' }, btn(cur ? 'Сохранить права' : 'Назначить администратором', '', function (e) {
      var any = groups.some(function (g) { return g.some(function (k) { return (bits & ADM_R[k][0]) !== 0; }); });
      if (!any) return toast('Включите хотя бы одно право');
      var b = e.currentTarget; b.setAttribute('disabled', '');
      rpc('admMember', { id: a.id, userId: uid, act: 'setAdmin', permissions: bits }).then(function () { toast('Готово'); done(); back(); }, function (er) { b.removeAttribute('disabled'); admErr(er); });
    }, 'check')));
  }

  function admPeople(a, i, kind, done) {
    var ch = i.type === 'CHANNEL', titles = { admins: 'Администраторы', members: ch ? 'Подписчики' : 'Участники', requests: 'Заявки на вступление', owner: 'Новый владелец' };
    var pg = page({ title: titles[kind] }), list = h('div'), marker = 0, end = false, busy = false, seen = {}, moreBtn = null;
    pg.body.appendChild(list);
    function act(uid, what, ok, ask) {
      if (ask && !confirm(ask)) return;
      rpc('admMember', { id: a.id, userId: uid, act: what }).then(function () { toast(ok); reload(); done(); }, admErr);
    }
    function prow(m, sub, onclick) {
      return h('div', { class: 'mxu-row' + (onclick ? ' click' : ''), onclick: onclick || null }, avatar(m.photo, m.name, 42),
        h('div', { class: 'mxu-grow', style: 'margin-left:12px' }, h('div', { class: 't mxu-t' }, m.name), sub ? h('div', { class: 'mxu-s' }, sub) : null));
    }
    function menuFor(m) {
      if (m.id === i.owner || m.id === i.self) return null;
      var isAdm = !!(i.admins && i.admins[m.id]), items = [];
      if (kind === 'requests') {
        return function () { showMenu([{ icon: 'check', text: 'Принять', run: function () { act(m.id, 'approve', 'Заявка принята'); } }, { icon: 'minus', text: 'Отклонить', run: function () { act(m.id, 'decline', 'Заявка отклонена'); } }]); };
      }
      if (kind === 'owner') {
        return function () {
          if (!confirm('Передать владение пользователю «' + m.name + '»? Вы потеряете права владельца.')) return;
          rpc('admEdit', { id: a.id, changeOwnerId: m.id }).then(function () { toast('Владение передано'); done(); back(); }, admErr);
        };
      }
      if (admCan(i, 'manageAdmins')) {
        items.push({ icon: 'shield', text: isAdm ? 'Изменить права' : 'Назначить администратором', run: function () { admRights(a, i, m.id, function () { done(); reload(); }); } });
        if (isAdm) items.push({ icon: 'minus', text: 'Снять с администраторов', run: function () { act(m.id, 'removeAdmin', 'Права сняты', 'Снять «' + m.name + '» с администраторов?'); } });
      }
      if (kind === 'members' && admCan(i, ch ? 'manageFollowers' : 'manageMembers')) items.push({ icon: 'trash', text: ch ? 'Удалить из канала' : 'Удалить из группы', run: function () { act(m.id, 'kick', 'Удалён', 'Удалить «' + m.name + '»?'); } });
      return items.length ? function () { showMenu(items); } : null;
    }
    function draw(ms) {
      ms.forEach(function (m) {
        if (seen[m.id]) return; seen[m.id] = 1;
        var sub = m.id === i.owner ? 'Владелец' : (i.admins && i.admins[m.id] ? 'Администратор' + (i.admins[m.id].alias ? ' · ' + i.admins[m.id].alias : '') : '');
        list.appendChild(prow(m, sub, menuFor(m)));
      });
    }
    function reload() {
      list.innerHTML = ''; seen = {}; marker = 0; end = false;
      if (moreBtn) { moreBtn.remove(); moreBtn = null; }
      if (kind === 'admins') {
        var ids = Object.keys(i.admins || {}).map(Number);
        if (i.owner != null && ids.indexOf(i.owner) < 0) ids.unshift(i.owner);
        draw(ids.map(function (id) { var n = (i.names && i.names[id]) || {}; return { id: id, name: n.name || ('ID ' + id), photo: n.photo || '' }; }));
        if (admCan(i, 'manageAdmins')) {
          list.appendChild(h('div', { class: 'mxu-btns', style: 'margin-top:14px' }, btn('Назначить администратора', '', function () { admPeople(a, i, 'members', function () { done(); }); }, 'userplus')));
        }
        return;
      }
      more();
    }
    function more() {
      if (busy || end) return; busy = true;
      if (!list.firstChild) list.appendChild(h('div', { class: 'mxu-spin' }));
      rpc('admMembers', { id: a.id, kind: kind === 'requests' ? 'requests' : 'members', marker: marker }, 20000).then(function (r) {
        busy = false; var sp = list.querySelector('.mxu-spin'); if (sp) sp.remove();
        var before = Object.keys(seen).length; draw(r.members || []);
        if (kind === 'requests' || !r.members.length || r.marker === marker || Object.keys(seen).length === before) end = true;
        marker = r.marker;
        if (!Object.keys(seen).length) list.appendChild(hint(kind === 'requests' ? 'Заявок нет.' : 'Список пуст.'));
        if (moreBtn) { moreBtn.remove(); moreBtn = null; }
        if (!end) { moreBtn = h('div', { class: 'mxu-btns', style: 'margin-top:14px' }, btn('Показать ещё', 'ghost', more)); pg.body.appendChild(moreBtn); }
      }, function (e) { busy = false; var sp = list.querySelector('.mxu-spin'); if (sp) sp.remove(); list.appendChild(errBox(e)); });
    }
    reload();
  }

  /* Тип канала (Komet: channel_type_link_screen.dart). В Komet смена на публичный через API недоступна:
     там показывают «Публичные каналы пока недоступны» и ссылку на бота для бизнес-каналов. Здесь так же. */
  var ADM_BIZ_BOT = 'https://max.ru/business_channel_bot';
  function admType(a, i) {
    var pg = page({ title: 'Тип канала' }), pub = i.access === 'PUBLIC';
    pg.body.appendChild(card(
      row({ icon: 'lock', title: 'Приватный', sub: 'Канал доступен только по ссылке', radio: 1, sel: !pub }),
      row({ icon: 'globe', title: 'Публичный', sub: 'Канал можно найти в поиске', radio: 1, sel: pub, onclick: pub ? null : function () { toast('Публичные каналы пока недоступны'); } }),
      row({ icon: 'bot', title: 'Публичный для бизнеса', sub: 'Для юрлиц, ИП, самозанятых и госорганизаций', chev: 1, onclick: function () { window.open(ADM_BIZ_BOT, '_blank', 'noopener'); } })));
    if (i.link) pg.body.appendChild(card(infoRow('Ссылка', String(i.link).replace(/^https?:\/\//, ''), { copy: true })));
    pg.body.appendChild(hint('Сделать канал публичным через API MAX сейчас нельзя — это делается через бота для бизнес-каналов.'));
  }

  function admReactions(a, i) {
    var pg = page({ title: 'Реакции' }), st = { on: true, count: 8, included: false, ids: [] };
    function save() { rpc('admReactSet', { id: a.id, on: st.on, count: st.count, included: st.included, ids: st.ids }).then(function () { toast('Сохранено'); }, function (e) { admErr(e); }); }
    function render() {
      pg.body.innerHTML = '';
      pg.body.appendChild(card(row({ icon: 'bell', title: 'Реакции в ' + (i.type === 'CHANNEL' ? 'канале' : 'группе'), sub: st.on ? 'Включены' : 'Выключены', toggle: { on: st.on, onchange: function (v) { st.on = v; save(); render(); } } })));
      if (st.on) {
        pg.body.appendChild(sec('Максимум разных реакций на сообщении'));
        var bs = h('div', { class: 'mxu-btns' });
        for (var n = 1; n <= 8; n++) (function (n) { bs.appendChild(btn(String(n), n === st.count ? '' : 'ghost', function () { st.count = n; save(); render(); })); })(n);
        pg.body.appendChild(bs);
        if (st.ids.length) pg.body.appendChild(hint((st.included ? 'Разрешены только: ' : 'Запрещены: ') + st.ids.join(' ') + '. Список можно менять в приложении Komet/MAX — здесь он сохраняется как есть.'));
      }
    }
    pg.spin();
    rpc('admReactGet', { id: a.id }).then(function (r) { if (r) { st.on = r.active; st.count = r.count; st.included = r.included; st.ids = r.ids; } render(); }, function (e) { pg.body.innerHTML = ''; pg.body.appendChild(errBox(e)); });
  }

  /* ------------------------------------------------------------ код-пароль (по Komet 0.5.22: lock/*)
     Экран блокировки на 4 цифры: при запуске и при возврате во вкладку/приложение (с задержкой). Хэш SHA-256 + соль в localStorage. */
  var PC_KEY = 'maxclient_passcode', pcEl = null, hiddenAt = 0;
  function pcGet() { try { return JSON.parse(localStorage.getItem(PC_KEY) || 'null'); } catch (e) { return null; } }
  function pcSave(c) { try { localStorage.setItem(PC_KEY, JSON.stringify(c)); } catch (e) { } }
  function pcHash(code, salt) {
    var data = new TextEncoder().encode(salt + ':' + code);
    if (window.crypto && crypto.subtle) return crypto.subtle.digest('SHA-256', data).then(function (b) { return [].map.call(new Uint8Array(b), function (x) { return ('0' + x.toString(16)).slice(-2); }).join(''); });
    var hs = 5381, i; for (i = 0; i < data.length; i++) hs = ((hs * 33) ^ data[i]) >>> 0;
    return Promise.resolve('f' + hs);
  }
  function pcAsk(o) {
    var code = '', el = h('div', { class: 'mxu-pc' }), dots = h('div', { class: 'mxu-pc-dots' }), sub = h('div', { class: 'mxu-pc-sub' }, o.sub || ''), keys = h('div', { class: 'mxu-pc-keys' });
    function paint() { dots.innerHTML = ''; for (var i = 0; i < 4; i++) dots.appendChild(h('span', { class: i < code.length ? 'on' : '' })); }
    var api = {
      close: function () { el.remove(); }, sub: function (t) { sub.textContent = t; }, reset: function () { code = ''; paint(); },
      shake: function () { el.classList.add('shake'); setTimeout(function () { el.classList.remove('shake'); api.reset(); }, 350); }
    };
    function press(d) { if (code.length >= 4) return; code += d; paint(); if (code.length === 4) { var c = code; setTimeout(function () { o.onCode(c, api); }, 80); } }
    ['1', '2', '3', '4', '5', '6', '7', '8', '9', '', '0', '⌫'].forEach(function (k) {
      keys.appendChild(k === '' ? h('span') : h('button', { onclick: function () { if (k === '⌫') { code = code.slice(0, -1); paint(); } else press(k); } }, k));
    });
    add(el, [icon('lock', 40), h('div', { class: 'mxu-pc-t' }, o.title), sub, dots, keys]);
    if (o.cancel) el.appendChild(h('button', { class: 'mxu-pc-x', onclick: function () { api.close(); o.cancel(); } }, 'Отмена'));
    paint(); document.body.appendChild(el);
    return api;
  }
  function pcLock() {
    var cfg = pcGet(); if (!cfg || pcEl) return;
    pcEl = pcAsk({ title: 'Введите код-пароль', onCode: function (c, api) {
      pcHash(c, cfg.salt).then(function (hh) { if (hh === cfg.hash) { api.close(); pcEl = null; } else { api.sub('Неверный код'); api.shake(); } });
    } });
  }
  function pcVerify(then) {
    var cfg = pcGet(); if (!cfg) return then();
    pcAsk({ title: 'Введите текущий код', cancel: function () { }, onCode: function (c, api) {
      pcHash(c, cfg.salt).then(function (hh) { if (hh === cfg.hash) { api.close(); then(); } else { api.sub('Неверный код'); api.shake(); } });
    } });
  }
  function pcSet(done) {
    var first = null;
    pcAsk({ title: 'Новый код-пароль', sub: 'Введите 4 цифры', cancel: function () { }, onCode: function (c, api) {
      if (first == null) { first = c; api.reset(); api.sub('Повторите код'); return; }
      if (c !== first) { first = null; api.sub('Коды не совпали, начните заново'); api.shake(); return; }
      var salt = Math.random().toString(36).slice(2), old = pcGet() || {};
      pcHash(c, salt).then(function (hh) { pcSave({ salt: salt, hash: hh, delay: old.delay || 0 }); api.close(); done(); });
    } });
  }
  S.passcode = function () {
    var pg = page({ title: 'Код-пароль' });
    function render() {
      pg.body.innerHTML = ''; var cfg = pcGet();
      if (!cfg) {
        pg.body.appendChild(card(row({ icon: 'lock', title: 'Включить код-пароль', sub: '4 цифры при запуске и при возврате в приложение', chev: 1, onclick: function () { pcSet(function () { toast('Код-пароль включён'); render(); }); } })));
      } else {
        pg.body.appendChild(card(
          row({ icon: 'lock', title: 'Изменить код', chev: 1, onclick: function () { pcVerify(function () { pcSet(function () { toast('Код изменён'); render(); }); }); } }),
          row({ icon: 'trash', title: 'Отключить код-пароль', danger: true, chev: 1, onclick: function () { pcVerify(function () { try { localStorage.removeItem(PC_KEY); } catch (e) { } toast('Код-пароль отключён'); render(); }); } })));
        pg.body.appendChild(sec('Блокировать'));
        pg.body.appendChild(card.apply(null, [[0, 'Сразу при возврате'], [60, 'Через 1 минуту'], [300, 'Через 5 минут'], [3600, 'Через 1 час']].map(function (d) {
          return row({ title: d[1], radio: 1, sel: (cfg.delay || 0) === d[0], onclick: function () { cfg.delay = d[0]; pcSave(cfg); render(); } });
        })));
      }
      pg.body.appendChild(hint('Это защита экрана на этом устройстве: интерфейс закрывается, но данные браузера не шифруются.'));
    }
    render();
  };
  function pcInit() {
    pcLock();
    document.addEventListener('visibilitychange', function () {
      var cfg = pcGet(); if (!cfg) return;
      if (document.hidden) hiddenAt = Date.now();
      else if (hiddenAt && Date.now() - hiddenAt >= (cfg.delay || 0) * 1000) pcLock();
    });
  }
  function uiInit() { pcInit(); snowInit(); }
  if (document.body) uiInit(); else document.addEventListener('DOMContentLoaded', uiInit);

  /* ------------------------------------------------------------ облако (по Komet 0.5.22–0.5.24: cloud_storage_screen.dart) */
  function fmtSize(n) { n = Number(n) || 0; if (n < 1024) return n + ' Б'; if (n < 1048576) return (n / 1024).toFixed(1) + ' КБ'; if (n < 1073741824) return (n / 1048576).toFixed(1) + ' МБ'; return (n / 1073741824).toFixed(2) + ' ГБ'; }
  function fmtDate(ms) { try { return new Date(ms).toLocaleString('ru-RU', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }); } catch (e) { return ''; } }
  S.cloud = function () {
    var pg = page({ title: 'Облачное хранилище' }), list = h('div'), oldest = 0, end = false, busy = false, moreBtn = null, seen = {};
    function fail(e) { toast('Ошибка: ' + (e && e.message || e)); }
    function setup() {
      pg.body.innerHTML = '';
      pg.body.appendChild(card(row({ icon: 'db', title: 'Облако ещё не создано', sub: 'Скрытая группа, куда вы отправляете файлы сами себе. Название CLST и число из id группы — по ним клиент находит хранилище.' })));
      pg.body.appendChild(h('div', { class: 'mxu-btns' }, btn('Создать хранилище', '', function (e) {
        var b = e.currentTarget; b.setAttribute('disabled', '');
        rpc('cloudSetup', {}, 30000).then(function () { toast('Хранилище создано'); start(); }, function (er) { b.removeAttribute('disabled'); fail(er); });
      }, 'plus')));
    }
    function upload(f) {
      if (!f) return;
      toast('Загрузка «' + f.name + '»…');
      var fd = new FormData(); fd.append('file', f, f.name);
      fetch('/api/upload-file', { method: 'POST', body: fd }).then(function (r) { return r.json().then(function (j) { if (!r.ok || j.error) throw new Error(j.error || ('HTTP ' + r.status)); return j; }); })
        .then(function (j) { return rpc('cloudSend', { token: j.token }, 30000); })
        .then(function () { toast('Файл загружен'); setTimeout(reload, 700); }, fail);
    }
    function frow(f) {
      return row({ icon: 'idcard', title: f.name, sub: fmtSize(f.size) + ' · ' + fmtDate(f.time), chev: 1, onclick: function () {
        showMenu([
          { icon: 'share', text: 'Скачать', run: function () { rpc('cloudUrl', { fileId: f.fileId, messageId: f.messageId }, 20000).then(function (r) { var a = h('a', { href: r.url, target: '_blank', rel: 'noopener', download: f.name }); document.body.appendChild(a); a.click(); a.remove(); }, fail); } },
          { icon: 'trash', text: 'Удалить', run: function () { if (!confirm('Удалить «' + f.name + '» из облака?')) return; rpc('cloudDelete', { messageId: f.messageId }).then(function () { toast('Удалено'); reload(); }, fail); } }
        ]);
      } });
    }
    function more() {
      if (busy || end) return; busy = true;
      rpc('cloudList', { before: oldest }, 20000).then(function (r) {
        busy = false; var sp = list.querySelector('.mxu-spin'); if (sp) sp.remove();
        var add0 = 0;
        r.files.forEach(function (f) { var k = f.messageId + ':' + f.fileId; if (seen[k]) return; seen[k] = 1; add0++; list.appendChild(card(frow(f))); });
        if (!r.count || (oldest && r.oldest >= oldest) || !r.oldest) end = true;
        oldest = r.oldest || oldest;
        if (!Object.keys(seen).length && end) list.appendChild(hint('Файлов пока нет. Нажмите «Загрузить файл».'));
        if (moreBtn) { moreBtn.remove(); moreBtn = null; }
        if (!end) { moreBtn = h('div', { class: 'mxu-btns', style: 'margin-top:14px' }, btn('Показать ещё', 'ghost', more)); pg.body.appendChild(moreBtn); }
      }, function (e) { busy = false; var sp = list.querySelector('.mxu-spin'); if (sp) sp.remove(); list.appendChild(errBox(e)); });
    }
    function reload() { list.innerHTML = ''; list.appendChild(h('div', { class: 'mxu-spin' })); oldest = 0; end = false; seen = {}; if (moreBtn) { moreBtn.remove(); moreBtn = null; } more(); }
    function start() {
      pg.body.innerHTML = '';
      var inp = h('input', { type: 'file', style: 'display:none', onchange: function () { upload(inp.files[0]); inp.value = ''; } });
      pg.body.appendChild(inp);
      pg.body.appendChild(h('div', { class: 'mxu-btns' }, btn('Загрузить файл', '', function () { inp.click(); }, 'plus')));
      pg.body.appendChild(list); reload();
    }
    pg.spin();
    rpc('cloudInfo', {}).then(function (r) { if (r.chatId == null) setup(); else start(); }, function (e) { pg.body.innerHTML = ''; pg.body.appendChild(errBox(e)); });
  };

  /* ------------------------------------------------------------ папки чата (по Komet 0.5.24: chat_folders_sheet.dart) */
  S.chatFolders = function (a) {
    a = a || {};
    var pg = page({ title: 'Папки' }), busy = {};
    function render(fs) {
      pg.body.innerHTML = '';
      if (!fs.length) { pg.body.appendChild(hint('У вас пока нет папок. Создайте их в приложении MAX или Komet — они появятся здесь.')); return; }
      pg.body.appendChild(sec('Добавить в папку'));
      pg.body.appendChild(card.apply(null, fs.map(function (f) {
        return row({ icon: 'db', title: (f.emoji ? f.emoji + ' ' : '') + f.title, sub: f.edit ? (f.count + ' чат.') : 'Состав менять нельзя', toggle: f.edit ? { on: f.has, onchange: function (v) {
          if (busy[f.id]) return; busy[f.id] = 1;
          rpc('foldToggle', { id: a.id, group: !!a.group, folderId: f.id, add: v }).then(function () { f.has = v; f.count += v ? 1 : -1; toast(v ? 'Добавлено в «' + f.title + '»' : 'Убрано из «' + f.title + '»'); }, function (e) { toast('Ошибка: ' + (e && e.message || e)); render(fs); }).then(function () { delete busy[f.id]; });
        } } : null });
      })));
    }
    pg.spin();
    rpc('foldGet', { id: a.id, group: !!a.group }, 20000).then(function (r) { render(r.folders); }, function (e) { pg.body.innerHTML = ''; pg.body.appendChild(errBox(e)); });
  };

  /* ------------------------------------------------------------ сезонный снег (по Komet 0.5.24: seasonal_snow.dart)
     Лёгкий снег с 1 декабря по 3 января; можно включить/выключить в «Ещё». */
  function snowSeason() { var d = new Date(); return d.getMonth() === 11 || (d.getMonth() === 0 && d.getDate() <= 3); }
  function snowWanted() { var v = lsGet('maxclient_snow', ''); return v === '1' || (v !== '0' && snowSeason()); }
  function snowStop() {
    cancelAnimationFrame(snow.raf); snow.raf = 0;
    if (snow.onresize) { removeEventListener('resize', snow.onresize); snow.onresize = null; }
    if (snow.cv) { snow.cv.remove(); snow.cv = null; }
  }
  function snowStart() {
    if (snow.cv || !document.body) return;
    if (window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches && lsGet('maxclient_snow', '') !== '1') return;
    var cv = h('canvas', { class: 'mxu-snow' }), cx = cv.getContext('2d'), W = 0, H = 0, fl = [], n, i;
    function size() { W = cv.width = innerWidth; H = cv.height = innerHeight; }
    size(); snow.onresize = size; addEventListener('resize', size);
    n = Math.max(24, Math.min(70, Math.round(innerWidth / 18)));
    for (i = 0; i < n; i++) fl.push({ x: Math.random() * W, y: Math.random() * H, r: 1 + Math.random() * 2.2, v: 0.4 + Math.random() * 0.9, p: Math.random() * 6.28 });
    function tick() {
      snow.raf = requestAnimationFrame(tick);
      if (document.hidden) return;
      cx.clearRect(0, 0, W, H); cx.fillStyle = 'rgba(255,255,255,.85)';
      fl.forEach(function (f) {
        f.y += f.v; f.p += 0.01; f.x += Math.sin(f.p) * 0.35;
        if (f.y > H + 4) { f.y = -4; f.x = Math.random() * W; }
        cx.beginPath(); cx.arc(f.x, f.y, f.r, 0, 6.283); cx.fill();
      });
    }
    document.body.appendChild(cv); snow.cv = cv; tick();
  }
  function snowInit() { if (snowWanted()) snowStart(); }

  S.gif = function () {
    var pg = page({ title: 'Просмотр GIF' });
    var img = h('img', { class: 'mxu-gif', alt: '', src: '/loading.gif' });
    var miss = h('div', { class: 'mxu-err', style: 'display:none' }, 'Файл /loading.gif не найден');
    img.onerror = function () { img.style.display = 'none'; miss.style.display = 'block'; };
    pg.body.appendChild(img); pg.body.appendChild(miss);
  };

  S.debug = function () {
    var pg = page({ title: 'Отладка' });
    function on() { try { return localStorage.getItem('mx_dbg_btn') !== '0'; } catch (e) { return true; } }
    pg.body.appendChild(card(
      tog({ icon: 'bug', title: 'Панель логов', on: function () { return flag('maxclient_log_panel_enabled', false); }, set: function (v) { lsSet('maxclient_log_panel_enabled', v ? '1' : '0'); }, note: 'Применится после перезапуска' }),
      tog({ icon: 'bug', title: 'Дамп отладки', sub: 'Сохранять подробный дамп запросов', on: function () { return flag('maxclient_debug_dump_enabled', false); }, set: function (v) { lsSet('maxclient_debug_dump_enabled', v ? '1' : '0'); }, note: 'Применится после перезапуска' }),
      row({ icon: 'bug', title: 'Кнопка отладочной консоли', sub: 'Журнал воркера, синхронизации и сетевых вызовов', toggle: { on: on(), onchange: function (v) { try { localStorage.setItem('mx_dbg_btn', v ? '1' : '0'); } catch (e) { } applyDbg(); } } }),
      row({ icon: 'bug', title: 'Открыть консоль', chev: 1, onclick: function () { var b = document.getElementById('debugConsoleToggle'); if (b) { closeAll(function () { b.click(); }); } else toast('Консоль недоступна'); } }),
      row({ icon: 'info', title: 'Журнал bridge (pylog)', sub: 'Последние строки логов сервера', chev: 1, onclick: function () { window.open('/api/debug/pylog', '_blank'); } }),
      row({ icon: 'bug', title: 'Проверка навигации', sub: 'Открывает все экраны MAX и проверяет кнопку «Назад»', chev: 1, onclick: function () { navSelfTest(); } }),
      row({ icon: 'bug', title: 'Запись навигации (60 с)', sub: 'Включите, воспроизведите проблему (выбор сообщений → «Назад»), дождитесь отчёта', chev: 1, onclick: function () { navRecord(60); } }),
      row({ icon: 'info', title: 'Мой ID', sub: 'Копирует ваш MAX ID — для реестра поддержавших', chev: 1, onclick: function () { window.__mxBadgeIds.mine(); } }),
      row({ icon: 'info', title: 'ID человека из открытого чата', sub: 'Откройте чат с ним, затем сюда: копирует его ID для реестра', chev: 1, onclick: function () { window.__mxBadgeIds.chat(); } })
    ));
    pg.body.appendChild(hint('Строки «sync: …», «stories: …», «deleted: …» и «e2e: …» в консоли показывают, где тратится время при старте и что происходит с историями и шифрованием.'));
  };

  S.more = function () {
    var pg = page({ title: 'Дополнительно' });
    pg.body.appendChild(card(
      row({ icon: 'image', title: 'Тема оформления', chev: 1, onclick: function () { open('themes'); } }),
      row({ icon: 'device', title: 'Устройства', sub: 'Сеансы аккаунта, выход на других', chev: 1, onclick: function () { open('sessions'); } }),
      row({ icon: 'shield', title: 'Данные и безопасность', sub: 'Память, скам-проверка', chev: 1, onclick: function () { open('data'); } })
    ));
    pg.body.appendChild(sec('Сервисы MAX'));
    pg.body.appendChild(card(
      row({ icon: 'info', title: 'Сферум', sub: 'Школьная платформа MAX', chev: 1, onclick: function () { openEntryApp('sferum', 'Сферум'); } }),
      row({ icon: 'link', title: 'Цифровой ID', sub: 'Документы и вход через Госуслуги', chev: 1, onclick: function () { openEntryApp('digital', 'Цифровой ID'); } }),
      row({ icon: 'info', title: 'Другие сервисы', sub: 'Всё, что пришло в конфиге аккаунта', chev: 1, onclick: function () { open('entryApps'); } })
    ));
    pg.body.appendChild(sec('Общее'));
    pg.body.appendChild(card(
      row({ icon: 'db', title: 'Облачное хранилище', sub: 'Файлы в скрытой группе', chev: 1, onclick: function () { open('cloud'); } }),
      row({ icon: 'gift', title: 'Снег', sub: 'Лёгкий снег с 1 декабря по 3 января', toggle: { on: snowWanted(), onchange: function (v) { lsSet('maxclient_snow', v ? '1' : '0'); if (v) snowStart(); else snowStop(); } } }),
      row({ icon: 'lock', title: 'Код-пароль', sub: pcGet() ? 'Включён' : 'Выключен', chev: 1, onclick: function () { open('passcode'); } }),
      row({ icon: 'eyeoff', title: 'Анти-прочтение', sub: 'Читать локально; «прочитано» уходит только после ответа или реакции', toggle: { on: lsGet('maxclient_antiread', '0') === '1', onchange: function (v) { lsSet('maxclient_antiread', v ? '1' : '0'); ghSync(); toast(v ? 'Анти-прочтение включено' : 'Анти-прочтение выключено'); } } }),
      row({ icon: 'check', title: 'Отправить отложенные «прочитано»', chev: 1, onclick: function () { jpost('/api/ghost/reveal').then(function (r) { toast(r.sent ? 'Отправлено: ' + r.sent : 'Отложенных отметок нет'); }, function (e) { toast('Ошибка: ' + e.message); }); } }),
      row({ icon: 'link', title: 'Вступить по ссылке', chev: 1, onclick: function () { closeAll(function () { legacyOpen('joinLink', 'Вступить по ссылке'); }); } }),
      row({ icon: 'image', title: 'Просмотр GIF', chev: 1, onclick: function () { open('gif'); } }),
      row({ icon: 'bug', title: 'Отладка', chev: 1, onclick: function () { open('debug'); } }),
      row({ icon: 'info', title: 'О приложении', chev: 1, onclick: function () { open('about'); } })
    ));
    pg.body.appendChild(sec('Только в классическом интерфейсе'));
    pg.body.appendChild(card(
      row({ icon: 'bot', title: 'Кастомные боты', sub: 'Чаты с локальными ботами живут в классическом чате', chev: 1, onclick: function () { legacyOpen('bots', 'Кастомные боты'); } }),
      row({ icon: 'classic', title: 'Переключиться на классический интерфейс', chev: 1, onclick: function () { legacyOpen('switchClassic', 'Классический интерфейс'); } })
    ));
  };


  /* ------------------------------------------------------------ темы MAX (те же, что в классическом интерфейсе) */
  var TH_KEY = 'maxclient_tg_theme';
  var THEMES = [
    { id: 'default', name: 'Стандартная', sub: 'Тема Web K (как настроено в «Настройки чатов»)' },
    { id: 'dark', name: 'Тёмная', sub: 'Тёмно-синяя, как в Telegram', c: ['#4DA3FF', '#0E1621', '#17212B', '#FFFFFF', '#8E8E93', '#101921', '#182533', '#2B5278'] },
    { id: 'simple', name: 'Простая', sub: 'Светлый минимализм', c: ['#007aff', '#f5f7fa', '#ffffff', '#333333', '#7a7a7a', '#e2e5e9', '#ffffff', '#d9ecff'] },
    { id: 'neon', name: 'Неон', sub: 'Тёмная с розово-бирюзовыми акцентами', c: ['#ff007f', '#0d0e15', '#15161f', '#00ffcc', '#7a90a0', '#232538', '#15161f', '#7a0040'] },
    { id: 'forest', name: 'Летний лес', sub: 'Светлая зелёная', c: ['#4caf50', '#f0f4f1', '#ffffff', '#2c3e2b', '#6b8065', '#d7e3d4', '#ffffff', '#dcedc8'] },
    { id: 'sepia', name: 'Сепия', sub: 'Тёплая бумажная', c: ['#b8860b', '#f4efe6', '#faf6ef', '#5c4b3a', '#8a7a6a', '#e0d5c8', '#faf6ef', '#ecd9b8'] },
    { id: 'space', name: 'Космос', sub: 'Глубокий синий', c: ['#6c8cff', '#0a0e27', '#141832', '#b8c6ff', '#7a8abf', '#2a3060', '#1a2040', '#3a52b8'] }
  ];
  function rgbOf(hex) { var n = parseInt(hex.slice(1), 16); return ((n >> 16) & 255) + ',' + ((n >> 8) & 255) + ',' + (n & 255); }
  function getTheme() { try { return localStorage.getItem(TH_KEY) || 'default'; } catch (e) { return 'default'; } }
  function applyTheme(id) {
    var t = THEMES.filter(function (x) { return x.id === id; })[0];
    var el = document.getElementById('mxu-theme');
    if (!t || !t.c) { if (el) el.remove(); return; }
    var c = t.c, v = {
      'primary-color': c[0], 'primary-color-rgb': rgbOf(c[0]), 'background-color': c[1], 'surface-color': c[2], 'surface-color-rgb': rgbOf(c[2]),
      'primary-text-color': c[3], 'primary-text-color-rgb': rgbOf(c[3]), 'secondary-text-color': c[4], 'border-color': c[5],
      'message-background-color': c[6], 'message-out-background-color': c[7], 'chat-input-background': c[2]
    };
    var css = ':root,:root.night,:root:not(.night){' + Object.keys(v).map(function (k) { return '--' + k + ':' + v[k] + '!important'; }).join(';') + '}';
    if (!el) { el = document.createElement('style'); el.id = 'mxu-theme'; document.head.appendChild(el); }
    el.textContent = css;
  }
  function setTheme(id) { try { localStorage.setItem(TH_KEY, id); } catch (e) { } applyTheme(id); }
  applyTheme(getTheme());

  S.themes = function () {
    var pg = page({ title: 'Тема оформления' });
    function draw() {
      pg.body.innerHTML = '';
      var cur = getTheme();
      pg.body.appendChild(card.apply(null, THEMES.map(function (t) {
        return row({ radio: 1, sel: cur === t.id, title: t.name, sub: t.sub, onclick: function () { setTheme(t.id); draw(); } });
      })));
      pg.body.appendChild(hint('Темы те же, что в классическом интерфейсе. Применяются сразу и сохраняются на этом устройстве.'));
    }
    draw();
  };


  /* ------------------------------------------------------------ Устройства (сеансы аккаунта) */
  S.sessions = function () {
    var pg = page({ title: 'Устройства' });
    function when(t) { if (!t) return ''; var d = new Date(t > 1e11 ? t : t * 1000); return isNaN(d) ? '' : d.toLocaleString('ru-RU', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' }); }
    function srow(x) { return row({ icon: 'device', title: x.client || 'Устройство', sub: [x.info, x.location, when(x.time)].filter(Boolean).join(' · ') }); }
    function render() {
      pg.spin();
      jget('/api/sessions').then(function (d) {
        pg.body.innerHTML = '';
        var list = d.sessions || [], cur = list.filter(function (x) { return x.current; }), rest = list.filter(function (x) { return !x.current; });
        if (cur.length) { pg.body.appendChild(sec('Это устройство')); pg.body.appendChild(card.apply(null, cur.map(srow))); }
        pg.body.appendChild(sec('Другие сеансы'));
        pg.body.appendChild(rest.length ? card.apply(null, rest.map(srow)) : hint('Других активных сеансов нет.'));
        pg.body.appendChild(h('div', { class: 'mxu-btns' }, btn('Выйти на всех устройствах, кроме этого', 'danger', function () {
          if (!confirm('Завершить все сеансы, кроме текущего?')) return;
          jpost('/api/sessions/close').then(function () { toast('Другие сеансы завершены'); render(); }, function (e) { toast('Ошибка: ' + e.message); });
        }, 'trash')));
        pg.body.appendChild(hint('Если вход с неизвестного устройства — не ваш, завершите остальные сеансы.'));
        pg.body.appendChild(sec('Клиент'));
        pg.body.appendChild(card(row({ icon: 'device', title: 'Протокол клиента', sub: 'Как клиент представляется серверу MAX', chev: 1, onclick: function () { open('device'); } })));
      }, function (e) { pg.body.innerHTML = ''; pg.body.appendChild(errBox(e)); });
    }
    render();
  };
  /* Приложения из конфига входа (settings-entry-banners): «Сферум», «Цифровой ID» и всё остальное, что прислал сервер.
     Названия — по файлам иконок; нужен, когда нужного приложения нет под ожидаемым именем. */
  S.entryApps = function () {
    var pg = page({ title: 'Другие сервисы' });
    pg.spin();
    rpc('entryApps').then(function (e) {
      pg.body.innerHTML = '';
      var list = (e && e.banners) || [];
      if (!list.length) { pg.body.appendChild(hint(e && e.banners ? 'В конфиге аккаунта нет приложений.' : 'Конфиг ещё не получен — переподключитесь и откройте экран снова.')); return; }
      pg.body.appendChild(sec('Приложения из конфига аккаунта'));
      pg.body.appendChild(card.apply(null, list.map(function (b) {
        var name = entryIconName(b.icon);
        return row({ icon: 'link', title: name, sub: 'id ' + b.appid, chev: 1, onclick: function () {
          toast('Открываем «' + name + '»…');
          launchMini(b.appid, name).catch(function (x) { toast(name + ': ' + (x && x.message || x)); });
        } });
      })));
      pg.body.appendChild(hint('Названия взяты из файлов иконок. Приложение открывается так же, как «Сферум».'));
    }, function (e) { pg.body.innerHTML = ''; pg.body.appendChild(errBox(e)); });
  };
  /* ссылка max.ru/join/<токен> в чате: вместо открытия сайта — своё меню «Вступить / Не вступать» (op 89 → сведения, op 57 → вступление) */
  (function () {
    var st = document.createElement('style'); st.id = 'mxu-join';
    st.textContent = '.mxu-jov{position:fixed;inset:0;z-index:2147483000;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;padding:16px}' +
      '.mxu-jbox{background:var(--surface-color,#fff);color:var(--primary-text-color,#000);border-radius:14px;max-width:340px;width:100%;padding:20px;box-shadow:0 8px 32px rgba(0,0,0,.35);font:15px/1.4 system-ui,sans-serif}' +
      '.mxu-jt{font-size:18px;font-weight:600;margin:0 0 4px;word-break:break-word}' +
      '.mxu-js{color:var(--secondary-text-color,#707579);font-size:13px;margin:0 0 10px}' +
      '.mxu-ja{font-size:14px;margin:0 0 14px;max-height:30vh;overflow:auto;white-space:pre-wrap;word-break:break-word}' +
      '.mxu-jb{display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap}' +
      '.mxu-jb button{border:0;border-radius:10px;padding:10px 16px;font:inherit;font-weight:600;cursor:pointer;background:transparent;color:var(--primary-color,#3390ec)}' +
      '.mxu-jb button.mxu-jp{background:var(--primary-color,#3390ec);color:#fff}' +
      '.mxu-jb button[disabled]{opacity:.6}';
    document.head.appendChild(st);
    function joinLinkOf(u) {
      var x; try { x = new URL(String(u || ''), 'https://max.ru'); } catch (e) { return null; }
      if (!/^(www\.)?max\.ru$/i.test(x.hostname)) return null;
      var m = x.pathname.match(/^\/join\/([A-Za-z0-9_\-]{8,})\/?$/);
      return m ? 'https://max.ru/join/' + m[1] : null;
    }
    var busy = false;
    function el(tag, cls, text) { var n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; }
    function dlg(link, d) {
      var ov = el('div', 'mxu-jov'), box = el('div', 'mxu-jbox');
      function close() { if (ov.parentNode) ov.parentNode.removeChild(ov); }
      var kind = d.type === 'CHANNEL' ? 'Канал' : d.type === 'CHAT' ? 'Группа' : 'Чат';
      box.appendChild(el('div', 'mxu-jt', d.title || 'Чат'));
      box.appendChild(el('div', 'mxu-js', kind + (d.count ? ' · участников: ' + d.count : '') + (d.member ? ' · вы уже здесь' : '')));
      if (d.about) box.appendChild(el('div', 'mxu-ja', d.about));
      var bar = el('div', 'mxu-jb'), no = el('button', '', d.member ? 'Закрыть' : 'Не вступать'), yes = el('button', 'mxu-jp', d.member ? 'Открыть' : 'Вступить');
      no.onclick = close;
      yes.onclick = function () {
        if (d.member) { close(); try { if (d.tgId != null) location.hash = '#-' + d.tgId; } catch (e) { } return; }
        yes.disabled = no.disabled = true; yes.textContent = 'Вступаем…';
        rpc('inviteJoin', { link: link }, 30000).then(function (r) {
          close(); toast('Вы вступили: ' + (r && r.title || 'чат'));
          try { if (r && r.tgId != null) location.hash = '#-' + r.tgId; } catch (e) { }
        }, function (e) { yes.disabled = no.disabled = false; yes.textContent = 'Вступить'; toast('Не удалось вступить: ' + (e && e.message || e)); });
      };
      bar.appendChild(no); bar.appendChild(yes); box.appendChild(bar); ov.appendChild(box);
      ov.addEventListener('click', function (e) { if (e.target === ov) close(); });
      document.body.appendChild(ov);
    }
    window.__mxJoinLink = joinLinkOf;
    window.__mxJoinPrompt = function (link) {
      if (busy) return; busy = true; toast('Проверяем ссылку…');
      rpc('inviteInfo', { link: link }, 20000).then(function (d) { busy = false; dlg(link, d || {}); },
        function (e) { busy = false; toast('Ссылка не открылась: ' + (e && e.message || e)); });
    };
  })();
  /* ссылка из служебного сообщения «Новый вход» (max.ru/:settings/devices) открывает наш экран, а не сайт */
  (function () {
    function isDev(u) { return /max\.ru\/:settings\/devices/i.test(u || ''); }
    document.addEventListener('click', function (e) {
      var a = e.target && e.target.closest && e.target.closest('a[href],[data-href],[data-url]');
      var u = a && (a.getAttribute('href') || a.getAttribute('data-href') || a.getAttribute('data-url'));
      if (isDev(u)) { e.preventDefault(); e.stopPropagation(); open('sessions'); return; }
      /* ссылка max.ru/<бот>?startapp в чате или на кнопке бота — приложение бота открываем у себя, а не страницей на сайте */
      var wa = u && window.__mxAppLink && window.__mxAppLink(u);
      if (wa) { e.preventDefault(); e.stopPropagation(); window.__mxOpenMaxApp(wa); return; }
      var jl = u && window.__mxJoinLink && window.__mxJoinLink(u);
      if (jl) { e.preventDefault(); e.stopPropagation(); window.__mxJoinPrompt(jl); }
    }, true);
    var wo = window.open;
    window.open = function (u) {
      if (isDev(String(u))) { open('sessions'); return null; }
      var wa = window.__mxAppLink && window.__mxAppLink(String(u));
      if (wa) { window.__mxOpenMaxApp(wa); return null; }
      var jl = window.__mxJoinLink && window.__mxJoinLink(String(u));
      if (jl) { window.__mxJoinPrompt(jl); return null; }
      return wo.apply(window, arguments);
    };
  })();

  /* ------------------------------------------------------------ Функции клиента */
  function lsGet(k, d) { try { var v = localStorage.getItem(k); return v == null ? d : v; } catch (e) { return d; } }
  function lsSet(k, v) { try { localStorage.setItem(k, v); } catch (e) { } }
  function lsCount(k) { try { var o = JSON.parse(localStorage.getItem(k) || '{}'); return Object.keys(o).filter(function (x) { return o[x]; }).length; } catch (e) { return 0; } }
  function flag(key, def) { return lsGet(key, def ? '1' : '0') === '1'; }
  function tog(o) {
    return row({ icon: o.icon, title: o.title, sub: o.sub, toggle: { on: o.on(), onchange: function (v) { o.set(v); if (o.note) toast(o.note); } } });
  }

  /* ------------------------------------------------------------ вход */
  var legacy = window.__mxOpen;
  function legacyOpen(id, title) { if (typeof legacy === 'function') legacy(id, title); }
  function open(id, a) { var f = S[id]; if (f) f(a); }
  var ALIAS = { inviteFriends: 'invite', scamCheck: 'scam', gifPreview: 'gif', debugDump: 'debug', profile: 'profile', device: 'device', about: 'about' };
  window.__mxOpen = function (id, title) {
    var k = ALIAS[id] || id;
    if (S[k]) { open(k); return; }
    legacyOpen(id, title);
  };

  /* ------------------------------------------------------------ кнопка отладки: вкл/выкл */
  function applyDbg() {
    var s = document.getElementById('mxu-dbg'), hide = false;
    try { hide = localStorage.getItem('mx_dbg_btn') === '0'; } catch (e) { }
    if (!s) { s = document.createElement('style'); s.id = 'mxu-dbg'; document.head.appendChild(s); }
    s.textContent = hide ? '#debugConsoleToggle{display:none!important}' : '';
  }
  applyDbg();


  /* ------------------------------------------------------------ удалённые сообщения — красным (воркер дописывает «🗑 Удалено») */
  (function () {
    var e = document.createElement('style'); e.id = 'mxu-del';
    e.textContent = '.bubble.mx-del .bubble-content{background:rgba(229,57,53,.16)!important;box-shadow:inset 3px 0 0 #e53935}' +
      '.bubble.mx-del .message i:last-of-type{color:#ff5252!important;font-style:normal;font-weight:600}';
    document.head.appendChild(e);
    var pend = false;
    function scan() {
      pend = false;
      [].forEach.call(document.querySelectorAll('.bubble:not(.mx-del) .message'), function (m) {
        /* эмодзи в Web K — картинка без текста, поэтому «🗑» в textContent нет: ищем ещё и слово «Удалено» в курсиве */
        var hit = m.textContent.indexOf('🗑 Удалено') !== -1;
        if (!hit) { var it = m.querySelectorAll('i'); for (var k = 0; k < it.length; k++) { if (/(^|\s)Удалено$/.test(it[k].textContent.trim())) { hit = true; break; } } }
        if (hit) { var b = m.closest('.bubble'); if (b) b.classList.add('mx-del'); }
      });
    }
    new MutationObserver(function () { if (!pend) { pend = true; requestAnimationFrame(scan); } })
      .observe(document.documentElement, { childList: true, subtree: true, characterData: true });
  })();

  /* ------------------------------------------------------------ призрак и E2E из меню чата */
  var GH_KEY = 'maxclient_ghost_read';
  function ghMap() { try { return JSON.parse(localStorage.getItem(GH_KEY) || '{}') || {}; } catch (e) { return {}; } }
  function ghSync() { var m = ghMap(); jpost('/api/ghost', { all: lsGet('maxclient_antiread', '0') === '1', chatIds: Object.keys(m).filter(function (k) { return m[k]; }) }).catch(function () { }); }
  ghSync(); setInterval(ghSync, 30000);
  function chatIdOf(pid) { return rpc(pid < 0 ? 'chat' : 'contact', { id: Math.abs(pid) }).then(function (r) { return r && r.chatId; }); }
  function setLabel(it, t) { var tx = it.querySelector('.btn-menu-item-text'); if (tx) tx.textContent = t; else it.textContent = t; }
  function labelGhost(it) {
    var pid = currentPeer(); if (pid == null) return;
    chatIdOf(pid).then(function (cid) { if (cid != null) setLabel(it, ghMap()[cid] ? 'Призрак: включён' : 'Призрак (не читать)'); }, function () { });
  }
  function toggleGhost() {
    var pid = currentPeer(); if (pid == null) return toast('Не удалось определить чат');
    chatIdOf(pid).then(function (cid) {
      if (cid == null) return toast('Чат ещё не создан');
      var m = ghMap(); m[cid] = !m[cid];
      try { localStorage.setItem(GH_KEY, JSON.stringify(m)); } catch (e) { }
      ghSync();
      toast(m[cid] ? 'Призрак включён: «прочитано» не отправляется' : 'Призрак выключен');
    }, function (e) { toast('Ошибка: ' + e.message); });
  }
  function toggleE2e() {
    var pid = currentPeer(); if (pid == null) return toast('Не удалось определить чат');
    if (pid < 0) return toast('Шифрование работает только в личных чатах');
    function act(op, msg) { return rpc('e2e', { id: pid, op: op }, 30000).then(function () { toast(msg); }, function (e) { toast('Ошибка: ' + e.message); }); }
    rpc('e2e', { id: pid, op: 'status' }).then(function (r) {
      if (!r.dialog) return toast('Шифрование работает только в личных чатах');
      if (r.status === 'active') { if (confirm('Выключить сквозное шифрование в этом чате?')) act('off', 'Шифрование выключено'); }
      else if (r.status === 'pending') toast('Ждём подтверждения собеседника');
      else if (r.status === 'incoming') {
        if (confirm('Собеседник предлагает включить сквозное шифрование. Принять?')) act('accept', 'Шифрование включено');
        else if (confirm('Отклонить запрос?')) act('decline', 'Запрос отклонён');
      } else if (confirm('Включить сквозное шифрование? Собеседнику придёт запрос.')) act('on', 'Запрос на шифрование отправлен');
    }, function (e) { toast('Ошибка: ' + e.message); });
  }

  /* ------------------------------------------------------------ пункты в меню Web K */
  var GLYPH_USER = String.fromCharCode(0xea57);
  function currentPeer() {
    try {
      var im = window.appImManager, pid = im && im.chat && im.chat.peerId;
      if (pid != null && pid !== 0) return Number(pid);
    } catch (e) { }
    var m = /[#/](-?\d{3,})(?:$|[?_/])/.exec(location.hash || '');
    return m ? Number(m[1]) : null;
  }
  function cloneItem(proto, text, onclick) {
    var it = proto.cloneNode(true);
    it.setAttribute('data-mxu', '1');
    it.classList.remove('active', 'is-checked', 'hide');
    var tx = it.querySelector('.btn-menu-item-text'); if (tx) tx.textContent = text; else it.textContent = text;
    var ic = it.querySelector('.tgico, .btn-menu-item-icon'); if (ic) { ic.textContent = GLYPH_USER; }
    it.addEventListener('click', onclick);
    return it;
  }
  function txt(el) { var t = el.querySelector('.btn-menu-item-text'); return ((t || el).textContent || '').replace(/[\ue000-\uf8ff]/g, '').trim(); }
  function patchMenu(menu) {
    if (menu.hasAttribute('data-mxu-done')) return;
    var items = [].slice.call(menu.querySelectorAll('.btn-menu-item'));
    if (!items.length) return;
    var names = items.map(txt).join('|');
    if (/(Выбрать сообщения|Select Messages|Очистить историю|Clear History|Удалить чат|Delete Chat|Покинуть|Leave|Заблокировать|Block)/i.test(names) && /(Поиск|Search)/i.test(names)) {
      menu.setAttribute('data-mxu-done', '1');
      var last = items[items.length - 1];
      var ref = items[Math.max(0, items.length - 1)];
      var gi = cloneItem(last, 'Призрак (не читать)', toggleGhost);
      last.parentNode.insertBefore(gi, ref);
      labelGhost(gi);
      last.parentNode.insertBefore(cloneItem(last, 'Шифрование (E2E)', toggleE2e), ref);
    }
  }
  new MutationObserver(function () { document.querySelectorAll('.btn-menu').forEach(patchMenu); }).observe(document.documentElement, { childList: true, subtree: true });

  /* Тап по шапке чата / аватарке в сообщении открывает наш профиль (вместо боковой панели Web K) */
  function openProfileOf(pid) {
    if (pid === 100 || pid === 0 || !isFinite(pid)) { if (pid === 100) open('profile'); return pid === 100; }
    open('contact', pid < 0 ? { id: Math.abs(pid), group: true } : { id: pid });
    return true;
  }
  function peerOfHeader() {
    var av = document.querySelector('.chat-info [data-peer-id]');
    if (av && av.dataset.peerId && isFinite(Number(av.dataset.peerId))) return Number(av.dataset.peerId);
    return currentPeer();
  }
  document.addEventListener('click', function (e) {
    var t = e.target; if (!t || !t.closest || (root && root.contains(t))) return;
    var done = false;
    if (t.closest('.chat-info') && !t.closest('button, .btn-icon, .chat-utils, a')) {
      var pid = peerOfHeader(); if (pid != null) done = openProfileOf(pid);
    } else {
      var av = t.closest('.bubbles [data-peer-id]');
      if (av && (av.tagName === 'AVATAR-ELEMENT' || /(^|\s)(avatar|user-avatar)(\s|$)/.test(av.className || ''))) {
        var id2 = Number(av.dataset.peerId); if (id2 && isFinite(id2) && id2 > 0) done = openProfileOf(id2);
      }
    }
    if (done) { e.preventDefault(); e.stopImmediatePropagation(); }
  }, true);



  /* ------------------------------------------------------------ скин списков: круглый поиск, вкладки-«пилюли» (как в референсе) */
  (function () {
    var C = [
      '.input-search-input{border-radius:28px!important;background:var(--surface-color)!important}',
      '.menu-horizontal-div{background:var(--surface-color);border-radius:30px;padding:5px;margin:6px 12px 8px!important;gap:2px;overflow-x:auto;scrollbar-width:none}',
      '.menu-horizontal-div::-webkit-scrollbar{display:none}',
      '.menu-horizontal-div-item{border-radius:24px!important;padding:11px 18px!important;font-weight:600}',
      '.menu-horizontal-div-item.active{background:rgba(var(--primary-color-rgb,135,116,225),.2)!important;color:var(--primary-color)!important}',
      '.menu-horizontal-div-item:not(.active):hover{background:transparent!important}',
      '.menu-horizontal-div-item>i{display:none!important}',
      /* поиск главного списка не должен ловить тапы, пока поверх открыта другая вкладка сайдбара (Контакты, Настройки и т.д.) */
      '#column-left .sidebar-slider:has(>.sidebar-slider-item.active:not(.item-main)) .item-main{pointer-events:none!important}',
      '#column-left .sidebar-slider:has(>.sidebar-slider-item.active:not(.item-main)) .item-main input{visibility:hidden!important}'
    ].join('');
    var e = document.createElement('style'); e.id = 'mxu-skin'; e.textContent = C; document.head.appendChild(e);
  })();

  /* ------------------------------------------------------------ плавающая нижняя панель (Чаты / Контакты / Настройки / Профиль) */
  (function () {
    var NAVCSS = [
      '.mxn{display:none;position:fixed;left:50%;bottom:calc(12px + env(safe-area-inset-bottom,0px));transform:translateX(-50%);width:min(92vw,520px);z-index:60;padding:6px;border-radius:34px;gap:4px;',
      'background:rgba(var(--surface-color-rgb,23,33,43),.88);-webkit-backdrop-filter:blur(18px) saturate(1.4);backdrop-filter:blur(18px) saturate(1.4);box-shadow:0 6px 24px rgba(0,0,0,.35);color:var(--secondary-text-color,#8e8e93)}',
      '.mxn button{flex:1;border:0;background:none;color:inherit;font:inherit;font-size:13px;font-weight:600;display:flex;flex-direction:column;align-items:center;gap:3px;padding:8px 4px 7px;border-radius:28px;cursor:pointer;-webkit-tap-highlight-color:transparent}',
      '.mxn button.on{color:var(--primary-color,#8774e1);background:rgba(128,128,128,.2)}',
      '.mxn button:active{background:rgba(128,128,128,.28)}',
      '@media (max-width:899px){body.is-left-column-shown .mxn{display:flex}body.mx-fs .mxn,body.mx-sub .mxn{display:none!important}',
      /* чтобы последние строки и уведомления не уезжали под панель */
      'body.is-left-column-shown #column-left :is(#contacts-container,.settings-container) .scrollable-y{padding-bottom:96px}',
      'body.is-left-column-shown:not(.mx-sub):not(.mx-fs) .mxu-toast{bottom:calc(104px + env(safe-area-inset-bottom,0px))}',
      'body.is-left-column-shown #column-left .chatlist-container{padding-bottom:96px}',
      'body.is-left-column-shown #column-left .btn-circle.btn-corner{bottom:92px!important}}'
    ].join('');
    var stN = document.createElement('style'); stN.id = 'mxn-css'; stN.textContent = NAVCSS; document.head.appendChild(stN);

    var cur = 'chats', bar = null, btns = {};
    function visible(el) { return !!(el && (el.offsetParent !== null || (el.getClientRects && el.getClientRects().length))); }   /* у position:fixed offsetParent = null */
    function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
    /* вернуться на список чатов: закрыть экраны MAX и вкладки сайдбара Web K */
    function toRoot() {
      closeAll();
      var n = 0;
      return (function step() {
        var b = [].slice.call(document.querySelectorAll('#column-left .sidebar-slider-item.active .sidebar-close-button, #column-left .tabs-tab.active .sidebar-close-button')).filter(visible)[0];
        if (!b || n++ > 4) return Promise.resolve();
        b.click();
        return sleep(260).then(step);
      })();
    }
    /* Бургер-меню Web K: пока грузятся чаты, кнопки меню может ещё не быть, а само меню открывается с анимацией — раньше ждали ровно 180 мс
       и показывали «Не удалось открыть». Теперь ждём кнопку до ~3 с и пункт меню до ~1,5 с, при неудаче пробуем ещё раз. */
    var mnInfo = '';
    function menuClick(re) {
      var tries = 0; mnInfo = '';
      function find() {
        var items = [].slice.call(document.querySelectorAll('.btn-menu.active .btn-menu-item, .btn-menu.is-visible .btn-menu-item, .btn-menu .btn-menu-item')).filter(visible);
        return items.filter(function (el) { return re.test(txt(el)); })[0];
      }
      function attempt() {
        var t = [].slice.call(document.querySelectorAll('#column-left .sidebar-tools-button, #column-left .folders-sidebar__menu-button, #column-left .sidebar-header .btn-menu-toggle, #column-left .left-sidebar-burger .btn-menu-toggle, #column-left .sidebar-header__btn-container button')).filter(visible)[0];
        if (!t) {
          if (tries++ < 20) return sleep(150).then(attempt);
          mnInfo = 'нет кнопки меню';
          try { console.warn('[mxn] кнопка меню Web K не найдена; кандидаты: ' + [].slice.call(document.querySelectorAll('#column-left button, #column-left [class*="menu"]')).slice(0, 12).map(function (x) { return x.tagName.toLowerCase() + '.' + String(x.className).replace(/\s+/g, '.').slice(0, 60); }).join(' | ')); } catch (e) { }
          return Promise.resolve(false);
        }
        press(t);
        var n = 0;
        return (function poll() {
          return sleep(120).then(function () {
            var it = find();
            if (it) { press(it); return true; }
            if (n++ < 12) return poll();
            mnInfo = 'в меню: ' + [].slice.call(document.querySelectorAll('.btn-menu .btn-menu-item')).filter(visible).map(txt).filter(Boolean).slice(0, 12).join(', ');
            try { console.warn('[mxn] пункт меню не найден; ' + mnInfo); } catch (e) { }
            press(t);   /* закрыть меню и попробовать всё заново */
            return tries++ < 2 ? sleep(300).then(attempt) : false;
          });
        })();
      }
      return attempt();
    }
    function go(id) {
      toRoot().then(function () {
        set(id);
        if (id === 'contacts') menuClick(/контакт|contacts/i).then(function (ok) { if (!ok) toast(('Не удалось открыть «Контакты» (' + (mnInfo || '?') + ')').slice(0, 160)); });
        else if (id === 'settings') menuClick(/^(Настройки|Settings)/i).then(function (ok) { if (!ok) toast(('Не удалось открыть «Настройки» (' + (mnInfo || '?') + ')').slice(0, 160)); });
      });
    }
    function set(id) { cur = id; Object.keys(btns).forEach(function (k) { btns[k].classList.toggle('on', k === id); }); }
    function mk(id, label, ic) {
      var b = h('button', { type: 'button', 'aria-label': label, onclick: function () { go(id); } }, icon(ic, 26), h('span', null, label));
      btns[id] = b; return b;
    }
    bar = h('div', { class: 'mxn', role: 'navigation' },
      mk('chats', 'Чаты', 'chat'), mk('contacts', 'Контакты', 'user'), mk('settings', 'Настройки', 'gear'));
    set('chats');
    function mount() { if (document.body) document.body.appendChild(bar); else document.addEventListener('DOMContentLoaded', mount); }
    mount();
    /* панель не должна рисоваться поверх полноэкранных просмотрщиков Web K: истории (#stories-viewer / .stories-viewer) и медиа (.media-viewer-whole) */
    var fsPend = false;
    function syncFs() {
      fsPend = false;
      if (!document.body) return;
      document.body.classList.toggle('mx-fs', !!document.querySelector('#stories-viewer > *, .stories-viewer, .media-viewer-whole'));
      /* панель и подсветка — по тому, что реально открыто в левой колонке */
      var a = [].slice.call(document.querySelectorAll('#column-left .sidebar-slider-item.active')).pop();
      var tab = !a || a.classList.contains('item-main') ? 'chats' : a.id === 'contacts-container' ? 'contacts' : a.classList.contains('settings-container') ? 'settings' : null;
      document.body.classList.toggle('mx-sub', !tab);
      /* подарки и Premium — из Telegram, в MAX их нет: открывали посторонние окна */
      [].forEach.call(document.querySelectorAll('#column-left .settings-container .row'), function (r) {
        if (!/^\W*(MAX Client Premium|Отправить подарок|Send a Gift)/.test(r.textContent)) return;
        r.style.display = 'none';
        var box = r.closest('.sidebar-left-section-container');
        if (box && ![].some.call(box.querySelectorAll('.row'), function (x) { return x.style.display !== 'none'; })) box.style.display = 'none';
      });
      if (tab && tab !== cur) set(tab);
    }
    new MutationObserver(function () { if (!fsPend) { fsPend = true; requestAnimationFrame(syncFs); } })
      .observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
  })();

  /* Android-оболочка: Web K сохраняет файл как <a download href="blob:…">, а WebView отдаёт такие ссылки в DownloadManager, и тот падает
     («Can not handle uri: blob:…»). Читаем blob кусками и передаём нативному мосту AndroidDownload (MediaStore: Загрузки / Изображения / Видео).
     Старый APK без потокового моста: изображения и видео сохраняем через saveFile (галерея), остальное — понятное сообщение. */
  (function () {
    var CH = 3 * 256 * 1024;   /* кратно 3: base64 кусков склеивается без «хвостов» */
    function dl() { return window.AndroidDownload || null; }
    function can(m) { var d = dl(); return !!(d && m in d); }
    function toB64(blob) {
      return blob.arrayBuffer().then(function (buf) {
        var u = new Uint8Array(buf), s = '';
        for (var i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));
        return btoa(s);
      });
    }
    function err(r) { return new Error(String(r).replace(/^error:\s*/, '')); }
    var recent = {};
    window.__mxSaveBlob = function (url, name, hintMime) {
      var d = dl();
      if (!d) return Promise.reject(new Error('нет нативного моста'));
      /* тот же blob уже сохраняется/сохранён (клик по ссылке + DownloadListener оболочки) — второй раз не сохраняем: иначе файл дублируется с именем-UUID */
      var now = Date.now(); if (recent[url] && now - recent[url] < 8000) return Promise.resolve(); recent[url] = now;
      return fetch(url).then(function (r) { return r.blob(); }).then(async function (blob) {
        var mime = blob.type || hintMime || 'application/octet-stream';
        if (can('beginDownload')) {
          var tok = d.beginDownload(name || '', mime);
          if (String(tok).indexOf('error:') === 0) throw err(tok);
          try {
            for (var o = 0; o < blob.size; o += CH) {
              var r = d.appendChunk(tok, await toB64(blob.slice(o, o + CH)));
              if (r !== 'true') throw err(r);
            }
            var f = d.finishDownload(tok);
            if (f !== 'true') throw err(f);
          } catch (e) { try { d.abortDownload(tok); } catch (x) { } throw e; }
          return;
        }
        if (/^(image|video)\//.test(mime) && can('saveFile')) {
          var res = d.saveFile(await toB64(blob), name || ('file_' + Date.now()), mime);
          if (res !== 'true') throw err(res);
          return;
        }
        throw new Error('эта версия приложения не умеет сохранять такие файлы — обновите APK');
      });
    };
    function handle(a) {
      var name = a.getAttribute('download') || '';
      window.__mxSaveBlob(a.href, name).catch(function (e) { toast('Не удалось сохранить: ' + (e && e.message || e)); });
    }
    function ours(a) { try { return !!(a && a.hasAttribute && a.hasAttribute('download') && /^blob:/i.test(a.href) && dl()); } catch (e) { return false; } }
    /* программный a.click() (в том числе у элемента не в DOM) не доходит до document — перехватываем сам метод */
    var click0 = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () { if (ours(this)) { handle(this); return; } return click0.apply(this, arguments); };
    document.addEventListener('click', function (e) {
      var a = e.target && e.target.closest && e.target.closest('a[download]');
      if (ours(a)) { e.preventDefault(); e.stopPropagation(); handle(a); }
    }, true);
  })();

  /* ------------------------------------------------------------ значок поддержавших проект (реестр id → номерной значок)
     Реестр — mx-ui-supporters.json рядом с mx-ui.js (префикс mx-ui: без кеша, едет по OTA); remoteUrl в нём — необязательное обновление без релиза.
     Значок рисуется справа от имени везде, где Web K показывает .peer-title[data-peer-id] (профиль, шапка чата, имена в сообщениях, список чатов);
     нажатие на значок (кроме списка чатов, где нажатие открывает чат) открывает карточку «<Имя> поддерживает <проект>» с номером и перками. */
  (function () {
    var DEFAULT = { project: 'MaxClient', badge: { title: 'Звезда', icon: 'mx-ui-badge.png' }, donateUrl: '', donateText: 'Сделать пожертвование', remoteUrl: '', perks: [{ title: 'Номерной значок', text: 'Значок с вашим номером рядом с именем, его видят все.' }], supporters: [] };
    var CACHE_KEY = 'mxu-supporters-v1', cfg = null, ids = {}, selfId = null, scanT = 0;
    var st = document.createElement('style'); st.id = 'mxu-badge';
    st.textContent = '.mx-badge{width:1.15em;height:1.15em;margin-left:.28em;vertical-align:-.22em;display:inline-block;object-fit:contain;flex:none;cursor:pointer;-webkit-user-drag:none}' +
      '.chatlist .mx-badge,.chatlist-container .mx-badge{pointer-events:none}' +
      '.mxu-bd{padding:28px 20px calc(28px + env(safe-area-inset-bottom,0px));text-align:center;color:var(--primary-text-color,#fff);background:radial-gradient(120% 55% at 50% 0,rgba(74,168,255,.2),transparent 70%)}' +
      '.mxu-bd-art img{width:132px;height:132px;object-fit:contain;filter:drop-shadow(0 10px 28px rgba(74,168,255,.5))}' +
      '.mxu-bd-pill{display:inline-block;margin:14px 0 18px;padding:7px 18px;border-radius:999px;font-weight:700;font-size:18px;color:#fff;background:linear-gradient(90deg,#3d9bff,#62d0ff)}' +
      '.mxu-bd-h{font-size:24px;font-weight:700;line-height:1.25;margin:0 8px 8px;word-break:break-word}.mxu-bd-n{color:#4aa8ff}' +
      '.mxu-bd-s{font-size:16px;margin:10px 0 18px;opacity:.92}' +
      '.mxu-bd-perks{text-align:left;margin:0 4px 20px}.mxu-bd-perk{position:relative;padding:0 0 16px 36px}' +
      '.mxu-bd-perk:before{content:"\\2713";position:absolute;left:4px;top:0;width:22px;height:22px;line-height:22px;text-align:center;border-radius:50%;background:rgba(74,168,255,.18);color:#4aa8ff;font-weight:700;font-size:14px}' +
      '.mxu-bd-pt{font-size:17px;font-weight:600}.mxu-bd-px{font-size:14px;opacity:.65;margin-top:2px}';
    document.head.appendChild(st);
    function norm(c) {
      c = c && typeof c === 'object' ? c : {};
      var o = {}; Object.keys(DEFAULT).forEach(function (k) { o[k] = c[k] != null ? c[k] : DEFAULT[k]; });
      o.badge = Object.assign({}, DEFAULT.badge, c.badge || {});
      o.perks = Array.isArray(o.perks) ? o.perks : []; o.supporters = Array.isArray(o.supporters) ? o.supporters : [];
      return o;
    }
    function index() {
      ids = {};
      cfg.supporters.forEach(function (s, i) {
        if (!s || s.id == null || String(s.id).trim() === '') return;
        var k = String(s.id).trim(); if (!ids[k]) ids[k] = { number: s.number != null ? s.number : i + 1, name: s.name || '' };
      });
    }
    function save() { try { localStorage.setItem(CACHE_KEY, JSON.stringify({ cfg: cfg })); } catch (e) { } }
    function entryOf(peerId) { var k = String(peerId); if (k === '100' && selfId != null) k = String(selfId); return ids[k] || null; }
    function iconSrc() { return './' + (cfg.badge.icon || DEFAULT.badge.icon); }
    /* свой MAX-id приходит от воркера только после входа (op 19): при старте он ещё null, поэтому спрашиваем повторно, пока не узнаем */
    var selfBusy = 0, selfTry = 0;
    function getSelf() {
      if (selfId != null || selfBusy) return;
      selfBusy = 1;
      rpc('entryApps', {}, 8000).then(function (r) { if (r && r.self != null) { selfId = r.self; scan(); } }, function () { }).then(function () {
        selfBusy = 0; if (selfId == null && selfTry++ < 60) setTimeout(getSelf, 2500);
      });
    }
    function scan() { if (scanT) return; scanT = setTimeout(function () { scanT = 0; doScan(); }, 250); }
    function doScan() {
      if (!cfg || !Object.keys(ids).length) return;
      var list = document.querySelectorAll('.peer-title[data-peer-id], .mxu-name[data-mxb-user]');
      for (var i = 0; i < list.length; i++) {
        var el = list[i], pid = el.getAttribute('data-peer-id') || el.getAttribute('data-mxb-user');
        if (pid === '100' && selfId == null) getSelf();
        if (!entryOf(pid) || el.querySelector(':scope > .mx-badge')) continue;
        var img = document.createElement('img'); img.className = 'mx-badge'; img.src = iconSrc(); img.alt = ''; img.draggable = false; img.setAttribute('data-mxb', pid);
        el.appendChild(img);
      }
    }
    function load() {
      var cached = null; try { cached = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null'); } catch (e) { }
      cfg = norm(cached && cached.cfg); index(); scan();
      fetch('./mx-ui-supporters.json?t=' + Math.floor(Date.now() / 6e4), { cache: 'no-store' }).then(function (r) { return r.ok ? r.json() : null; }).then(function (j) {
        if (!j) return;
        cfg = norm(j); index(); save(); scan();
        if (!cfg.remoteUrl) return;
        return fetch(cfg.remoteUrl, { cache: 'no-store' }).then(function (r) { return r.ok ? r.json() : null; }).then(function (rj) {
          if (rj && Array.isArray(rj.supporters)) { cfg = norm(Object.assign({}, j, rj)); index(); save(); scan(); }
        });
      }).catch(function () { });
      getSelf();
    }
    function titleText(titleEl, fallback) {
      if (!titleEl) return fallback;
      var c = titleEl.cloneNode(true); [].forEach.call(c.querySelectorAll('.mx-badge'), function (n) { n.remove(); });
      return (c.textContent || '').trim() || fallback;
    }
    function openUrl(u) { var a = h('a', { href: u, target: '_blank', rel: 'noopener' }); document.body.appendChild(a); a.click(); a.remove(); }
    function openCard(peerId, titleEl) {
      var e = entryOf(peerId); if (!e) return;
      var name = titleText(titleEl, e.name || 'Пользователь');
      var pg = page({ title: 'Значок' });
      var perks = cfg.perks;
      var box = h('div', { class: 'mxu-bd' },
        h('div', { class: 'mxu-bd-art' }, h('img', { src: iconSrc(), alt: '' })),
        h('div', { class: 'mxu-bd-pill' }, (cfg.badge.title || 'Значок') + ' #' + e.number),
        h('div', { class: 'mxu-bd-h' }, h('span', { class: 'mxu-bd-n' }, name), ' поддерживает ' + cfg.project),
        h('div', { class: 'mxu-bd-s' }, 'Поддержавшие получают:'),
        h('div', { class: 'mxu-bd-perks' }, perks.map(function (p) { return h('div', { class: 'mxu-bd-perk' }, h('div', { class: 'mxu-bd-pt' }, p.title || ''), p.text ? h('div', { class: 'mxu-bd-px' }, p.text) : null); })));
      if (cfg.donateUrl) box.appendChild(btn(cfg.donateText || 'Сделать пожертвование', 'primary', function () { openUrl(cfg.donateUrl); }));
      pg.body.appendChild(box);
    }
    var STARTS = { pointerdown: 1, touchstart: 1, mousedown: 1 }, last = 0;
    function onBadge(e) {
      var t = e.target; if (!t || !t.classList || !t.classList.contains('mx-badge')) return;
      e.preventDefault(); e.stopImmediatePropagation();
      if (STARTS[e.type]) return;
      if (Date.now() - last > 600) { last = Date.now(); openCard(t.getAttribute('data-mxb'), t.closest('.peer-title, .mxu-name')); }
    }
    ['pointerdown', 'pointerup', 'touchstart', 'touchend', 'mousedown', 'mouseup', 'click'].forEach(function (n) { document.addEventListener(n, onBadge, true); });
    try { new MutationObserver(scan).observe(document.documentElement, { childList: true, subtree: true }); } catch (e) { }
    /* для Отладки: свой ID и ID человека из открытого чата — чтобы вписать в реестр */
    window.__mxBadgeIds = {
      mine: function () { return rpc('entryApps', {}, 15000).then(function (r) { if (r && r.self != null) copy(r.self, 'ID'); else toast('ID пока неизвестен'); }, function () { toast('ID пока неизвестен'); }); },
      chat: function () {
        var el = document.querySelector('.topbar .peer-title[data-peer-id]'), id = el && el.getAttribute('data-peer-id');
        if (!id || !(Number(id) > 0)) { toast('Откройте чат с человеком'); return; }
        copy(id === '100' && selfId != null ? selfId : id, 'ID');
      }
    };
    load();
  })();

  /* внешние оверлеи (фрейм классического UI) встают в тот же стек «Назад» */
  window.__mxBackLayer = function (close) { var L = layerPush(function () { close(); }, false); return function () { layerRelease(L); }; };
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
      sc.onload = function () { window.MaxCalls ? res(wireCalls(window.MaxCalls)) : (callsP = null, rej(new Error('calls.js загружен, но модуль не создан'))); };
      sc.onerror = function () { callsP = null; rej(new Error('не удалось загрузить /calls.js (обнови bridge.py и calls.js)')); };
      document.head.appendChild(sc);
    });
    return callsP;
  }
  /* ------------------------------------------------------------ самопроверка навигации («Отладка → Проверка навигации»)
     Открывает экраны MAX, нажимает «Назад» как система (нативный history.back, без пометки «чужой») и сверяет слои, DOM и глубину истории.
     Ловит «уход слишком глубоко назад»: незакрытые слои, лишние записи истории, зависшие меню и оверлеи.
     Касания и свайпы внутри самого Web K (чаты, шторки) отсюда не проверяются. */
  function navSelfTest() {
    if (navSelfTest.running) return; navSelfTest.running = true;
    /* трасса: кто и когда трогает историю (pushState/replaceState/back/go, события Navigation API, popstate) — идёт в конец отчёта */
    var trace = [], t00 = Date.now(), restore = [];
    function tr(s) { if (trace.length < 160) trace.push('+' + (Date.now() - t00) + ' ' + s); }
    function who() { try { return (new Error().stack || '').split('\n').slice(3, 5).map(function (x) { return x.trim().replace(/\(?https?:\/\/[^\/]+\//, '(').slice(0, 80); }).join(' < '); } catch (e) { return '?'; } }
    window.__mxNavTrace = tr;
    ['pushState', 'replaceState', 'back', 'go'].forEach(function (m) { var o = history[m]; history[m] = function () { tr('history.' + m + '(' + [].slice.call(arguments).filter(function (a) { return typeof a === 'number'; }).join() + ') ← ' + who()); return o.apply(history, arguments); }; restore.push(function () { history[m] = o; }); });
    try { if (window.navigation && navigation.addEventListener) { var nvF = function (e) { var st = ''; if (e.navigationType !== 'traverse') { try { st = (new Error().stack || '').split('\n').slice(2, 9).map(function (x) { return x.trim().replace(/\(?https?:\/\/[^\/]+\//, '(').slice(0, 90); }).join(' < '); } catch (x) { } } tr('navigate ' + e.navigationType + ' → idx ' + (e.destination && e.destination.index) + (e.userInitiated ? ' (польз.)' : '') + (st ? ' ЧЕРЕЗ ' + st : '')); }; navigation.addEventListener('navigate', nvF); restore.push(function () { navigation.removeEventListener('navigate', nvF); }); } } catch (e) { }
    var SCREENS = ['profile', 'invite', 'notifications', 'storage', 'device', 'scam', 'about', 'gif', 'debug', 'more', 'themes', 'sessions', 'data', 'entryApps'];
    var res = [], base = null;
    function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
    function snap() { return { layers: layers.length, dom: document.querySelectorAll('.mxu-page').length, idx: navIdx(), menu: document.querySelectorAll('.mxu-menu').length, ovl: document.querySelectorAll('#mx-upd,#mx-wa-overlay,#mx-apk').length }; }
    function rec(name, ok, note) { res.push({ name: name, ok: ok, note: note || '' }); }
    function check(name, got, want) {
      var bad = Object.keys(want).filter(function (k) { return want[k] !== undefined && got[k] !== want[k]; })
        .map(function (k) { return k + ': ожидали ' + want[k] + ', стало ' + got[k]; });
      tr('— проверка «' + name + '»: idx=' + got.idx + ' слоёв=' + got.layers + (bad.length ? ' ✘' : '') + ' записи: ' + ents());
      rec(name, !bad.length, bad.join('; '));
    }
    function ents() { try { return navigation.entries().map(function (en, i) { var s = null; try { s = en.getState(); } catch (x) { } var hs = String(en.url || '').split('#')[1]; return i + ':' + (s && s.mxu ? 'M' : (s ? 'W' : '-')) + (hs ? '#' + hs.slice(0, 14) : ''); }).join(' '); } catch (x) { return ''; } }
    function sysBack() { tr('— sysBack: idx=' + navIdx() + ' слоёв=' + layers.length); try { ownBack(); } catch (e) { } }
    function nx(d) { return base.idx == null ? undefined : base.idx + d; }
    var steps = [];
    steps.push(function () {
      closeAll(); return wait(500).then(function () { base = snap(); rec('Старт: нет открытых экранов и слоёв', base.layers === 0 && base.dom === 0, JSON.stringify(base)); });
    });
    SCREENS.forEach(function (k) {
      steps.push(function () {
        try { open(k); } catch (e) { rec(k + ': ошибка открытия', false, String(e && e.message || e)); return; }
        return wait(450).then(function () {
          check(k + ': экран открыт', snap(), { layers: base.layers + 1, dom: base.dom + 1, idx: nx(1) });
          sysBack(); return wait(600);
        }).then(function () { check(k + ': «Назад» закрыл ровно его', snap(), { layers: base.layers, dom: base.dom, idx: nx(0) }); });
      });
    });
    steps.push(function () {
      open('more'); open('themes');
      return wait(450).then(function () {
        check('Два экрана подряд: одна страховочная запись на оба', snap(), { layers: base.layers + 2, dom: base.dom + 2, idx: nx(1) });
        sysBack(); return wait(600);
      }).then(function () {
        check('«Назад» №1 закрыл только верхний', snap(), { layers: base.layers + 1, dom: base.dom + 1, idx: nx(1) });
        sysBack(); return wait(600);
      }).then(function () { check('«Назад» №2 закрыл нижний, история на базе', snap(), { layers: base.layers, dom: base.dom, idx: nx(0) }); });
    });
    steps.push(function () {
      open('about'); open('more');
      return wait(450).then(function () { sysBack(); return wait(60); }).then(function () { sysBack(); return wait(800); })
        .then(function () { check('Два быстрых «Назад» подряд (60 мс): всё закрыто, глубже не ушли', snap(), { layers: base.layers, dom: base.dom, idx: nx(0) }); });
    });
    steps.push(function () {
      open('about');
      return wait(450).then(function () { showMenu([{ icon: 'info', text: 'Тест', run: function () { } }]); return wait(150); })
        .then(function () {
          check('Меню открыто поверх экрана', snap(), { layers: base.layers + 2, menu: 1 });
          sysBack(); return wait(500);
        }).then(function () {
          check('«Назад» закрыл МЕНЮ, а не экран под ним', snap(), { layers: base.layers + 1, dom: base.dom + 1, menu: 0 });
          sysBack(); return wait(600);
        }).then(function () { check('Следующий «Назад» закрыл экран', snap(), { layers: base.layers, dom: base.dom, menu: 0, idx: nx(0) }); });
    });
    steps.push(function () {
      showUpdatePrompt({ tag: 'test', url: '#' });
      return wait(300).then(function () {
        check('Окно «новая версия» — слой «Назад»', snap(), { layers: base.layers + 1, ovl: 1, idx: nx(1) });
        sysBack(); return wait(500);
      }).then(function () { check('«Назад» закрыл окно «новая версия»', snap(), { layers: base.layers, ovl: 0, idx: nx(0) }); });
    });
    steps.push(function () {
      apkBegin();
      return wait(300).then(function () {
        check('Окно прогресса загрузки — слой «Назад»', snap(), { layers: base.layers + 1, ovl: 1, idx: nx(1) });
        sysBack(); return wait(500);
      }).then(function () { check('«Назад» скрыл окно прогресса', snap(), { layers: base.layers, ovl: 0, idx: nx(0) }); });
    });
    steps.push(function () {
      appOverlay('about:blank');
      return wait(300).then(function () {
        check('Оверлей мини-приложения — слой «Назад»', snap(), { layers: base.layers + 1, ovl: 1, idx: nx(1) });
        sysBack(); return wait(500);
      }).then(function () { check('«Назад» закрыл оверлей мини-приложения', snap(), { layers: base.layers, ovl: 0, idx: nx(0) }); });
    });
    return steps.reduce(function (p, f) { return p.then(f); }, Promise.resolve())
      .catch(function (e) { rec('Проверка прервана', false, String(e && e.message || e)); })
      .then(function () { closeAll(); return wait(400); })
      .then(function () {
        navSelfTest.running = false;
        restore.forEach(function (f) { try { f(); } catch (e) { } }); window.__mxNavTrace = null;
        var okN = res.filter(function (r) { return r.ok; }).length;
        var text = 'Проверка навигации: ' + okN + '/' + res.length + ' ок (Navigation API: ' + (navIdx() == null ? 'нет' : 'есть') + ')\n' +
          res.map(function (r) { return (r.ok ? '✔ ' : '✘ ') + r.name + (r.note ? ' — ' + r.note : ''); }).join('\n');
        text += '\n\nТрасса истории (кто и когда её трогал):\n' + trace.join('\n');
        try { console.log(text); } catch (e) { }
        var pg = page({ title: 'Проверка навигации' });
        pg.body.appendChild(card.apply(null, res.map(function (r) { return row({ icon: 'info', title: (r.ok ? '✔ ' : '✘ ') + r.name, sub: r.note || '' }); })));
        pg.body.appendChild(card(row({ icon: 'link', title: 'Скопировать отчёт', chev: 1, onclick: function () { copy(text, 'Отчёт'); } })));
        toast(okN + '/' + res.length + ' проверок пройдено');
      });
  }
  window.__mxNavSelfTest = navSelfTest;
  /* ------------------------------------------------------------ запись навигации «вживую»
     Включаем, закрываем экран отладки и воспроизводим то, что ломается (выбор сообщений → «Назад», любой переход). Через secs секунд (или повторным
     нажатием) открывается отчёт: каждый pushState/back/go, события navigate (со стеком вызова), popstate и — на каждом шаге — внутреннее состояние
     Web K (стек элементов навигации и очередь ignoreNextNavigations из appNavigationController). Отчёт копируется целиком. */
  function navRecord(secs) {
    if (navRecord.running) { if (navRecord.stop) navRecord.stop(); return; }
    navRecord.running = true; secs = secs || 60;
    var trace = [], t00 = Date.now(), restore = [], wk = null, badge = null, timer = null;
    function tr(s) { if (trace.length < 500) trace.push('+' + (Date.now() - t00) + ' ' + s); }
    function who() { try { return (new Error().stack || '').split('\n').slice(3, 8).map(function (x) { return x.trim().replace(/\(?https?:\/\/[^\/]+\//, '(').slice(0, 90); }).join(' < '); } catch (e) { return '?'; } }
    function wks() { try { return wk ? 'WebK[стек=' + wk.navigations.map(function (x) { return x.type + (x.removed ? '(удалён)' : ''); }).join(',') + '; ignore=' + wk.ignoreNextNavigations.join(',') + '; popping=' + wk.popping + '; busy=' + wk.modificationBusy + ']' : 'WebK[недоступен]'; } catch (e) { return ''; } }
    function mxs() { return 'mx[слоёв=' + layers.length + '; sent=' + sent + '; skipPop=' + (skipPop !== null) + '; idx=' + navIdx() + ']'; }
    function ents() { try { return navigation.entries().map(function (en, i) { var st = null; try { st = en.getState(); } catch (x) { } var hs = String(en.url || '').split('#')[1]; return i + ':' + (st ? 'W' : '-') + (hs ? '#' + hs.slice(0, 10) : ''); }).join(' '); } catch (x) { return ''; } }
    window.__mxNavTrace = function (s) { tr(s + ' | ' + wks()); };
    ['pushState', 'replaceState', 'back', 'go'].forEach(function (m) { var o = history[m]; history[m] = function () { tr('history.' + m + '(' + [].slice.call(arguments).filter(function (a) { return typeof a === 'number'; }).join() + ') ← ' + who()); return o.apply(history, arguments); }; restore.push(function () { history[m] = o; }); });
    try { if (window.navigation && navigation.addEventListener) { var nvF = function (e) { var st = e.navigationType !== 'traverse' ? ' ЧЕРЕЗ ' + who() : ''; tr('navigate ' + e.navigationType + ' → idx ' + (e.destination && e.destination.index) + (e.userInitiated ? ' (польз.)' : '') + ' | ' + mxs() + ' ' + wks() + st); }; navigation.addEventListener('navigate', nvF); restore.push(function () { navigation.removeEventListener('navigate', nvF); }); } } catch (e) { }
    try { import('./appNavigationController-XRmhFmts.js').then(function (m) { wk = m.n; tr('контроллер Web K подключён | ' + wks()); }).catch(function (e) { tr('нет доступа к контроллеру Web K: ' + (e && e.message || e)); }); } catch (e) { tr('import() недоступен'); }
    tr('запись началась | ' + mxs() + ' записи: ' + ents());
    function finish() {
      if (!navRecord.running) return;
      navRecord.running = false; navRecord.stop = null; clearTimeout(timer);
      tr('запись закончена | ' + mxs() + ' ' + wks() + ' записи: ' + ents());
      restore.forEach(function (f) { try { f(); } catch (e) { } }); window.__mxNavTrace = null;
      if (badge && badge.parentNode) badge.parentNode.removeChild(badge);
      var text = 'Запись навигации (' + Math.round((Date.now() - t00) / 1000) + ' с)\n' + trace.join('\n');
      try { console.log(text); } catch (e) { }
      var pg = page({ title: 'Запись навигации' });
      pg.body.appendChild(card(
        row({ icon: 'info', title: 'Записано событий: ' + trace.length, sub: 'Нажмите «Скопировать отчёт» и пришлите его целиком' }),
        row({ icon: 'link', title: 'Скопировать отчёт', chev: 1, onclick: function () { copy(text, 'Отчёт'); } })));
    }
    navRecord.stop = finish; timer = setTimeout(finish, secs * 1000);
    badge = h('div', { style: 'position:fixed;top:calc(env(safe-area-inset-top,0px) + 6px);right:8px;z-index:2147483000;background:#e53935;color:#fff;font:600 12px system-ui;padding:3px 8px;border-radius:10px;pointer-events:none;opacity:.9' }, '● запись навигации');
    document.body.appendChild(badge);
    closeAll();   /* экран отладки закрываем: его слой «Назад» исказил бы то, что записываем */
    toast('Идёт запись навигации ' + secs + ' с — воспроизведите проблему');
  }
  window.__mxNavRecord = navRecord;
  /* Выбор нескольких сообщений: стрелка «←» в шапке чата (.topbar .sidebar-close-button, со значком непрочитанных) в Web K всегда закрывает чат
     и не смотрит на выделение. В выделении она должна его снять — как системная «Назад», которая снимает его через элемент навигации выделения
     (appNavigationController). Поэтому при включённом выделении (.chat-input.is-selecting) нажатие перехватываем и делаем history.back():
     Web K выталкивает элемент выделения и вызывает cancelSelection. Один жест даёт несколько событий — реагируем не чаще раза в 600 мс. */
  (function () {
    var last = 0;
    var STARTS = { pointerdown: 1, touchstart: 1, mousedown: 1 };   /* начало жеста: только не пускаем к Web K (его обработчик на touch срабатывает по touchend) */
    function onBackBtn(e) {
      try {
        var t = e.target, b = t && t.closest && t.closest('.topbar .sidebar-close-button');
        if (!b || !document.querySelector('.chat-input.is-selecting')) return;
        e.preventDefault(); e.stopImmediatePropagation();
        if (STARTS[e.type]) return;
        if (Date.now() - last > 600) { last = Date.now(); history.back(); }
      } catch (x) { }
    }
    ['pointerdown', 'pointerup', 'touchstart', 'touchend', 'mousedown', 'mouseup', 'click'].forEach(function (n) { document.addEventListener(n, onBackBtn, true); });
  })();
  /* ------------------------------------------------------------ уведомление о новой версии (как showUpdatePrompt в roblox-studio-web)
     Сервер (/api/update-check) сравнивает versionCode установленного APK с последним stable-релизом на GitHub; hot-релизы не в счёт.
     Показываем один раз за сессию; «Позже» просто закрывает окно, при следующем запуске приложения напомним снова. */
  /* Прогресс скачивания APK: Kotlin (ApkUpdater) раз в 0,5 с вызывает window.__mxApkProgress({s, done, total, reason}).
     «Скрыть» / «Назад» прячут окно, загрузка продолжается (видна в шторке); «Отмена» её отменяет. */
  var apkUi = null;
  function apkMb(n) { return (n / 1048576).toFixed(1); }
  function apkUiClose() {
    if (!apkUi) return;
    var u = apkUi; apkUi = null; clearTimeout(u.t);
    if (u.L) { var x = u.L; u.L = null; layerRelease(x); }
    u.dim.remove();
  }
  function apkBegin() {
    apkUiClose();
    var bar = h('div', { style: 'height:100%;width:0;border-radius:4px;background:var(--primary-color,#3390ec);transition:width .3s' });
    var msg = h('div', { style: 'margin-top:10px;font-size:14px;opacity:.85' }, 'Подключаемся…');
    var btns = h('div', { class: 'mxu-btns', style: 'margin:16px 0 0' });
    var dim = h('div', { id: 'mx-apk', style: 'position:fixed;inset:0;z-index:2147483000;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;padding:24px' },
      h('div', { style: 'width:min(92vw,360px);box-sizing:border-box;border-radius:20px;background:var(--surface-color,#212121);color:var(--primary-text-color,#fff);padding:20px;box-shadow:0 10px 40px rgba(0,0,0,.5)' },
        h('div', { style: 'font-size:18px;font-weight:600' }, 'Скачиваем обновление'),
        h('div', { style: 'margin-top:14px;height:8px;border-radius:4px;background:rgba(128,128,128,.3);overflow:hidden' }, bar),
        msg, btns));
    var u = { dim: dim, bar: bar, msg: msg, btns: btns, L: null, t: 0 };
    u.setButtons = function (list) { btns.innerHTML = ''; list.forEach(function (b) { btns.appendChild(btn(b[0], b[1], b[2])); }); };
    u.setButtons([['Отмена', 'ghost', function () { try { window.AndroidApkInstaller.cancel(); } catch (e) { } apkUiClose(); }], ['Скрыть', 'ghost', apkUiClose]]);
    apkUi = u;
    document.body.appendChild(dim);
    u.L = layerPush(function () { u.L = null; if (apkUi === u) { apkUi = null; clearTimeout(u.t); dim.remove(); } }, false);
  }
  window.__mxApkProgress = function (d) {
    var u = apkUi; if (!u || !d) return;
    if (d.s === 'perm' || d.s === 'cancel') { apkUiClose(); return; }
    var total = d.total > 0 ? d.total : 0, pct = total ? Math.min(100, Math.round(d.done * 100 / total)) : 0;
    u.bar.style.width = (d.s === 'ok' ? 100 : pct) + '%';
    if (d.s === 'run') u.msg.textContent = total ? apkMb(d.done) + ' из ' + apkMb(total) + ' МБ · ' + pct + '%' : (d.done > 0 ? apkMb(d.done) + ' МБ' : 'Подключаемся…');
    else if (d.s === 'pause') u.msg.textContent = 'Ждём сеть…' + (total ? ' ' + pct + '%' : '');
    else if (d.s === 'ok') { u.msg.textContent = 'Загрузка завершена. Открываем установщик…'; u.setButtons([]); u.t = setTimeout(apkUiClose, 2500); }
    else if (d.s === 'fail') { u.msg.textContent = 'Не удалось скачать обновление (код ' + d.reason + ')'; u.setButtons([['Закрыть', '', apkUiClose]]); }
  };
  function showUpdatePrompt(rel) {
    if (document.getElementById('mx-upd')) return;
    var label = rel.versionName ? 'v' + rel.versionName : rel.tag;
    var L = null;
    function close() { if (L) { var x = L; L = null; layerRelease(x); } dim.remove(); }
    function go() { close(); window.open(rel.url, '_blank', 'noopener'); }
    var canInstall = !!(window.AndroidApkInstaller && window.AndroidApkInstaller.install && rel.apkUrl);
    function install() {
      close(); apkBegin();
      try { window.AndroidApkInstaller.install(rel.apkUrl, rel.apkName || ''); } catch (e) { apkUiClose(); window.open(rel.url, '_blank', 'noopener'); }
    }
    var btnRow = h('div', { class: 'mxu-btns', style: 'margin:16px 0 0' });
    (canInstall ? [btn('Установить', '', install), btn('Релиз', 'ghost', go), btn('Позже', 'ghost', close)] : [btn('Перейти', '', go), btn('Позже', 'ghost', close)])
      .forEach(function (b) { btnRow.appendChild(b); });
    var dim = h('div', { id: 'mx-upd', style: 'position:fixed;inset:0;z-index:2147483000;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;padding:24px' },
      h('div', { style: 'width:min(92vw,360px);box-sizing:border-box;border-radius:20px;background:var(--surface-color,#212121);color:var(--primary-text-color,#fff);padding:20px;box-shadow:0 10px 40px rgba(0,0,0,.5)' },
        h('div', { style: 'font-size:18px;font-weight:600' }, '🚀 Вышла новая версия'),
        h('div', { style: 'margin-top:10px;font-size:14px;line-height:1.45;opacity:.85' }, 'Вышла версия ' + label + '. Обновите приложение, чтобы получить новые функции и исправления.'),
        btnRow));
    dim.addEventListener('click', function (e) { if (e.target === dim) close(); });
    document.body.appendChild(dim);
    L = layerPush(function () { L = null; dim.remove(); }, false);   /* системная «Назад» закрывает окно, а не уходит глубже по истории Web K */
  }
  function checkUpdate() {
    try { if (sessionStorage.getItem('mx_upd_shown')) return; } catch (e) { }
    jget('/api/update-check').then(function (d) {
      if (!d || !d.available || !d.latest) return;
      try { sessionStorage.setItem('mx_upd_shown', '1'); } catch (e) { }
      showUpdatePrompt(d.latest);
    }, function () { /* нет сети — молча: обновление не критично */ });
  }
  setTimeout(checkUpdate, 6000);
  /* Замеры запуска: смотрите строки «[start]» в отладочной консоли (Дополнительно → Отладка → «Кнопка отладочной консоли») вместе со строками «start:» / «sync:» воркера */
  (function () {
    try { console.log('[start] mx-ui загружен через', Math.round(performance.now()), 'мс от начала навигации'); } catch (e) { }
    var mo = new MutationObserver(function () {
      if (!document.querySelector('#column-left .chatlist-chat')) return;
      mo.disconnect();
      try { console.log('[start] первый чат в списке через', Math.round(performance.now()), 'мс от начала навигации'); } catch (e) { }
    });
    mo.observe(document.documentElement, { childList: true, subtree: true });
    setTimeout(function () { mo.disconnect(); }, 120000);
  })();
  ensureCalls().catch(function () { });   /* входящие звонки нужны, даже если профиль не открывали */
  /* ------------------------------------------------------------ мост мини-приложений MAX (по Komet: lib/frontend/screens/webapp/web_app_bridge.dart)
     Web K сам понимает события в стиле Telegram (web_app_ready, device/secure storage, biometry …). Здесь — то, что у MAX по-своему:
     телефон (op 106), «поделиться», ссылки max.ru, скачивание, тактильный отклик, launch_context, viewport, NFC.
     Всё, что отдаёт данные наружу или открывает что-то на устройстве, выполняется ТОЛЬКО после подтверждения пользователя
     (вместо «жеста» из Komet — мы не видим касаний внутри чужого iframe). Имена WebAppXxx из Komet приводятся к web_app_xxx;
     ответ уходит под тем же именем события, что и запрос. Не подтверждено живым мини-приложением: формат сообщений iframe→родитель. */
  var WA = (function () {
    /* slug'и кодов ошибок — как _methodSlugs в Komet; для всего остального — unsupported_method */
    var SLUG = { request_phone: 'request_phone', open_max_link: 'open_max_link', share: 'web_app_share', max_share: 'web_app_max_share', download_file: 'download_file',
      open_code_reader: 'open_code_reader', change_screen_brightness: 'change_screen_brightness', nfc_emulate_nfc_tag: 'nfc_emulate_nfc_tag',
      nfc_open_system_settings: 'nfc_open_system_settings', verify_mobile_id: 'verify_mobile_id', get_launch_context: 'launch_context', get_viewport_size: 'get_viewport_size',
      device_storage_save_key: 'device_storage_save_key', device_storage_get_key: 'device_storage_get_key', device_storage_clear: 'device_storage_clear',
      secure_storage_save_key: 'secure_storage_save_key', secure_storage_get_key: 'secure_storage_get_key', secure_storage_clear: 'secure_storage_clear' };
    var SILENT = { WebAppReady: 1, WebAppStat: 1, WebAppUrlInterceptor: 1, WebAppBackButtonPressed: 1 };
    var deny = {};

    function isAppFrame(src) {
      if (!src || src === window) return false;
      var fr = document.getElementsByTagName('iframe');
      for (var i = 0; i < fr.length; i++) { try { if (fr[i].contentWindow === src) return true; } catch (e) { } }
      return false;
    }
    function frameEl(src) {
      var fr = document.getElementsByTagName('iframe');
      for (var i = 0; i < fr.length; i++) { try { if (fr[i].contentWindow === src) return fr[i]; } catch (e) { } }
      return null;
    }
    function parse(d) {
      var m = d;
      if (typeof d === 'string') { try { m = JSON.parse(d); } catch (e) { return null; } }
      if (!m || typeof m !== 'object') return null;
      var type = m.eventType || m.method || m.name || m.event;
      if (typeof type !== 'string') return null;
      var data = m.eventData !== undefined ? m.eventData : (m.data !== undefined ? m.data : m.payload);
      if (typeof data === 'string') { try { data = JSON.parse(data); } catch (e) { data = {}; } }
      if (!data || typeof data !== 'object') data = {};
      return { type: type, data: data };
    }
    function norm(t) {
      if (/^WebApp[A-Z]/.test(t)) return 'web_app_' + t.slice(6).replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
      return t;
    }
    function slug(n) { return SLUG[n.replace(/^web_app_/, '')] || 'unsupported_method'; }
    function rid(d) { return d.requestId != null ? String(d.requestId) : undefined; }
    function reply(src, type, data) {
      try { src.postMessage(JSON.stringify({ eventType: type, eventData: data || {} }), '*'); } catch (e) { }
    }
    function ok(src, type, d, status) { var o = { status: status }; if (rid(d)) o.requestId = rid(d); reply(src, type, o); }
    function fail(src, type, n, d, reason) {
      var id = rid(d); if (!id) return;
      reply(src, type, { requestId: id, error: { code: 'client.' + slug(n) + '.' + reason } });
    }
    function ask(kind, text) {
      var now = Date.now();
      if (deny[kind] && now - deny[kind] < 10000) return false;   /* после отказа не засыпаем окнами подтверждения */
      var yes = false; try { yes = confirm(text); } catch (e) { }
      if (!yes) deny[kind] = now;
      return yes;
    }
    function cut(t, n) { t = String(t == null ? '' : t); return t.length > n ? t.slice(0, n) + '…' : t; }
    function safeUrl(u) {
      u = String(u || '').trim();
      if (u.charAt(0) === '/') u = 'https://max.ru' + u;
      try { var x = new URL(u); return (x.protocol === 'https:' || x.protocol === 'http:') ? x.href : null; } catch (e) { return null; }
    }
    function hostOf(u) { try { return new URL(u).host; } catch (e) { return ''; } }
    function shareText(d) {
      var parts = [];
      if (d.text != null && String(d.text) !== '') parts.push(String(d.text));
      if (d.link != null && String(d.link) !== '') parts.push(String(d.link));
      return parts.length ? parts.join('\n') : null;
    }
    /* Ссылка из мини-приложения: в APK — встроенный браузер (сайт остаётся внутри приложения, возврат externalCallback=1 перехватывается),
       в обычном браузере — новая вкладка. */
    function openInApp(u) {
      try { if (window.AndroidInAppBrowser && window.AndroidInAppBrowser.open) { window.AndroidInAppBrowser.open(u); return; } } catch (e) { }
      window.open(u, '_blank', 'noopener');
    }
    /* https://max.ru/<имя>?startapp[=параметр] → {name, link, startApp}; служебные маршруты (:auth, :share …) и прочие ссылки — null.
       Как MaxLink._parseContent в Komet, но «?startapp» без значения тоже считаем ссылкой на приложение (так её присылает «Цифровой ID»). */
    function maxWebAppLink(u) {
      var x; try { x = new URL(u); } catch (e) { return null; }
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
      Promise.all([jpost('/api/link-info', { link: wa.link }), rpc('entryApps')]).then(function (r) {
        var li = r[0] || {}, me = r[1] || {}, bot = li.contactId;
        if (!bot && li.chatId && li.chatType === 'DIALOG' && me.self) { try { bot = Number(BigInt(li.chatId) ^ BigInt(me.self)); } catch (e) { } }
        if (!bot) throw new Error('приложение не найдено');
        var extra = { startParam: wa.startApp };
        if (me.self) { try { extra.chatId = Number(BigInt(me.self) ^ BigInt(bot)); } catch (e) { } }
        return launchMini(bot, wa.name, extra);
      }).catch(function (e) { toast('«' + wa.name + '»: ' + (e && e.message || e)); });
    }
    function vib(p) { try { if (navigator.vibrate) navigator.vibrate(p); } catch (e) { } }

    var H = {
      /* номер телефона → op 106 (после подтверждения) */
      web_app_request_phone: function (src, type, n, d) {
        var bot = src && src.__botId > 0 ? src.__botId : currentPeer();   /* нативное окно знает своего бота, iframe — по открытому чату */
        if (bot == null || bot <= 0) return fail(src, type, n, d, 'request_error');
        if (!ask('phone', 'Передать номер телефона?\n\nМини-приложение получит ваш номер телефона.')) return fail(src, type, n, d, 'user_refused_provide_phone_number');
        jpost('/api/web-app-phone', { botId: bot }).then(function (r) {
          var o = { phone: r.phone, hash: r.hash, authDate: r.authDate }; if (rid(d)) o.requestId = rid(d);
          reply(src, type, o);
        }, function () { fail(src, type, n, d, 'request_error'); });
      },
      /* ссылка max.ru / внешняя */
      web_app_open_max_link: function (src, type, n, d) {
        var u = safeUrl(d.url || d.path_full);
        if (!u) return;
        var wa = maxWebAppLink(u);
        if (wa) {   /* max.ru/<бот>?startapp — это приложение бота: открываем его у себя, а не страницу на сайте */
          if (!ask('link', 'Мини-приложение хочет открыть приложение «' + wa.name + '».\n\nОткрыть?')) return;
          openMaxWebApp(wa);
          return;
        }
        if (!ask('link', 'Мини-приложение хочет открыть ссылку:\n\n' + cut(u, 200) + '\n\nОткрыть?')) return;
        openInApp(u);
      },
      /* поделиться текстом */
      web_app_share: function (src, type, n, d) { share(src, type, n, d, false); },
      web_app_max_share: function (src, type, n, d) { share(src, type, n, d, true); },
      /* скачать файл */
      web_app_download_file: function (src, type, n, d) {
        var u = safeUrl(d.url);
        if (!u || u.indexOf('https:') !== 0) return fail(src, type, n, d, 'invalid_request');
        var name = String(d.file_name || d.fileName || '') || ('webapp_' + Date.now());
        if (!ask('download', 'Мини-приложение хочет скачать файл «' + cut(name, 80) + '» с ' + hostOf(u) + '.\n\nСкачать?')) return ok(src, type, d, 'cancelled');
        var a = document.createElement('a'); a.href = u; a.download = name; a.target = '_blank'; a.rel = 'noopener';
        document.body.appendChild(a); a.click(); a.remove();
        ok(src, type, d, 'success');
      },
      /* тактильный отклик (данных наружу не отдаёт — без подтверждения) */
      web_app_haptic_feedback_impact: function (src, type, n, d) {
        var s = String(d.impactStyle || ''); vib(s === 'heavy' || s === 'rigid' ? 35 : s === 'medium' ? 20 : 10); ok(src, type, d, 'impactOccured');
      },
      web_app_haptic_feedback_notification: function (src, type, n, d) {
        vib(d.notificationType === 'error' ? [40, 40, 40] : [15, 40, 15]); ok(src, type, d, 'notificationOccured');
      },
      web_app_haptic_feedback_selection_change: function (src, type, n, d) { vib(8); ok(src, type, d, 'selectionChanged'); },
      /* справочные ответы */
      web_app_get_launch_context: function (src, type, n, d) { var o = { entryPoint: 'web_app' }; if (rid(d)) o.requestId = rid(d); reply(src, type, o); },
      web_app_get_viewport_size: function (src, type, n, d) {
        var el = frameEl(src), o = { height: Math.round(el ? el.clientHeight : window.innerHeight), width: Math.round(el ? el.clientWidth : window.innerWidth), isStateStable: true };
        if (rid(d)) o.requestId = rid(d); reply(src, type, o);
      },
      web_app_setup_screen_capture_behavior: function (src, type, n, d) { var o = { isScreenCaptureEnabled: d.isScreenCaptureEnabled === true }; if (rid(d)) o.requestId = rid(d); reply(src, type, o); },
      web_app_nfc_get_info: function (src, type, n, d) { var o = { available: false, enabled: false }; if (rid(d)) o.requestId = rid(d); reply(src, type, o); }
    };
    H.web_app_open_link = H.web_app_open_max_link;   /* у Web K open_link молча не работает (пустой web_app_allowed_protocols) */
    ['web_app_change_screen_brightness', 'web_app_nfc_emulate_nfc_tag', 'web_app_nfc_open_system_settings', 'web_app_open_code_reader', 'web_app_verify_mobile_id'].forEach(function (k) {
      H[k] = function (src, type, n, d) { fail(src, type, n, d, 'not_supported'); };
    });

    function share(src, type, n, d, toChat) {
      var txt = shareText(d);
      if (!txt) return fail(src, type, n, d, 'invalid_request');
      var q = 'Мини-приложение хочет поделиться:\n\n«' + cut(txt, 300) + '»\n\n' + (toChat ? 'Скопировать текст, чтобы отправить его в нужный чат?' : 'Открыть меню «Поделиться»?');
      if (!ask('share', q)) return ok(src, type, d, 'cancelled');
      if (toChat) {   /* в Komet тут выбор чата и отправка; в Web K выбора чата из этого кода нет — отдаём текст через буфер */
        copy(txt, 'Текст'); return ok(src, type, d, 'cancelled');
      }
      var done = function () { ok(src, type, d, 'shared'); };
      if (navigator.share) {
        navigator.share({ text: txt }).then(done, function (e) {
          if (e && e.name === 'AbortError') return ok(src, type, d, 'cancelled');
          copy(txt, 'Текст'); done();
        });
      } else { copy(txt, 'Текст'); done(); }
    }

    function onMessage(ev) {
      if (ev.__mxWa || !isAppFrame(ev.source)) return;
      var m = parse(ev.data); if (!m) return;
      var n = norm(m.type), h = H[n];
      if (h) {
        ev.stopImmediatePropagation();   /* у Web K для этих имён другая (Telegram) семантика */
        try { h(ev.source, m.type, n, m.data); } catch (e) { fail(ev.source, m.type, n, m.data, 'request_error'); }
        return;
      }
      /* незнакомое имя в стиле Komet (WebAppXxx): Web K его не понимает — отвечаем ошибкой, как Komet */
      if (/^WebApp[A-Z]/.test(m.type) && !SILENT[m.type]) fail(ev.source, m.type, n, m.data, 'unsupported_method');
    }
    /* Нативное окно мини-приложения (MiniAppWindow.kt): WebViewHandler.postEvent приходит сюда; ответы идут через AndroidMiniAppWin.deliver. */
    /* Хранилища мини-приложений (WebApp{Device,Secure}Storage{SaveKey,GetKey,Clear}) — только для нативного окна: в iframe Web K у этих имён
       своя (Telegram) семантика. Как в Komet: localStorage на бота, лимит ключей 512 (device) / 128 (secure), null = удалить. */
    var HN = {};
    function waStore(src, backend) {
      var k = 'mx_wa_' + backend + '_' + (src.__botId || 0), o = {};
      try { o = JSON.parse(localStorage.getItem(k) || '{}') || {}; } catch (e) { }
      return { o: o, save: function () { try { localStorage.setItem(k, JSON.stringify(o)); return true; } catch (e) { return false; } } };
    }
    ['device', 'secure'].forEach(function (be) {
      var limit = be === 'secure' ? 128 : 512;
      HN['web_app_' + be + '_storage_save_key'] = function (src, type, n, d) {
        var key = d.key != null ? String(d.key) : '';
        if (!key) return fail(src, type, n, d, 'invalid_request');
        var st = waStore(src, be);
        if (d.value == null) { delete st.o[key]; st.save(); return ok(src, type, d, 'removed'); }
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
        var o = { key: key, value: st.o[key] }; if (rid(d)) o.requestId = rid(d); reply(src, type, o);
      };
      HN['web_app_' + be + '_storage_clear'] = function (src, type, n, d) {
        var st = waStore(src, be); st.o = {}; try { localStorage.removeItem('mx_wa_' + be + '_' + (src.__botId || 0)); } catch (e) { }
        ok(src, type, d, 'cleared');
      };
    });
    window.__mxWinEvent = function (winId, name, raw, botId) {
      var d = {}; try { d = JSON.parse(raw || '{}') || {}; } catch (e) { }
      var src = {
        __botId: botId,
        postMessage: function (json) {
          try { var m = JSON.parse(json); window.AndroidMiniAppWin.deliver(winId, m.eventType, JSON.stringify(m.eventData || {})); } catch (e) { }
        }
      };
      var n = norm(name), h = H[n] || HN[n];
      try {
        if (h) h(src, name, n, d);
        else if (/^WebApp[A-Z]/.test(name) && !SILENT[name]) fail(src, name, n, d, 'unsupported_method');
      } catch (e) { fail(src, name, n, d, 'request_error'); }
    };
    window.__mxAppLink = maxWebAppLink; window.__mxOpenMaxApp = openMaxWebApp;   /* для перехвата ссылок max.ru/<бот>?startapp в чате (см. выше) */
    window.addEventListener('message', onMessage, true);
    return { norm: norm, parse: parse, handlers: H };
  })();
  /* Возврат из внешнего сценария (Цифровой ID и т.п.): APK перехватывает переход на адрес с externalCallback=1 (как web_app_screen.dart в Komet)
     и вызывает эту функцию. Дальше: opcode 105 -> opcode 160 -> окно мини-приложения перезагружается новым адресом. */
  /* «Сферум» и «Цифровой ID» — мини-приложения; их id приходят в конфиге входа (воркер: __mxNoteConfig), как в Komet (fetchSferum / fetchDigitalId) */
  function launchMini(id, title, extra) {   /* id → web-app-init → нативное окно (APK, как в Komet) или iframe-оверлей */
    var body = { botId: id };
    if (extra) { if (extra.startParam) body.startParam = extra.startParam; if (extra.chatId) body.chatId = extra.chatId; }
    return jpost('/api/web-app-init', body).then(function (r) {
      if (!r || !r.url) throw new Error('сервер не вернул адрес приложения');
      if (window.AndroidMiniAppWin && window.AndroidMiniAppWin.open) { window.AndroidMiniAppWin.open(r.url, title, Number(id) || 0); return; }
      miniHost(r.url);
      appOverlay(r.url);
    });
  }
  function entryIconName(icon) {   /* https://st.max.ru/icons/sferum_with_padding.png → «sferum with padding» */
    var n = String(icon || '').split('?')[0].split('/').pop().replace(/\.[a-z0-9]+$/i, '').replace(/[_-]+/g, ' ').trim();
    return n || 'без названия';
  }
  var DIGITAL_BOT = 632;   /* «Стикеры в MAX»: диалог 32375211 = id владельца 32375763 XOR 632 (скриншот владельца), start_param digitalid */
  function openEntryApp(key, title) {
    toast('Открываем «' + title + '»…');
    var KEY = 'mx_entry_apps';
    rpc('entryApps').then(function (e) {
      var saved = {}; try { saved = JSON.parse(localStorage.getItem(KEY) || '{}') || {}; } catch (x) { }
      var cur = {}; if (e && e.sferum) cur.sferum = e.sferum; if (e && e.digital) cur.digital = e.digital;
      if (cur.sferum || cur.digital) { try { localStorage.setItem(KEY, JSON.stringify(Object.assign(saved, cur))); } catch (x) { } }   /* запоминаем: после перезапуска воркера конфиг приходит не сразу */
      var id = cur[key] || saved[key], extra = null;
      if (!id && key === 'digital') {
        /* баннера «Цифровой ID» в конфиге нет — запускаем так, как бот «Стикеры в MAX» по кнопке «Подключить Цифровой ID»:
           web-app-init(бот 632, startParam 'digitalid', chatId = диалог с этим ботом = ваш id XOR 632) */
        id = DIGITAL_BOT; extra = { startParam: 'digitalid' };
        try { if (e && e.self) extra.chatId = Number(BigInt(e.self) ^ BigInt(DIGITAL_BOT)); } catch (x) { }
      }
      if (!id) throw new Error(e && e.banners
        ? 'в конфиге аккаунта нет такого приложения. «Другие сервисы» покажут всё, что пришло'
        : 'конфиг ещё не получен, переподключитесь и попробуйте снова');
      return launchMini(id, title, extra);
    }).catch(function (e) { toast(title + ': ' + (e && e.message || e)); });
  }
  function appOverlay(url) {
    var old = document.getElementById('mx-wa-overlay'); if (old) old.remove();
    var box = document.createElement('div'), L = null; box.id = 'mx-wa-overlay';
    function close() { if (L) { var q = L; L = null; layerRelease(q); } box.remove(); }
    box.style.cssText = 'position:fixed;inset:0;z-index:2147483000;background:#0f1216;display:flex;flex-direction:column';
    var bar = document.createElement('div'); bar.style.cssText = 'display:flex;justify-content:flex-end;gap:8px;padding:8px';
    var x = document.createElement('button'); x.textContent = 'Закрыть';
    x.style.cssText = 'padding:8px 14px;border:0;border-radius:10px;background:#3a4452;color:#fff;font-size:14px';
    x.onclick = close;
    var out = document.createElement('button'); out.textContent = 'Снаружи'; out.style.cssText = x.style.cssText;
    out.onclick = function () { window.open(url, '_blank', 'noopener'); };
    var f = document.createElement('iframe'); f.src = url; f.style.cssText = 'flex:1;border:0;width:100%'; f.setAttribute('allow', 'clipboard-write');
    bar.appendChild(out); bar.appendChild(x); box.appendChild(bar); box.appendChild(f); document.body.appendChild(box);
    L = layerPush(function () { L = null; box.remove(); }, false);
  }
  window.__mxExternalCallback = function (url) {
    var ok = false; try { ok = new URL(url).searchParams.get('externalCallback') === '1'; } catch (e) { }
    if (!ok) return;
    toast('Завершаем вход…');
    jpost('/api/external-callback', { url: url }).then(function (r) {
      if (!r || !r.url) throw new Error('сервер не вернул адрес');
      try { if (window.AndroidMiniAppWin && window.AndroidMiniAppWin.isOpen && window.AndroidMiniAppWin.isOpen()) { window.AndroidMiniAppWin.reload(r.url); return; } } catch (e) { }
      var fr = document.getElementsByTagName('iframe'), target = null;
      for (var i = 0; i < fr.length; i++) {
        var h = ''; try { h = new URL(fr[i].src).hostname; } catch (e) { }
        if (h && h !== '127.0.0.1' && h !== 'localhost') target = fr[i];   /* окно мини-приложения (не наш legacy-iframe) */
      }
      if (target) target.src = r.url; else appOverlay(r.url);
    }, function (e) { toast('Не удалось завершить вход: ' + (e && e.message || e)); });
  };
  window.__mxUi = { open: open, closeAll: closeAll, rpc: rpc, screens: S };
})();
