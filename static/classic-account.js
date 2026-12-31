// ============ АКТИВНЫЕ СЕССИИ (opcode 96/97) ============
// (состояние _sessions объявлено выше, у остальных ранних глобальных переменных)

function loadSessions() {
    send(96, {});
}

function handleSessionsListResponse(payload) {
    _sessions = payload && Array.isArray(payload.sessions) ? payload.sessions : [];
    if (settingsMenu.pages.sessions) settingsMenu.refreshPage('sessions');
}

function terminateOtherSessions() {
    if (!confirm('Завершить все остальные сессии? На других устройствах потребуется вход заново.')) return;
    send(97, {});
}

function renderSessionsPage() {
    if (!_sessions.length) {
        return `<div style="padding:12px 0;color:#888;font-size:13px;">Загрузка сессий…</div>`;
    }
    const rows = _sessions
        .map(
            (s) => `
        <div style="padding:10px 0;border-bottom:1px solid var(--tg-border,#eee);">
            <div style="font-weight:600;font-size:14px;">${escapeHtml(s.client || 'Неизвестное устройство')} ${s.current ? '<span style="color:var(--tg-blue);font-size:11px;">(это устройство)</span>' : ''}</div>
            <div style="font-size:12px;color:#888;margin-top:2px;">${escapeHtml(s.location || '')}</div>
            <div style="font-size:11px;color:#aaa;margin-top:2px;">${s.time ? new Date(s.time).toLocaleString('ru-RU') : ''}</div>
            ${s.info ? `<div style="font-size:11px;color:#aaa;">${escapeHtml(s.info)}</div>` : ''}
        </div>
    `
        )
        .join('');
    return `
        <div style="padding:4px 0;">${rows}</div>
        <button class="settings-menu-item danger" style="width:auto;padding:8px 14px;margin-top:12px;" onclick="terminateOtherSessions()">🚪 Завершить все остальные сессии</button>
    `;
}

// ============ ПРИГЛАСИТЬ ДРУЗЕЙ ============
// Официальный MAX генерирует персональную реферальную ссылку через
// сервер — у нас нет доступа к этому опкоду/эндпоинту (не встречался
// в трафике), поэтому просто делимся общей ссылкой на MAX через
// системный шаринг/буфер обмена — честно, без придуманного бэкенда.
async function shareInviteLink() {
    const text = 'Неофициальный клиент MAX — maxclient: https://github.com/suscersal/maxclient';
    if (navigator.share) {
        try {
            await navigator.share({ text, url: 'https://github.com/suscersal/maxclient' });
            return;
        } catch (e) {
            /* отменено пользователем — молчим */
        }
    }
    try {
        await navigator.clipboard.writeText(text);
        log('📋 Ссылка скопирована в буфер обмена', 'success');
    } catch (e) {
        log('❌ Не удалось скопировать ссылку', 'error');
    }
}

function renderInviteFriendsPage() {
    return `
        <div style="padding:12px 0;">
            <div style="font-size:13px;color:#888;margin-bottom:12px;">
                Поделиться ссылкой на репозиторий maxclient на GitHub.
            </div>
            <button class="settings-menu-item" style="width:auto;padding:8px 14px;" onclick="shareInviteLink()">📤 Поделиться ссылкой</button>
        </div>
    `;
}

// ============ УВЕДОМЛЕНИЯ ============
// Push-переключатель (Web Push) был раньше в "Устройство" — здесь ему
// самое место, как в официальном MAX. Плюс локальная (клиентская)
// настройка "показывать текст сообщения" — влияет на уведомления,
// которые показываются самой открытой вкладкой (см. код создания
// `new Notification(...)` в обработчике входящих сообщений);
// НЕ влияет на push, пришедший через Service Worker при закрытой
// вкладке — тот текст формирует sw.js/сервер, отдельная история.
function getNotifPreviewEnabled() {
    try {
        return localStorage.getItem('maxclient_notif_preview') !== '0';
    } catch (e) {
        return true;
    }
}
function setNotifPreviewEnabled(v) {
    try {
        localStorage.setItem('maxclient_notif_preview', v ? '1' : '0');
    } catch (e) {}
    settingsMenu.refreshPage('notifications');
}

