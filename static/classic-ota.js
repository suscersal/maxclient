// Уведомление о скачанном hotpatch: он применяется только при новом запуске процесса.
// Подключается в классическом UI и в /tg/; имя classic-* само попадает в APK и OTA.
(function () {
    if (window.top !== window || window.__mxOtaNotice) return;
    window.__mxOtaNotice = true;
    let shown = false;

    function button(text, onClick) {
        const b = document.createElement('button');
        b.textContent = text;
        b.style.cssText = 'border:0;border-radius:8px;padding:8px 12px;font:inherit;cursor:pointer;';
        b.onclick = onClick;
        return b;
    }

    function show(version) {
        shown = true;
        const bar = document.createElement('div');
        bar.style.cssText =
            'position:fixed;left:12px;right:12px;bottom:80px;z-index:2147483000;display:flex;gap:8px;' +
            'align-items:center;padding:12px;border-radius:12px;background:#222;color:#fff;' +
            'font:14px sans-serif;box-shadow:0 4px 16px rgba(0,0,0,.4);';
        const text = document.createElement('span');
        text.style.flex = '1';
        text.textContent = 'Обновление ' + version + ' скачано. Закройте приложение и откройте снова.';
        const close = button('Закрыть', () => {
            fetch('/api/ota/restart', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: '{}',
            }).catch(() => {});
        });
        bar.append(text, close, button('Позже', () => bar.remove()));
        document.body.appendChild(bar);
    }

    function check() {
        if (shown) return;
        fetch('/api/ota/status')
            .then((r) => r.json())
            .then((d) => {
                if (d.pending && !shown) show(d.pending);
            })
            .catch(() => {});
    }

    // скачивание идёт в фоне после запуска, поэтому проверяем не один раз
    setTimeout(check, 15000);
    setInterval(check, 60000);
})();