// ============ ИСПОЛЬЗОВАНИЕ ПАМЯТИ (кэш медиа) ============
// Фото/превью видео/стикеры кэшируются через Cache Storage API
// (см. cachedObjectUrl/getMediaCache) — переживает перезагрузку
// страницы, повторное открытие того же фото не качает его заново.
// ЧЕСТНО про видео: сам видеопоток НЕ кладётся в этот кэш (только
// постер-превью) — <video src="/video?url=..."> идёт напрямую через
// нативный HTTP-запрос браузера, а не через fetch()+Cache Storage,
// класть его в Cache Storage вручную (с учётом Range-запросов на
// перемотку) — отдельная, куда более хрупкая задача. Повторные
// проигрывания в течение часа частично покрывает обычный HTTP-кэш
// браузера (Cache-Control на /video проксе), но это не то же самое,
// что персистентный кэш фото.
async function getMediaCacheSizeBytes() {
    const cache = await getMediaCache();
    if (!cache) return 0;
    const keys = await cache.keys();
    let total = 0;
    for (const req of keys) {
        try {
            const resp = await cache.match(req);
            const blob = await resp.blob();
            total += blob.size;
        } catch (e) {
            /* пропускаем повреждённую запись */
        }
    }
    return total;
}

function formatBytes(bytes) {
    if (!bytes) return '0 МБ';
    if (bytes >= 1024 * 1024 * 1024) return (bytes / (1024 * 1024 * 1024)).toFixed(2) + ' ГБ';
    if (bytes >= 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + ' МБ';
    return (bytes / 1024).toFixed(0) + ' КБ';
}

async function clearMediaCache() {
    if (
        !confirm(
            'Очистить кэш фото и превью видео? Сами сообщения не удаляются — при следующем открытии медиа скачается заново.'
        )
    )
        return;
    try {
        await caches.delete(MEDIA_CACHE_NAME);
        log('🧹 Кэш медиа очищен', 'success');
    } catch (e) {
        log('❌ Не удалось очистить кэш: ' + e.message, 'error');
    }
    settingsMenu.refreshPage('storage');
}

function renderStoragePage() {
    // Размер считается асинхронно — сначала показываем плейсхолдер,
    // потом подставляем в DOM напрямую (страница уже отрисована).
    getMediaCacheSizeBytes().then((bytes) => {
        const el = document.getElementById('mediaCacheSizeLabel');
        if (el) el.textContent = formatBytes(bytes);
    });
    return `
        <div style="padding:4px 0;">
            <div class="settings-row" style="justify-content:space-between;">
                <span style="font-size:14px;">Кэш фото и превью видео</span>
                <span id="mediaCacheSizeLabel" style="color:#888;font-size:13px;">Подсчёт…</span>
            </div>
            <button class="settings-menu-item" style="width:auto;padding:10px 16px;margin-top:10px;background:var(--tg-blue);color:#fff;border-radius:10px;" onclick="clearMediaCache()">
                🧹 Очистить кэш
            </button>
            <div style="font-size:12px;color:#888;margin-top:10px;line-height:1.5;">
                Все фото и превью останутся на сервере MAX — при необходимости их можно будет загрузить снова.
                <br><br>
                Сам видеопоток (не превью) в этот кэш не попадает — воспроизведение видео идёт отдельным
                запросом мимо этого кэша, его повторная загрузка частично сокращается обычным
                HTTP-кэшем браузера в течение часа.
            </div>
        </div>
    `;
}

function renderNotificationsPage() {
    const pushPerm = 'Notification' in window ? Notification.permission : 'unsupported';
    const pushLabel =
        pushPerm === 'granted'
            ? '🔔 Уведомления включены'
            : pushPerm === 'denied'
              ? '🔕 Уведомления заблокированы (разрешить в настройках браузера)'
              : '🔔 Включить push-уведомления';
    const previewOn = getNotifPreviewEnabled();
    return `
        <div style="padding:4px 0;">
            <div class="settings-row" style="flex-direction:column;align-items:stretch;gap:6px;">
                <label style="font-size:13px;font-weight:600;">Push-уведомления о новых сообщениях</label>
                <div style="font-size:12px;color:#888;margin-bottom:4px;">
                    Работает без Firebase — стандартный Web Push через bridge.py.<br>
                    Требует HTTPS и установки <code>pip install pywebpush</code> на сервере.
                </div>
                <button class="settings-menu-item" style="width:auto;padding:8px 14px;"
                    onclick="requestPushPermission()" ${pushPerm === 'denied' ? 'disabled' : ''}>
                    ${pushLabel}
                </button>
                ${
                    pushPerm === 'granted'
                        ? `
                <button class="settings-menu-item" style="width:auto;padding:6px 12px;font-size:12px;margin-top:4px;" onclick="fetch('/api/push/test',{method:'POST'}).then(()=>log('🔔 Тестовое уведомление отправлено','success'))">
                    Отправить тестовое уведомление
                </button>`
                        : ''
                }
            </div>

            <div class="settings-row" style="justify-content:space-between;margin-top:10px;">
                <div>
                    <div style="font-size:13px;font-weight:600;">Показывать текст сообщения</div>
                    <div style="font-size:11px;color:#888;">Иначе в уведомлении будет просто "Новое сообщение". Действует только пока вкладка открыта в фоне.</div>
                </div>
                <div class="toggle-switch ${previewOn ? 'active' : ''}" onclick="setNotifPreviewEnabled(${previewOn ? 'false' : 'true'})">
                    <div class="toggle-knob"></div>
                </div>
            </div>
        </div>
    `;
}

// ============ БЕЗОПАСНОСТЬ ============
// Честная страница-заглушка: полноценной настройки 2FA (включение/
// выключение/смена) в протоколе нет ни у нас, ни в Komet — есть
// только проверка пароля В МОМЕНТ входа, если 2FA уже включена
// с другого клиента. Показывать здесь фейковые переключатели не стал —
// вместо этого честно объясняю, что доступно, и веду к "Устройства"
// как к реальному способу проконтролировать чужие сессии.
function renderSecurityPage() {
    return `
        <div style="padding:12px 0;">
            <div style="font-weight:600;margin-bottom:8px;">Двухфакторная аутентификация</div>
            <div id="tfaBox" style="font-size:14px;line-height:1.5;">Загрузка…</div>
            <div style="font-size:13px;color:#888;line-height:1.5;margin-top:16px;">
                Посмотреть и завершить чужие активные входы можно в разделе «Устройства».
            </div>
            <button class="settings-menu-item" style="width:auto;padding:8px 14px;margin-top:12px;" onclick="settingsMenu.showPage('sessions')">${icon('laptop', 15)} Перейти в «Устройства»</button>
        </div>
    `;
}

// ============ 2FA (формат: Komet two_factor_module.dart) ============
//   112 {type:0} -> {trackId}                  создать трек
//   104 {trackId} -> {password:{enabled,email,hint}}  статус
//   113 {trackId, password}                    проверить ТЕКУЩИЙ пароль (ответ с error = неверный)
//   107 {trackId, password}                    валидировать новый пароль
//   108 {trackId, hint}                        подсказка
//   109 {trackId, email} / 110 {trackId, verifyCode}   email для восстановления
//   111 {expectedCapabilities, trackId, password, hint?}  применить
//       включить: [0, 3 если подсказка, 4 если email]; сменить: [1, 3?]; отключить: [5] + remove2fa:true
// Пароли уходят только в запрос и нигде не сохраняются и не логируются.
function tfaErr(res, fallback) {
    const p = (res && res.payload) || {};
    return (p && (p.localizedMessage || p.message)) || fallback;
}

async function tfaNewTrack() {
    const res = await apiCall(112, { type: 0 });
    const id = res.ok && res.payload && res.payload.trackId;
    if (!id) throw new Error(tfaErr(res, 'Не удалось начать операцию'));
    return id;
}

async function tfaInit() {
    const box = document.getElementById('tfaBox');
    if (!box) return;
    box.textContent = 'Загрузка…';
    try {
        const trackId = await tfaNewTrack();
        const res = await apiCall(104, { trackId });
        if (!res.ok) throw new Error(tfaErr(res, 'Не удалось получить статус'));
        const pw = (res.payload && res.payload.password) || {};
        const enabled = !!pw.enabled;
        let html = enabled
            ? `<div>Включена${pw.email ? ' · email: ' + escapeHtml(pw.email) : ''}${pw.hint ? '<br>Подсказка: ' + escapeHtml(pw.hint) : ''}</div>
               <div style="margin-top:10px;display:flex;gap:8px;flex-wrap:wrap;">
                 <button class="settings-menu-item" style="width:auto;padding:8px 14px;" onclick="tfaChangeWizard()">Сменить пароль</button>
                 <button class="settings-menu-item danger" style="width:auto;padding:8px 14px;" onclick="tfaRemoveWizard()">Отключить</button>
               </div>`
            : `<div>Выключена</div>
               <div style="margin-top:10px;"><button class="settings-menu-item" style="width:auto;padding:8px 14px;" onclick="tfaEnableWizard()">Включить</button></div>`;
        box.innerHTML = html;
    } catch (e) {
        box.innerHTML =
            '<div>' +
            escapeHtml(e.message || 'Ошибка') +
            '</div><div style="margin-top:10px;"><button class="settings-menu-item" style="width:auto;padding:8px 14px;" onclick="tfaInit()">Повторить</button></div>';
    }
}

function tfaForm(title, fieldsHtml, submitLabel, onSubmit, extraHtml) {
    const back = mxModal(
        `<h4>${escapeHtml(title)}</h4><div id="tfaFormBody">${fieldsHtml}</div><div id="tfaFormErr" style="color:#d33;font-size:13px;min-height:16px;margin-top:4px;"></div><div class="mx-row">${extraHtml || ''}<button type="button" class="mx-btn" id="tfaCancel">Отмена</button><button type="button" class="mx-btn primary" id="tfaOk">${escapeHtml(submitLabel)}</button></div>`
    );
    const errEl = back.querySelector('#tfaFormErr');
    const okBtn = back.querySelector('#tfaOk');
    const val = (id) => {
        const el = back.querySelector('#' + id);
        return el ? el.value : '';
    };
    back.querySelector('#tfaCancel').onclick = () => back.remove();
    const run = async () => {
        errEl.textContent = '';
        okBtn.disabled = true;
        try {
            await onSubmit(val, back);
        } catch (e) {
            errEl.textContent = e.message || 'Ошибка';
        } finally {
            okBtn.disabled = false;
        }
    };
    okBtn.onclick = run;
    back.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            run();
        }
    });
    const first = back.querySelector('input');
    if (first) first.focus();
    return back;
}

const tfaPw = (id, ph) =>
    `<input type="password" id="${id}" placeholder="${ph}" autocomplete="new-password">`;

async function tfaCheckCurrent(trackId, password) {
    const res = await apiCall(113, { trackId, password });
    if (!res.ok) throw new Error(tfaErr(res, 'Не удалось проверить пароль'));
    if (res.payload && res.payload.error) throw new Error('Неверный пароль');
}

async function tfaValidateNew(trackId, password, hint) {
    let res = await apiCall(107, { trackId, password });
    if (!res.ok) throw new Error(tfaErr(res, 'Пароль не подходит'));
    if (hint) {
        res = await apiCall(108, { trackId, hint });
        if (!res.ok) throw new Error(tfaErr(res, 'Подсказка не подходит'));
    }
}

async function tfaEnableWizard() {
    let trackId;
    try {
        trackId = await tfaNewTrack();
    } catch (e) {
        mxToast(e.message);
        return;
    }
    let state = { password: '', hint: '' };
    let back = tfaForm(
        'Включить 2FA',
        tfaPw('tfaP1', 'Пароль') +
            tfaPw('tfaP2', 'Повторите пароль') +
            '<input type="text" id="tfaH" placeholder="Подсказка (необязательно)" maxlength="100">',
        'Далее',
        async (val, m) => {
            const p1 = val('tfaP1'),
                p2 = val('tfaP2'),
                h = val('tfaH').trim();
            if (!p1) throw new Error('Введите пароль');
            if (p1 !== p2) throw new Error('Пароли не совпадают');
            await tfaValidateNew(trackId, p1, h);
            state = { password: p1, hint: h };
            m.remove();
            tfaEnableEmailStep(trackId, state);
        }
    );
}

function tfaEnableEmailStep(trackId, state) {
    tfaForm(
        'Почта для восстановления',
        '<input type="text" id="tfaE" placeholder="Адрес почты" autocomplete="email">',
        'Отправить код',
        async (val, m) => {
            const email = val('tfaE').trim();
            if (!email) throw new Error('Введите email');
            const res = await apiCall(109, { trackId, email });
            if (!res.ok) throw new Error(tfaErr(res, 'Не удалось отправить код'));
            m.remove();
            tfaEnableCodeStep(trackId, state);
        },
        '<button type="button" class="mx-btn" id="tfaSkip">Пропустить</button>'
    ).querySelector('#tfaSkip').onclick = async function () {
        this.closest('.mx-modal-back').remove();
        try {
            await tfaEnableFinish(trackId, state, false);
        } catch (e) {
            mxToast(e.message);
        }
    };
}

function tfaEnableCodeStep(trackId, state) {
    tfaForm(
        'Код из письма',
        '<input type="text" id="tfaC" placeholder="Код" inputmode="numeric" autocomplete="one-time-code">',
        'Подтвердить',
        async (val, m) => {
            const code = val('tfaC').trim();
            if (!code) throw new Error('Введите код');
            const res = await apiCall(110, { trackId, verifyCode: code });
            if (!res.ok) throw new Error(tfaErr(res, 'Неверный код'));
            await tfaEnableFinish(trackId, state, true);
            m.remove();
        }
    );
}

async function tfaEnableFinish(trackId, state, withEmail) {
    const payload = {
        expectedCapabilities: [0].concat(state.hint ? [3] : [], withEmail ? [4] : []),
        trackId,
        password: state.password,
    };
    if (state.hint) payload.hint = state.hint;
    const res = await apiCall(111, payload);
    state.password = '';
    if (!res.ok) throw new Error(tfaErr(res, 'Не удалось включить 2FA'));
    mxToast('Двухфакторная аутентификация включена');
    tfaInit();
}

function tfaChangeWizard() {
    tfaForm(
        'Сменить пароль',
        tfaPw('tfaCur', 'Текущий пароль') +
            tfaPw('tfaN1', 'Новый пароль') +
            tfaPw('tfaN2', 'Повторите новый пароль') +
            '<input type="text" id="tfaH" placeholder="Подсказка (необязательно)" maxlength="100">',
        'Сменить',
        async (val, m) => {
            const cur = val('tfaCur'),
                n1 = val('tfaN1'),
                n2 = val('tfaN2'),
                h = val('tfaH').trim();
            if (!cur || !n1) throw new Error('Заполните пароли');
            if (n1 !== n2) throw new Error('Новые пароли не совпадают');
            const trackId = await tfaNewTrack();
            await tfaCheckCurrent(trackId, cur);
            await tfaValidateNew(trackId, n1, h);
            const payload = { expectedCapabilities: [1].concat(h ? [3] : []), trackId, password: n1 };
            if (h) payload.hint = h;
            const res = await apiCall(111, payload);
            if (!res.ok) throw new Error(tfaErr(res, 'Не удалось сменить пароль'));
            m.remove();
            mxToast('Пароль изменён');
            tfaInit();
        }
    );
}

function tfaRemoveWizard() {
    tfaForm(
        'Отключить 2FA',
        '<div style="font-size:14px;margin-bottom:6px;">Введите текущий пароль, чтобы отключить двухфакторную аутентификацию.</div>' +
            tfaPw('tfaCur', 'Текущий пароль'),
        'Отключить',
        async (val, m) => {
            const cur = val('tfaCur');
            if (!cur) throw new Error('Введите пароль');
            const trackId = await tfaNewTrack();
            await tfaCheckCurrent(trackId, cur);
            const res = await apiCall(111, { expectedCapabilities: [5], trackId, remove2fa: true });
            if (!res.ok) throw new Error(tfaErr(res, 'Не удалось отключить 2FA'));
            m.remove();
            mxToast('Двухфакторная аутентификация отключена');
            tfaInit();
        }
    );
}

// ============ ЯЗЫК ПРИЛОЖЕНИЯ ============
function renderLanguagePage() {
    return '<div style="padding:12px 0">Язык интерфейса — русский.</div>';
}

// ── Выбор интерфейса: классический (по умолчанию) / новый на базе Telegram Web K (бета) ──
// Выбор хранит сервер в cookie mx_ui через /?setui=tg|classic (см. bridge.py index()).
function switchUiMode(mode) {
    const top = window.top || window;
    const acc = new URLSearchParams(top.location.search).get('account');
    top.location.href =
        '/?setui=' + encodeURIComponent(mode) + (acc ? '&account=' + encodeURIComponent(acc) : '');
}

function renderUiModePage() {
    const cur = (document.cookie.match(/(?:^|;\s*)mx_ui=(tg|classic)/) || [])[1] || 'classic';
    const row = (mode, title, sub) => `
        <button type="button" class="settings-menu-item" style="width:100%;margin:6px 0;${cur === mode ? 'outline:2px solid #4E9DE0;' : ''}"
            onclick="switchUiMode('${mode}')">
            <span class="label">${title}${cur === mode ? ' ✓' : ''}<small>${sub}</small></span>
        </button>`;
    return `
        <div style="padding:12px 0;">
            <div class="settings-empty" style="text-align:left;line-height:1.5;margin-bottom:12px;">
                Новый интерфейс на базе Telegram Web K пока в разработке и может работать
                нестабильно. Пока он не стабилизируется, основной — классический.
                Выбор запоминается на этом устройстве.
            </div>
            ${row('classic', 'Классический', 'Стабильный, всё работает')}
            ${row('tg', 'Новый (Telegram, бета)', 'Может быть неполным; вернуться можно из меню ☰')}
        </div>`;
}

function renderChats(payload) {
    if (payload.profile?.contact?.id != null) {
        selfId = payload.profile.contact.id;
        queueMicrotask(() => checkScheduled?.());
    }
    contactsById = {};
    // Стоп-лист "уже запрашивали" (см. fetchMissingContactInfo /
    // ensureStoryOwnersContactsLoaded) должен сбрасываться ВМЕСТЕ с
    // contactsById — иначе если ресинк после реконнекта (обрыв
    // WS/бэкграунд вкладки на телефоне) вернул неполный список
    // контактов, пропавшие имена так и остаются "Контакт #id"
    // навсегда: contactsById[id] снова пуст, но requestedContactIds
    // всё ещё считает, что запрос по этому id уже был, и повторный
    // фетч ниже (fetchMissingContactInfo) их тихо пропускает.
    requestedContactIds.clear();
    (payload.contacts || []).forEach((c) => {
        contactsById[c.id] = c;
    });
    if (payload.presence) {
        Object.entries(payload.presence).forEach(([uid, p]) => {
            presenceById[uid] = { online: p?.status === 1, seen: p?.seen || 0 };
        });
        schedulePresenceSave();
    }
    // Вторичный ключ (chat.id) обязателен: при равном/нулевом
    // lastEventTime (например, у чатов без сообщений) Array.sort
    // стабильна относительно ВХОДНОГО порядка массива, а он у нас не
    // постоянный — Object.values(chatsById) отдаёт числовые id не в
    // порядке вставки, а по возрастанию номера (особенность JS).
    // Без явного тайбрейка это приводило к тому, что такие чаты
    // "перескакивали" местами между перерисовками (initial sync vs.
    // повторный renderChats после подгрузки avatars.json и т.п.).
    const chats = sortChatsForDisplay((payload.chats || []).slice());
    chatsById = {};
    chats.forEach((chat) => {
        chatsById[chat.id] = chat;
    });
    chatsSortedCache = chats;
    renderChatsList();
    settingsMenu.refreshPage('account');
    log(`📋 Загружено ${chats.length} чатов`, 'success');
    if (currentChatId != null && !document.getElementById('chatDetailSection').classList.contains('hidden')) {
        updateBotWebAppButton(chatsById[currentChatId]);
    }
    fetchMissingContactInfo();
    if (!isOfflineCacheMode) {
        cacheChatsToDisk();
    }
}

// Строит DOM-элемент строки чата (вынесено из renderChats, чтобы
// переиспользовать при отрисовке отфильтрованного списка).
function buildChatItemEl(chat) {
    const name = chatDisplayName(chat);
    const preview = chatPreview(chat);
    const time = chat.lastEventTime ? new Date(chat.lastEventTime).toLocaleDateString() : '';
    const unread = chat.newMessages ? `<div class="unread">${chat.newMessages}</div>` : '';
    const avatarUrl = chatAvatarUrl(chat);
    const initial = getInitials(name);
    let avatarHtml;
    let avatarBg = '';
    if (avatarUrl) {
        avatarHtml = `<img src="${avatarUrl}" alt="" loading="lazy" onerror="handleAvatarError(this)">`;
    } else {
        avatarHtml = initial;
        avatarBg = `background:${avatarGradient(chat.id)};`;
    }
    const otherId = chat.type === 'DIALOG' ? otherParticipantId(chat) : null;
    const isOnline = otherId != null && presenceById[otherId]?.online && !isBotChat(chat);
    const onlineDot = isOnline ? '<span class="online-dot"></span>' : '';
    const pinned = isChatPinned(chat.id);
    const pinIcon = pinned
        ? '<span class="chat-pin-icon" title="Закреплён">' + icon('pin', 13) + '</span>'
        : '';
    const muted = (chat.dontDisturbUntil || 0) !== 0;

    const el = document.createElement('div');
    el.className = 'chat-item-wrap';
    el.dataset.chatId = chat.id;
    // Свайп влево открывает панель действий (закрепить/заглушить/
    // удалить) — как в Telegram. Только реальные, уже подключённые
    // действия (togglePinChat/toggleChatMuteAction/deleteChatAction) —
    // архивирования нет ни у нас, ни подтверждённого способа его
    // сделать, кнопку под него рисовать не стал.
    el.innerHTML = `
        <div class="chat-item-actions">
            <button class="chat-swipe-btn pin" onclick="event.stopPropagation();togglePinChat(${chat.id});closeSwipedChatItem(this);">${icon('pin', 15)} ${pinned ? 'Открепить' : 'Закрепить'}</button>
            <button class="chat-swipe-btn mute" onclick="event.stopPropagation();toggleChatMuteAction(${chat.id});closeSwipedChatItem(this);">${muted ? icon('bell', 15) + ' Вкл.' : icon('bellOff', 15) + ' Выкл.'}</button>
            <button class="chat-swipe-btn delete" onclick="event.stopPropagation();deleteChatAction(${chat.id});">${icon('trash', 15)} Удалить</button>
        </div>
        <div class="chat-item" style="position:relative;">
            <div class="chat-avatar" data-initials="${initial}" data-avatar-seed="${chat.id}" style="position:relative;${avatarBg}">${avatarHtml}${onlineDot}</div>
            <div class="chat-info">
                <div class="chat-name">${name}</div>
                <div class="chat-preview">${escapeHtml(preview)}</div>
            </div>
            <div class="chat-meta">
                <span style="display:flex;align-items:center;gap:3px;">${pinIcon}${time}</span>
                ${unread}
            </div>
        </div>
    `;
    const row = el.querySelector('.chat-item');
    row.dataset.chatId = chat.id;

    let startX = 0,
        startY = 0,
        dx = 0,
        swiping = false,
        isOpen = false;
    const OPEN_WIDTH = 78 * 3; // 3 кнопки по ~78px

    function setOpen(open) {
        isOpen = open;
        row.style.transform = open ? `translateX(-${OPEN_WIDTH}px)` : '';
    }

    row.addEventListener(
        'touchstart',
        (e) => {
            const t = e.touches[0];
            startX = t.clientX;
            startY = t.clientY;
            dx = 0;
            swiping = false;
        },
        { passive: true }
    );

    row.addEventListener(
        'touchmove',
        (e) => {
            const t = e.touches[0];
            const moveX = t.clientX - startX;
            const moveY = t.clientY - startY;
            if (!swiping) {
                if (Math.abs(moveX) < 10 && Math.abs(moveY) < 10) return;
                // Различаем свайп от вертикальной прокрутки списка
                if (Math.abs(moveY) > Math.abs(moveX)) return;
                swiping = true;
            }
            dx = Math.min(0, Math.max(-OPEN_WIDTH - 20, (isOpen ? -OPEN_WIDTH : 0) + moveX));
            row.style.transition = 'none';
            row.style.transform = `translateX(${dx}px)`;
        },
        { passive: true }
    );

    row.addEventListener('touchend', () => {
        row.style.transition = '';
        if (!swiping) return;
        setOpen(dx <= -OPEN_WIDTH / 2);
    });

    row.onclick = () => {
        if (isOpen) {
            setOpen(false);
            return;
        }
        openChat(chat.id);
    };

    // Долгое нажатие (или ПКМ на десктопе) — то же меню закрепления,
    // как альтернатива свайпу (для мыши на десктопе свайпа нет).
    let chatLongPressTimer = null;
    row.addEventListener(
        'touchstart',
        (e) => {
            const t = e.touches[0];
            chatLongPressTimer = setTimeout(() => showChatPinMenu(chat.id, t.clientX, t.clientY), 450);
        },
        { passive: true }
    );
    row.addEventListener('touchend', () => clearTimeout(chatLongPressTimer));
    row.addEventListener('touchmove', () => clearTimeout(chatLongPressTimer));
    row.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        showChatPinMenu(chat.id, e.clientX, e.clientY);
    });
    return el;
}

// Закрывает свайпнутую строку чата после нажатия на одну из кнопок
// панели действий (кроме "Удалить" — тот чат и так исчезнет из списка).
function closeSwipedChatItem(btn) {
    const row = btn.closest('.chat-item-wrap')?.querySelector('.chat-item');
    if (row) row.style.transform = '';
}

// Маленькое контекстное меню чата в списке — пока только закрепление
// (самая частая функция, которой не хватало); остальные действия
// (заглушить/удалить) уже доступны через полноэкранный профиль чата.
function showChatPinMenu(chatId, x, y) {
    closeChatPinMenu();
    const pinned = isChatPinned(chatId);
    const menu = document.createElement('div');
    menu.id = 'chatPinMenu';
    menu.style.cssText = `position:fixed;left:${Math.min(x, window.innerWidth - 180)}px;top:${Math.min(y, window.innerHeight - 60)}px;
        background:var(--tg-panel,#fff);border-radius:10px;box-shadow:0 4px 16px rgba(0,0,0,.25);
        z-index:9999;overflow:hidden;min-width:170px;`;
    menu.innerHTML = `
        <button onclick="togglePinChat(${chatId});closeChatPinMenu();"
            style="display:flex;align-items:center;gap:8px;width:100%;padding:11px 16px;border:none;background:none;
            text-align:left;font-size:14px;color:var(--tg-text,#222);cursor:pointer;">
            ${icon('pin', 15)} ${pinned ? 'Открепить' : 'Закрепить'}
        </button>
    `;
    document.body.appendChild(menu);
    setTimeout(() => {
        document.addEventListener('click', closeChatPinMenu, { once: true });
    }, 0);
}

function closeChatPinMenu() {
    const menu = document.getElementById('chatPinMenu');
    if (menu) menu.remove();
}
