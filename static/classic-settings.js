// ========================================
// SETTINGS MODAL — МЕНЮ СИСТЕМА
// ========================================

class SettingsMenu {
    constructor() {
        this.items = [];
        this.pages = {};
        this.currentPage = null;
        this.menuContainer = document.getElementById('settingsMenu');
        this.contentContainer = document.getElementById('settingsContent');
    }

    addItem(options) {
        this.items.push(options);
        if (options.page) {
            this.pages[options.id] = options.page;
        }
        return this;
    }

    addDivider() {
        this.items.push({ divider: true });
        return this;
    }

    render() {
        this.menuContainer.innerHTML = '';
        this.contentContainer.innerHTML = '';
        this.items.forEach((item) => {
            if (item.divider) return; // плоский список — разделителей-групп больше нет
            const btn = document.createElement('button');
            btn.className = 'settings-menu-item';
            if (item.danger) btn.classList.add('danger');
            const ic = /^[a-z][A-Za-z]*$/.test(item.icon || '') ? icon(item.icon, 18) : item.icon || '•';
            btn.innerHTML = `
                    <span class="icon" style="background:${item.color || '#8E8E93'};color:#fff;">${ic}</span>
                    <span class="label">${item.label}${item.sub ? `<small>${item.sub}</small>` : ''}</span>
                    ${item.badge ? `<span class="settings-menu-badge">${item.badge}</span>` : ''}
                    <span class="arrow">${icon('chevron', 16)}</span>
                `;
            btn.onclick = () => {
                this.showPage(item.id);
            };
            this.menuContainer.appendChild(btn);
        });
        Object.entries(this.pages).forEach(([id, pageFn]) => {
            const pageDiv = document.createElement('div');
            pageDiv.className = 'settings-content-page';
            pageDiv.id = 'page-' + id;
            pageDiv.innerHTML = pageFn();
            this.contentContainer.appendChild(pageDiv);
        });
        this.showList();
    }

    paintProfileHead() {
        const box = document.getElementById('settingsProfileHead');
        if (!box) return;
        const profile = (typeof currentProfilePayload !== 'undefined' && currentProfilePayload) || {};
        let first = '',
            last = '';
        if (Array.isArray(profile.names)) {
            const rec = profile.names.find((n) => n.type === 'ONEME' || n.type === 'CUSTOM');
            if (rec) {
                first = rec.firstName || rec.name || '';
                last = rec.lastName || '';
            }
        }
        const name = (first + ' ' + last).trim();
        const phone = profile.phone ? '+' + String(profile.phone).replace(/[^\d]/g, '') : '';
        const av = profile.baseUrl
            ? `<img src="${escapeHtml('/img?url=' + encodeURIComponent(profile.baseUrl))}" alt="" onerror="this.remove()">`
            : escapeHtml((name || '?').charAt(0).toUpperCase());
        box.innerHTML = `<div class="sm-avatar">${av}</div>
                    <div class="sm-name">${escapeHtml(name || 'Профиль')}</div>
                    ${phone ? `<div class="sm-sub">${escapeHtml(phone)}</div>` : ''}`;
    }

    showList() {
        stopPyLogPoll();
        const modal = document.querySelector('#settingsModal .settings-modal');
        if (modal) modal.classList.remove('in-page');
        document.querySelectorAll('.settings-content-page').forEach((el) => el.classList.remove('active'));
        this.currentPage = null;
        const title = document.getElementById('settingsTitle');
        if (title) title.textContent = 'Настройки';
        this.paintProfileHead();
        const sc = document.getElementById('settingsScroll');
        // Возвращаемся к тому месту списка, где были до открытия
        // страницы, а не всегда наверх — раньше scrollTop сбрасывался
        // безусловно при каждом showList().
        if (sc) sc.scrollTop = this._listScrollTop || 0;
    }

    showPage(id) {
        const sc0 = document.getElementById('settingsScroll');
        if (sc0 && this.currentPage == null) this._listScrollTop = sc0.scrollTop;
        document.querySelectorAll('.settings-content-page').forEach((el) => {
            el.classList.remove('active');
        });
        const page = document.getElementById('page-' + id);
        if (page) {
            page.classList.add('active');
        }
        this.currentPage = id;
        const modal = document.querySelector('#settingsModal .settings-modal');
        if (modal) modal.classList.add('in-page');
        const item = this.items.find((it) => it.id === id);
        const title = document.getElementById('settingsTitle');
        if (title && item) title.textContent = String(item.label).replace(/<[^>]*>/g, '');
        const sc = document.getElementById('settingsScroll');
        if (sc) sc.scrollTop = 0; // страница раздела всегда открывается сверху — это ок, список это отдельная позиция
        if (id === 'sessions') loadSessions();
        if (id === 'security') tfaInit();
        if (id === 'storage') settingsMenu.refreshPage('storage');
        if (id === 'debugDump') mountDebugLogPanel();
    }

    refreshPage(id) {
        const pageFn = this.pages[id];
        if (!pageFn) return;
        const pageDiv = document.getElementById('page-' + id);
        if (pageDiv) {
            pageDiv.innerHTML = pageFn();
            if (id === 'device' && typeof loadDeviceSettings === 'function') {
                loadDeviceSettings();
            }
        }
    }

    refreshAll() {
        Object.keys(this.pages).forEach((id) => {
            this.refreshPage(id);
        });
    }
}

// ========================================
// ОСНОВНАЯ ЛОГИКА
// ========================================
let ws = null;
let isConnected = false;
let isOfflineCacheMode = false;
const messagesByChatId = {}; // chatId -> последние сообщения (не более 20), для офлайн-кэша
let offlineBannerShown = false;
let explicitOfflineErrors = 0;
let reconnectAttempts = 0;
const MAX_RECONNECT_ATTEMPTS = 10;
let reconnectTimer = null;
let pingInterval = null;
let otpToken = null;
let phoneNumber = '';
let selfId = null; // <-- ОБЪЯВЛЯЕМ selfId ЗДЕСЬ (ПЕРЕД ИСПОЛЬЗОВАНИЕМ)
let contactsById = {};
let chatsById = {};
let currentChatId = null;
let earliestMessageTime = null;
let isLoadingMore = false;
let metadataOverride = {};
let requestedContactIds = new Set();
// Состояние папок чатов и сессий вынесено сюда (а не рядом со своими
// функциями ниже по файлу), потому что SettingsMenu.render() вызывается
// рано и сразу синхронно рендерит ВСЕ зарегистрированные страницы
// настроек (включая renderSessionsPage/renderFoldersPage) — если бы
// `let _sessions`/`let _folders` были объявлены ниже того места, где
// вызывается .render(), это падало бы с "Cannot access before
// initialization" (temporal dead zone), что и происходило раньше.
let _folders = [];
let _foldersOrder = [];
let _activeFolderId = null;
let _sessions = [];
// seq'и запросов chatHistory (opcode 49), ответ на которые сейчас
// действительно ожидается — см. relay в bridge.py (_seqAck) и
// обработчик opcode 49 ниже. Без этого при быстром переключении
// между чатами опоздавший ответ на УЖЕ ЗАКРЫТЫЙ чат рендерился в
// текущий открытый (или наоборот, терялся) — у ответа сервера нет
// chatId, сопоставить можно только по seq.
const _validHistorySeqs = new Set();

// Кэш URL аватаров участников по userId, переживает перезагрузку
// страницы (localStorage). Нужен из-за того, что contact.baseUrl —
// подписанная CDN-ссылка с токеном (?r=...), который меняется при
// каждом повторном запросе профиля (opcode 32). Без стабилизации
// URL браузерный HTTP-кэш каждый раз видит «новый» адрес картинки
// и качает её заново, хотя фото не изменилось — именно это выглядело
// как «иконки не кешируются в групповых чатах».
let avatarUrlCache = {};
try {
    avatarUrlCache = JSON.parse(localStorage.getItem('maxclient_avatar_url_cache') || '{}');
} catch (e) {
    avatarUrlCache = {};
}

function persistAvatarUrlCache() {
    try {
        localStorage.setItem('maxclient_avatar_url_cache', JSON.stringify(avatarUrlCache));
    } catch (e) {
        /* квота localStorage — не критично, просто не сохранится */
    }
}
// presenceById раньше жил только в памяти — после перезагрузки
// страницы "время захода" пропадало до первого нового пуша с
// сервера (opcode 132) или до следующего снапшота presence в
// chats-payload, то есть могло быть пустым довольно долго.
// Персистентно кэшируем в localStorage (размер ограничен — это те
// же самые данные, что и так приходят с сервера, просто переживают
// перезагрузку, а не новый источник правды).
const PRESENCE_CACHE_KEY = 'maxclient_presence_cache';
const PRESENCE_CACHE_LIMIT = 1000;
let presenceById = {};
try {
    presenceById = JSON.parse(localStorage.getItem(PRESENCE_CACHE_KEY) || '{}');
    // "online" — сиюминутный факт, после перезагрузки доверять ему
    // нельзя (человек мог выйти из сети, пока вкладка была закрыта).
    // "seen" — абсолютная метка времени, ей доверять можно.
    Object.values(presenceById).forEach((p) => {
        if (p) p.online = false;
    });
} catch (e) {
    presenceById = {};
}
let _presenceSaveTimer = null;
function schedulePresenceSave() {
    clearTimeout(_presenceSaveTimer);
    _presenceSaveTimer = setTimeout(() => {
        try {
            const keys = Object.keys(presenceById);
            if (keys.length > PRESENCE_CACHE_LIMIT) {
                keys.slice(0, keys.length - PRESENCE_CACHE_LIMIT).forEach((k) => delete presenceById[k]);
            }
            localStorage.setItem(PRESENCE_CACHE_KEY, JSON.stringify(presenceById));
        } catch (e) {
            /* localStorage переполнен/недоступен — не критично, останется в памяти */
        }
    }, 500);
}

// Функция проверки авторизации — использует глобальную переменную selfId
function isAuthenticated() {
    return typeof selfId !== 'undefined' && selfId !== null && selfId !== false;
}

function getSavedAuthToken() {
    try {
        return localStorage.getItem('maxclient_auth_token') || null;
    } catch (e) {
        return null;
    }
}

// Настройка: выводить ли в debug-консоль полный дамп ответов сервера
// (opcode 19 — профиль/чаты/контакты, opcode 49 — сообщения).
// По умолчанию выключено, т.к. дамп большой и может содержать
// чувствительные данные (переписку, контакты и т.п.).
function getDebugDumpEnabled() {
    try {
        return localStorage.getItem('maxclient_debug_dump_enabled') === '1';
    } catch (e) {
        return false;
    }
}
function setDebugDumpEnabled(val) {
    try {
        localStorage.setItem('maxclient_debug_dump_enabled', val ? '1' : '0');
    } catch (e) {}
}

// Панель "📋 Лог" внизу экрана — по умолчанию видна (как и раньше),
// но теперь её можно скрыть чекбоксом в Настройки → Дебаг-дамп,
// не трогая при этом сам сбор логов функцией log() — она продолжает
// писать в #log, просто секция скрыта через CSS.
function getLogPanelEnabled() {
    try {
        const v = localStorage.getItem('maxclient_log_panel_enabled');
        return v === null ? true : v === '1'; // по умолчанию — включено
    } catch (e) {
        return true;
    }
}
function setLogPanelEnabled(val) {
    try {
        localStorage.setItem('maxclient_log_panel_enabled', val ? '1' : '0');
    } catch (e) {}
    applyLogPanelVisibility();
}
function applyLogPanelVisibility() {
    const section = document.getElementById('logSection');
    if (section) section.classList.toggle('hidden', !getLogPanelEnabled());
}

// Цвета темы, которые реально используются в CSS (--tg-*). Раньше
// страница была пустым списком «название/значение» без подсказки,
// какие имена вообще существуют — по сути неюзабельный редактор.
// Теперь при первом открытии подставляем ТЕКУЩИЕ значения (то, что
// взяла активная тема из Настройки → Оформление) как стартовые
// строки: можно менять сразу, видно что редактируешь.
const THEME_VAR_LABELS = {
    'tg-bg': 'Фон приложения',
    'tg-panel': 'Фон панелей/карточек',
    'tg-text': 'Основной текст',
    'tg-text-secondary': 'Вторичный текст',
    'tg-blue': 'Акцентный цвет (кнопки, ссылки)',
    'tg-blue-dark': 'Акцентный (тёмный оттенок)',
    'tg-blue-deep': 'Акцентный (глубокий оттенок)',
    'tg-border': 'Разделители/рамки',
    'tg-own-bubble': 'Пузырь своих сообщений',
    'tg-incoming-bubble': 'Пузырь чужих сообщений',
    'tg-own-text': 'Текст в своих сообщениях',
    'tg-own-time': 'Время в своих сообщениях',
};

function renderVarsPage() {
    let vars = loadSettingsVars();
    if (!Object.keys(vars).length) {
        const cs = getComputedStyle(document.documentElement);
        vars = {};
        Object.keys(THEME_VAR_LABELS).forEach((k) => {
            const v = cs.getPropertyValue('--' + k).trim();
            if (v) vars[k] = v;
        });
    }
    const entries = Object.entries(vars);
    let html =
        '<div style="font-size:13px;color:var(--tg-text-secondary,#888);margin-bottom:10px;">Правит цвета текущей темы напрямую — изменения применяются сразу после «Сохранить». Формат значения — как в CSS: <code>#2481cc</code> или <code>rgb(36,129,204)</code>.</div>';
    if (!entries.length) {
        html += `<div class="settings-empty">Нет переменных. Добавьте новую.</div>`;
    } else {
        entries.forEach(([k, v]) => {
            const label = THEME_VAR_LABELS[k];
            html += `
                    <div class="settings-row" style="flex-direction:column;align-items:stretch;gap:4px;">
                        ${label ? `<small style="font-size:12px;color:var(--tg-text-secondary,#888);">${escapeHtml(label)}</small>` : ''}
                        <div style="display:flex;gap:8px;">
                            <input class="setting-key" placeholder="Название" value="${escapeHtml(k)}" style="flex:1;">
                            <input class="setting-value" placeholder="Значение" value="${escapeHtml(v)}" style="flex:1;">
                            <input type="color" class="setting-color-pick" value="${escapeHtml(cssColorToHex(v))}" oninput="this.previousElementSibling.value = this.value; this.parentElement.parentElement.querySelector('.setting-value').value = this.value;" style="width:34px;padding:0;border:none;background:none;">
                        </div>
                    </div>
                `;
        });
    }
    html += `
            <div class="settings-content-footer">
                <button class="btn-add" onclick="addSettingRow()">+ переменная</button>
                <button class="btn-save" onclick="saveSettings()">Сохранить</button>
                <button class="btn-add" onclick="resetSettingsVars()">Сбросить к теме</button>
                <button class="btn-add" onclick="exportThemeVars()">Поделиться темой</button>
                <button class="btn-add" onclick="document.getElementById('themeImportInput').click()">Загрузить тему</button>
                <input type="file" id="themeImportInput" accept="application/json" style="display:none;" onchange="importThemeVars(this)">
            </div>
        `;
    return html;
}

// Экспорт/импорт — просто тот же набор --tg-* в JSON-файл, никакого
// отдельного протокола тут нет, это чисто локальная фича для обмена
// цветовой схемой между своими устройствами/друзьями.
function exportThemeVars() {
    const vars = loadSettingsVars();
    const data = Object.keys(vars).length
        ? vars
        : (() => {
              const cs = getComputedStyle(document.documentElement);
              const out = {};
              Object.keys(THEME_VAR_LABELS).forEach((k) => {
                  const v = cs.getPropertyValue('--' + k).trim();
                  if (v) out[k] = v;
              });
              return out;
          })();
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'maxclient_theme.json';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

function importThemeVars(input) {
    const file = input.files && input.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
        let data;
        try {
            data = JSON.parse(reader.result);
        } catch (e) {
            mxToast('Файл повреждён или не JSON');
            return;
        }
        if (!data || typeof data !== 'object' || Array.isArray(data)) {
            mxToast('Неверный формат файла');
            return;
        }
        const vars = {};
        Object.entries(data).forEach(([k, v]) => {
            if (typeof v === 'string') vars[k] = v;
        });
        if (!Object.keys(vars).length) {
            mxToast('В файле нет цветов');
            return;
        }
        localStorage.setItem('maxclient_settings_vars', JSON.stringify(vars));
        applySettingsVars();
        settingsMenu.refreshPage('vars');
        mxToast('Тема загружена');
    };
    reader.readAsText(file);
    input.value = '';
}

// <input type=color> понимает только #rrggbb — грубая, но безопасная
// конвертация (если распарсить не выходит, просто отдаём чёрный, не
// ломая сохранение исходного текстового значения в соседнем поле).
function cssColorToHex(v) {
    v = (v || '').trim();
    if (/^#[0-9a-fA-F]{6}$/.test(v)) return v;
    const m = v.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
    if (m) return '#' + [1, 2, 3].map((i) => (+m[i]).toString(16).padStart(2, '0')).join('');
    const probe = document.createElement('div');
    probe.style.color = v;
    document.body.appendChild(probe);
    const rgb = getComputedStyle(probe).color.match(/\d+/g);
    probe.remove();
    if (rgb)
        return (
            '#' +
            rgb
                .slice(0, 3)
                .map((n) => (+n).toString(16).padStart(2, '0'))
                .join('')
        );
    return '#000000';
}

function resetSettingsVars() {
    localStorage.removeItem('maxclient_settings_vars');
    Object.keys(THEME_VAR_LABELS).forEach((k) => document.documentElement.style.removeProperty('--' + k));
    settingsMenu.refreshPage('vars');
    mxToast('Цвета темы сброшены');
}

function renderAccountPage() {
    const authed = isAuthenticated() || !!getSavedAuthToken();

    // Читаем строго из кэша opcode 19
    const profile = currentProfilePayload || {};

    // Имя ищем по приоритетам ONEME -> CUSTOM (как в основном приложении)
    let displayFirstName = '';
    let displayLastName = '';
    if (profile.names && Array.isArray(profile.names)) {
        const nameRecord = profile.names.find((n) => n.type === 'ONEME' || n.type === 'CUSTOM');
        if (nameRecord) {
            displayFirstName = nameRecord.firstName || nameRecord.name || '';
            displayLastName = nameRecord.lastName || '';
        }
    }

    return `
        <div style="padding:4px 0;">
            <!-- Блок с аватаром и основной информацией -->
            <div style="display:flex;align-items:center;gap:12px;padding:12px 0;border-bottom:1px solid #eee;">
                <!-- Фото профиля — кликабельно, если авторизован: меняет аватар
                     через opcode 80 (photoUpload, profile:true) + opcode 16 (profile) -->
                <div style="position:relative;${authed ? 'cursor:pointer;' : ''}" ${authed ? 'onclick="document.getElementById(\'accountAvatarInput\').click()"' : ''} title="${authed ? 'Изменить фото профиля' : ''}">
                    ${
                        profile.baseUrl
                            ? `<img src="${escapeHtml('/img?url=' + encodeURIComponent(profile.baseUrl))}" alt="" onerror="this.style.display='none'" style="width:64px;height:64px;border-radius:50%;object-fit:cover;">`
                            : `<div style="width:64px;height:64px;border-radius:50%;background:var(--tg-panel,#f0f2f5);display:flex;align-items:center;justify-content:center;font-size:32px;">👤</div>`
                    }
                    ${authed ? `<div style="position:absolute;bottom:-2px;right:-2px;background:var(--tg-blue);color:#fff;border-radius:50%;width:22px;height:22px;display:flex;align-items:center;justify-content:center;font-size:12px;border:2px solid var(--tg-bg,#fff);">✏️</div>` : ''}
                </div>
                <input type="file" id="accountAvatarInput" accept="image/*" style="display:none;" onchange="submitProfileAvatarEdit(this.files[0])">

                <div>
                    <div style="font-weight:600;font-size:16px;">${authed ? '✅ Аккаунт активен' : '❌ Не авторизован'}</div>
                    ${
                        authed
                            ? `
                            <div style="font-size:12px;color:#666;margin-top:4px;">ID: ${escapeHtml(String(profile.id || '—'))}</div>
                            <div style="font-size:12px;color:#666;margin-top:2px;">Телефон: ${profile.phone ? '+' + String(profile.phone).replace(/[^\d]/g, '') : 'Не указан'}</div>
                            <div style="font-size:12px;color:#666;margin-top:2px;">Страна: ${escapeHtml(profile.country || 'RU')}</div>
                        `
                            : '<div style="font-size:13px;color:#888;">Войдите в аккаунт</div>'
                    }
                </div>
            </div>

            ${
                authed
                    ? `
            <!-- Редактирование имени/описания (opcode 16, profile) -->
            <div style="margin-top:14px;">
                <label style="font-size:12px;color:#888;">Имя</label>
                <input type="text" id="accountFirstNameInput" value="${escapeHtml(displayFirstName)}" placeholder="Имя"
                    class="pill-input" style="margin:4px 0 8px;">
                <label style="font-size:12px;color:#888;">Фамилия</label>
                <input type="text" id="accountLastNameInput" value="${escapeHtml(displayLastName)}" placeholder="Фамилия (необязательно)"
                    class="pill-input" style="margin:4px 0 8px;">
                <label style="font-size:12px;color:#888;">Описание профиля</label>
                <textarea id="accountDescriptionInput" placeholder="О себе" rows="3"
                    class="pill-input" style="margin:4px 0 8px;resize:vertical;border-radius:14px;font-family:inherit;">${escapeHtml(profile.description || '')}</textarea>
                <button class="settings-menu-item" style="width:auto;padding:8px 14px;" onclick="submitProfileNameEdit()">💾 Сохранить</button>
            </div>
            `
                    : ''
            }

            <!-- Кнопка выхода остается без изменений -->
            <div style="margin-top:16px;">
                ${
                    authed
                        ? `<button class="settings-logout-btn" onclick="handleLogout()">🚪 Выйти из аккаунта</button>`
                        : `
                        <div style="padding:16px;background:#fff3cd;border-radius:10px;text-align:center;color:#856404;">
                            🔑 Войдите в аккаунт через форму авторизации выше
                        </div>
                    `
                }
            </div>
        </div>
    `;
}

// ---- Редактирование профиля (opcode 16, PROFILE) ----
function submitProfileNameEdit() {
    const firstName = document.getElementById('accountFirstNameInput').value.trim();
    const lastName = document.getElementById('accountLastNameInput').value.trim();
    const description = document.getElementById('accountDescriptionInput').value.trim();
    if (!firstName) {
        log('❌ Имя не может быть пустым', 'error');
        return;
    }
    // ВАЖНО: поле 'description' здесь — по аналогии с firstName/lastName
    // в тот же opcode 16. В Komet своей формы редактирования био нет
    // (только чтение raw['description'] у контакта), так что само имя
    // поля не подтверждено проверенным образцом запроса — если сервер
    // отклонит именно из-за description, в отладочной консоли будет
    // видно cmd=768 с текстом ошибки.
    const payload = { firstName };
    if (lastName) payload.lastName = lastName;
    payload.description = description;
    send(16, payload);
}

async function submitProfileAvatarEdit(file) {
    if (!file) return;
    log('⏳ Загружаю фото профиля…', 'info');
    try {
        const fd = new FormData();
        fd.append('file', file);
        fd.append('profile', '1'); // Komet: ProfileModule.getAvatarUploadUrl → {count:1, profile:true}
        const resp = await fetch('/api/upload-photo', { method: 'POST', body: fd });
        const data = await resp.json();
        if (!data.success || !data.photoToken) {
            log('❌ ' + (data.error || 'Не удалось загрузить фото'), 'error');
            return;
        }
        send(16, { photoToken: data.photoToken, avatarType: 'USER_AVATAR' });
    } catch (e) {
        log('❌ Ошибка загрузки аватара: ' + e.message, 'error');
    }
}

// Ответ на opcode 16 обновляет тот же currentProfilePayload, что и
// логин (opcode 19) — та же структура {profile:{contact:{...}}}
// (см. Komet ProfileModule._applyProfileResponse).
function handleProfileUpdateResponse(payload) {
    const contact = payload?.profile?.contact;
    if (!contact) {
        log('❌ Сервер не вернул обновлённый профиль', 'error');
        return;
    }
    currentProfilePayload = contact;
    selfId = contact.id;
    contactsById[selfId] = contact;
    log('✅ Профиль обновлён', 'success');
    settingsMenu.refreshPage('account');
    renderChatsList();
}

function getTheme() {
    try {
        return localStorage.getItem('maxclient_theme') || 'dark';
    } catch (e) {
        return 'dark';
    }
}

function setTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    try {
        localStorage.setItem('maxclient_theme', theme);
    } catch (e) {}
    settingsMenu.refreshPage('theme');
}

function renderThemePage() {
    const current = getTheme();
    const opt = (id, icon, label) => `
            <button class="settings-menu-item" style="width:100%;text-align:left;border:1px solid var(--tg-border,#ddd);border-radius:12px;margin-bottom:8px;${current === id ? 'outline:2px solid var(--tg-blue,#4DA3FF);' : ''}"
                onclick="setTheme('${id}')">
                <span class="icon">${icon}</span>
                <span class="label">${label}</span>
                ${current === id ? '<span class="arrow">✓</span>' : ''}
            </button>
        `;
    return `
        <div style="padding:4px 0;">
  ${opt('dark', '🌙', 'Тёмная')}
  ${opt('light', '☀️', 'Светлая')}
  ${opt('space', '🚀', 'Космос')}
  ${opt('sepia', '📜', 'Сепия')}
  ${opt('simple', '⬜', 'Простая')}
  ${opt('neon', '💡', 'Неон')}
  ${opt('forest', '🌲', 'Летний лес')}
  <div style="font-size:12px;color:#888;margin-top:10px;">
    Выбор темы сохраняется на этом устройстве.
  </div>
</div>

    `;
}

function renderAboutPage() {
    setTimeout(loadAppVersion, 0);
    setTimeout(loadHotfixVersion, 0);
    return `
        <div style="padding:4px 0;">
            <div style="display:flex;flex-direction:column;align-items:center;gap:6px;padding:12px 0 18px;">
                <div style="font-size:40px;">💬</div>
                <div style="font-size:17px;font-weight:600;">MAX Client</div>
                <div id="aboutVersionLabel" style="font-size:13px;color:#888;">Версия: загрузка…</div>
                <div id="aboutHotfixLabel" style="font-size:12px;color:#888;">Пакет обновлений: загрузка…</div>
            </div>

            <div class="settings-row" style="flex-direction:column;align-items:stretch;gap:4px;">
                <a href="https://github.com/suscersal/maxclient" target="_blank" rel="noopener"
                   class="settings-menu-item" style="text-decoration:none;color:inherit;">
                    🔗 Репозиторий на GitHub
                </a>
                <a href="https://github.com/suscersal/maxclient/releases/latest" target="_blank" rel="noopener"
                   class="settings-menu-item" style="text-decoration:none;color:inherit;">
                    ⬇️ Проверить обновления (Releases)
                </a>
            </div>

            <div style="font-size:12px;color:#888;margin-top:14px;line-height:1.5;">
                Неофициальный клиент для MAX, написан на Flask (bridge.py) + один HTML/JS-файл
                фронтенда. Работает на Android (через Chaquopy) и на десктопе (pywebview).
                Полный список использованных библиотек — в CREDITS.md репозитория.
            </div>
        </div>
    `;
}

async function loadAppVersion() {
    const el = document.getElementById('aboutVersionLabel');
    if (!el) return;
    try {
        const res = await fetch('/api/app-version');
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const v = await res.json();
        const platformLabel = v.platform === 'android' ? 'Android' : 'десктоп';
        el.textContent =
            v.versionCode != null
                ? `Версия: ${v.versionName} (сборка ${v.versionCode}) — ${platformLabel}`
                : `Версия: ${v.versionName} — ${platformLabel}`;
    } catch (e) {
        console.warn('[about] failed to load app version', e);
        el.textContent = 'Версия: не удалось определить';
    }
}

async function loadHotfixVersion() {
    const el = document.getElementById('aboutHotfixLabel');
    if (!el) return;
    el.textContent = 'Пакет обновлений: проверка…';
    console.debug('[hotfix] запрос /api/hotfix-version…');
    try {
        const res = await fetch('/api/hotfix-version');
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const v = await res.json();
        console.debug('[hotfix] ответ /api/hotfix-version:', v);
        const current = v.current || 'не установлен';
        if (!v.latest) {
            el.textContent = `Пакет обновлений: ${current} (не удалось проверить последнюю версию)`;
        } else if (v.upToDate) {
            el.textContent = `Пакет обновлений: ${current} ✅ актуальный`;
        } else {
            el.textContent = `Пакет обновлений: ${current} → доступен ${v.latest} ⚠️`;
        }
    } catch (e) {
        console.error('[hotfix] failed to load hotfix version', e);
        el.textContent = 'Пакет обновлений: не удалось определить';
    }
}

function renderDevicePage() {
    return `
        <div style="padding:4px 0;">
            <div style="font-size:13px;color:#888;margin-bottom:12px;">
                Эти данные передаются серверу MAX при подключении (какое устройство и версия
                системы "видит" сервер). Смена профиля или идентификатора устройства не требует новой
                авторизации.
            </div>

            <div class="settings-row" style="flex-direction:column;align-items:stretch;gap:6px;">
                <label style="font-size:13px;font-weight:600;">Профиль устройства</label>
                <select id="deviceProfileSelect" style="padding:8px;border:1px solid #ddd;border-radius:8px;font-size:14px;">
                    <option value="">Загрузка...</option>
                </select>
            </div>

            <div class="settings-row" style="flex-direction:column;align-items:stretch;gap:6px;margin-top:14px;">
                <label style="font-size:13px;font-weight:600;">Идентификатор устройства</label>
                <div id="deviceIdDisplay" style="font-family:monospace;font-size:12px;background:#f5f5f5;padding:8px;border-radius:8px;word-break:break-all;color:#555;">—</div>
                <button class="settings-menu-item danger" style="width:auto;padding:8px 14px;margin-top:4px;"
                        onclick="regenerateDeviceId()">🔄 Пересоздать Идентификатор устройства</button>
            </div>

            <div class="settings-row" style="flex-direction:column;align-items:stretch;gap:6px;margin-top:14px;">
                <label style="font-size:13px;font-weight:600;">Или выбрать из полного каталога Google Play</label>
                <div style="font-size:12px;color:#888;" id="catalogCountLabel">Каталог скачивается с сайта Google и обновляется раз в неделю…</div>
                <input id="catalogSearchInput" type="text" placeholder="Начните вводить модель, например: Redmi, Galaxy, Poco..."
                       style="padding:8px;border:1px solid #ddd;border-radius:8px;font-size:14px;">
                <div id="catalogResults" style="max-height:180px;overflow-y:auto;border:1px solid #eee;border-radius:8px;"></div>
                <div id="customDeviceActive" style="font-size:12px;color:#555;"></div>
                <button class="settings-menu-item" style="width:auto;padding:8px 14px;margin-top:4px;"
                        onclick="refreshDeviceCatalog()">🔄 Обновить каталог с сайта Google</button>
            </div>
        </div>
    `;
}

async function loadDeviceSettings() {
    try {
        const res = await fetch('/api/device-settings');
        if (!res.ok) {
            throw new Error(`HTTP ${res.status}`);
        }
        const data = await res.json();
        const select = document.getElementById('deviceProfileSelect');
        if (!select) return;
        select.innerHTML = Object.entries(data.profiles || {})
            .map(([id, label]) => `<option value="${id}">${escapeHtml(label)}</option>`)
            .join('');
        select.value = data.profile === 'custom' ? '' : data.profile;
        select.onchange = async () => {
            await fetch('/api/device-settings', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ profile: select.value }),
            });
            log('✅ Профиль устройства изменён (подключится со следующего коннекта)', 'success');
            loadDeviceSettings();
        };
        const idEl = document.getElementById('deviceIdDisplay');
        if (idEl) idEl.textContent = data.deviceId;

        const countEl = document.getElementById('catalogCountLabel');
        if (countEl) {
            countEl.textContent =
                data.catalogCount > 0
                    ? `в каталоге ${data.catalogCount.toLocaleString('ru-RU')} устройств`
                    : 'каталог ещё скачивается, попробуйте обновить через минуту';
        }
        const activeEl = document.getElementById('customDeviceActive');
        if (activeEl) {
            activeEl.textContent =
                data.profile === 'custom' && data.customDeviceName
                    ? `Сейчас активно: ${data.customDeviceName}`
                    : '';
        }
        initDeviceCatalogSearch();
    } catch (e) {
        console.error('[device-settings] failed to load', e);
        const select = document.getElementById('deviceProfileSelect');
        if (select) select.innerHTML = '<option value="">Ошибка загрузки</option>';
        const idEl = document.getElementById('deviceIdDisplay');
        if (idEl) idEl.textContent = 'Ошибка: ' + e.message;
    }
}

let _catalogSearchTimer = null;
function initDeviceCatalogSearch() {
    const input = document.getElementById('catalogSearchInput');
    const results = document.getElementById('catalogResults');
    if (!input || !results || input.dataset.wired) return;
    input.dataset.wired = '1';
    input.addEventListener('input', () => {
        clearTimeout(_catalogSearchTimer);
        const q = input.value.trim();
        if (!q) {
            results.innerHTML = '';
            return;
        }
        _catalogSearchTimer = setTimeout(async () => {
            try {
                const res = await fetch('/api/device-catalog?q=' + encodeURIComponent(q) + '&limit=30');
                const data = await res.json();
                if (!data.ready) {
                    results.innerHTML =
                        '<div style="padding:8px;color:#888;font-size:12px;">Каталог ещё не скачан</div>';
                    return;
                }
                if (!data.matches.length) {
                    results.innerHTML =
                        '<div style="padding:8px;color:#888;font-size:12px;">Ничего не найдено</div>';
                    return;
                }
                results.innerHTML = data.matches
                    .map(
                        (name) => `
                            <div class="catalog-result-item" style="padding:8px;cursor:pointer;border-bottom:1px solid #f0f0f0;font-size:13px;"
                                 onclick="selectCatalogDevice('${name.replace(/'/g, "\\'")}')">${escapeHtml(name)}</div>
                        `
                    )
                    .join('');
            } catch (e) {
                results.innerHTML =
                    '<div style="padding:8px;color:#c00;font-size:12px;">Ошибка поиска: ' +
                    escapeHtml(e.message) +
                    '</div>';
            }
        }, 250);
    });
}

async function selectCatalogDevice(name) {
    try {
        await fetch('/api/device-settings', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ customDeviceName: name }),
        });
        log(`✅ Устройство выбрано: ${name} (подключится со следующего коннекта)`, 'success');
        document.getElementById('catalogSearchInput').value = '';
        document.getElementById('catalogResults').innerHTML = '';
        loadDeviceSettings();
    } catch (e) {
        log('❌ Не удалось выбрать устройство: ' + e.message, 'error');
    }
}

async function refreshDeviceCatalog() {
    try {
        await fetch('/api/device-catalog/refresh', { method: 'POST' });
        log('🔄 Обновление каталога запущено в фоне, попробуйте поиск через 10-20 секунд', 'success');
    } catch (e) {
        log('❌ Не удалось запустить обновление каталога: ' + e.message, 'error');
    }
}

async function regenerateDeviceId() {
    try {
        const res = await fetch('/api/device-settings/regenerate', { method: 'POST' });
        const data = await res.json();
        const idEl = document.getElementById('deviceIdDisplay');
        if (idEl) idEl.textContent = data.deviceId;
        log('✅ Идентификатор устройства пересоздан', 'success');
    } catch (e) {
        log('❌ Не удалось пересоздать идентификатор устройства: ' + e.message, 'error');
    }
}

const settingsMenu = new SettingsMenu();
// ── Web Push уведомления ──────────────────────────────────────────────
// Регистрируем Service Worker и подписываемся на push-уведомления при
// входящих сообщениях. Не требует Firebase — работает через стандартный
// Web Push API с VAPID-ключами. bridge.py сам рассылает push'и через
// /api/push/subscribe (HTTPS обязателен; на localhost работает по
// исключению Chrome).
let _pushSubscription = null;

async function initWebPush() {
    if (!('serviceWorker' in navigator) || !('PushManager' in window)) return;
    try {
        const reg = await navigator.serviceWorker.register('/sw.js');
        const existing = await reg.pushManager.getSubscription();
        if (existing) {
            _pushSubscription = existing;
            return;
        }
        // Получаем VAPID public key от бриджа и подписываемся
        const resp = await fetch('/api/push/vapid-public-key');
        const { publicKey } = await resp.json();
        const sub = await reg.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: publicKey,
        });
        _pushSubscription = sub;
        await fetch('/api/push/subscribe', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(sub.toJSON()),
        });
        log('🔔 Push-уведомления включены', 'success');
    } catch (e) {
        // Не критично — просто не будет push'ей пока нет разрешения
        log('ℹ️ Push-уведомления недоступны: ' + e.message, 'info');
    }
}

async function requestPushPermission() {
    if (!('Notification' in window)) {
        // Android WebView (APK): глобального Notification API нет.
        // Пуши там доставляются через нативный push-канал приложения,
        // а не через веб-Notification API — просто тихо выходим.
        log('ℹ️ Notification API недоступен в этом окружении', 'info');
        return;
    }
    const perm = await Notification.requestPermission();
    if (perm === 'granted') {
        await initWebPush();
    } else {
        log('ℹ️ Разрешение на уведомления отклонено', 'info');
    }
}

// Тихо инициализируем, если разрешение уже выдано ранее.
// ВАЖНО: сначала проверяем 'Notification' in window — в Android
// WebView (APK-сборка) глобального объекта Notification вообще нет
// (это desktop/browser-only Web API), и обращение к
// Notification.permission без этой проверки роняло скрипт с
// "Uncaught ReferenceError: Notification is not defined" прямо на
// этой строке, что могло прерывать остальную инициализацию страницы
// в WebView.
if ('Notification' in window && Notification.permission === 'granted') initWebPush();
initVideoNoteBtn();

// ── Истории (Stories) ──────────────────────────────────────────────
// storiesList (opcode 210) → лента превью.
// storiesGetByOwner (opcode 211) → полные истории конкретного автора.
// storiesMark (opcode 214) → отметить историю просмотренной.
// notifStoriesUpdate (push opcode 216) → сервер прислал обновление ленты.

let _storiesPreviews = {}; // ownerId → {owner, totalCount, readCount, updateTime}
let _peerStories = {}; // ownerId → [Story, ...]
let _storyViewOwnerIds = []; // порядок авторов в просмотрщике
let _storyViewOwnerIdx = 0; // текущий автор
let _storyViewStoryIdx = 0; // текущая история в авторе
let _storyViewTimer = null;
const STORY_DURATION_MS = 5000;
// Дедупликация запросов storiesGetByOwner в просмотрщике — см. фикс
// ниже в showCurrentStory()/handleStoriesGetByOwnerResponse.
const _storyFetchInFlight = new Set(); // ownerId, пока ждём ответ
const _storyFetchedOwners = new Set(); // ownerId, ответ уже получен (даже пустой)

function loadStoriesFeed() {
    send(208, { cursor: '', count: 30 });
}

function handleStoriesListResponse(payload) {
    const raw = payload?.storiesPreviews;
    if (!Array.isArray(raw)) return;
    _storiesPreviews = {};
    _storyFetchedOwners.clear();
    raw.forEach((p) => {
        const owner = p?.owner;
        if (!owner || !owner.ownerId) return;
        _storiesPreviews[owner.ownerId] = {
            owner,
            totalCount: p.totalCount || 0,
            readCount: p.readCount || 0,
            updateTime: p.updateTime || 0,
        };
    });
    renderStoriesFeed();
}

// ВАЖНО: сами истории (с медиа) в ответе storiesGetByOwner лежат в
// ОТДЕЛЬНОМ поле 'peerStories' (список {owner, stories}), а НЕ внутри
// объектов 'storiesPreviews' — там только метаданные кольца (owner,
// totalCount, readCount, updateTime), без поля stories вообще (см.
// Komet: StoriesModule._applyOwnerPayload + PeerStories.fromMap).
// Раньше здесь бралось несуществующее p.stories из storiesPreviews,
// из-за чего _peerStories[ownerId] всегда оставался пустым массивом.
// showCurrentStory() видел stories.length === 0, показывал ⏳ и
// заново слал opcode 210 — а новый ответ парсился так же неверно,
// и цикл повторялся бесконечно (это и была "зависшая" история с
// повторяющимся логом "Массив names пуст").
function handleStoriesGetByOwnerResponse(payload) {
    const raw = payload?.storiesPreviews;
    if (Array.isArray(raw)) {
        raw.forEach((p) => {
            const owner = p?.owner;
            if (!owner || !owner.ownerId) return;
            // Обновляем превью (счётчики/время) — сами истории здесь не приходят
            if (_storiesPreviews[owner.ownerId]) {
                _storiesPreviews[owner.ownerId].readCount =
                    p.readCount || _storiesPreviews[owner.ownerId].readCount;
            }
        });
    }
    // Настоящие истории с медиа — в отдельном поле peerStories
    const rawPeers = payload?.peerStories;
    if (Array.isArray(rawPeers)) {
        rawPeers.forEach((peer) => {
            const owner = peer?.owner;
            if (!owner || !owner.ownerId) return;
            _peerStories[owner.ownerId] = peer.stories || [];
            _storyFetchInFlight.delete(owner.ownerId);
            _storyFetchedOwners.add(owner.ownerId);
        });
    }
    // Если просмотрщик открыт — показываем загруженную историю
    const ownerId = _storyViewOwnerIds[_storyViewOwnerIdx];
    if (ownerId && document.getElementById('storyViewer').style.display !== 'none') {
        showCurrentStory();
    }
}

function renderStoriesFeed() {
    const feed = document.getElementById('storiesFeed');
    if (!feed) return;
    const owners = Object.values(_storiesPreviews)
        .filter((p) => p.totalCount > 0)
        .sort((a, b) => {
            // Непрочитанные вперёд, затем по времени обновления
            const aUnread = a.totalCount - a.readCount;
            const bUnread = b.totalCount - b.readCount;
            if (aUnread > 0 !== bUnread > 0) return bUnread > 0 ? 1 : -1;
            return b.updateTime - a.updateTime;
        });
    if (!owners.length) {
        feed.style.display = 'none';
        return;
    }
    feed.style.display = 'flex';
    // Подгружаем настоящие имена/аватары авторов, которых ещё нет в
    // contactsById (иначе в кольцах/просмотрщике вместо имени будет
    // "Контакт #<id>") — тем же способом, что и fetchMissingContactInfo.
    ensureStoryOwnersContactsLoaded(owners.map((p) => p.owner.ownerId));
    feed.innerHTML = owners
        .map((p) => {
            const ownerId = p.owner.ownerId;
            const unread = p.totalCount - p.readCount;
            const hasUnread = unread > 0;
            const name = contactNameFromPayload(contactsById[ownerId] || { id: ownerId });
            // memberAvatarUrl (не отдельная avatarUrlForContact) — тот же
            // кэш стабильных URL, что и для обычных чатов/групп, иначе
            // подписанный токен baseUrl меняется при каждом обновлении
            // контакта, и браузер качает аватар заново вместо кэша.
            const avatarUrl = memberAvatarUrl(ownerId);
            const ring = hasUnread
                ? 'linear-gradient(135deg,#f9a825,#e53935)'
                : 'linear-gradient(135deg,#888,#555)';
            const avatarHtml = avatarUrl
                ? `<img src="${avatarUrl}" style="width:100%;height:100%;object-fit:cover;border-radius:50%;">`
                : `<div style="width:100%;height:100%;border-radius:50%;background:${avatarGradient(ownerId)};display:flex;align-items:center;justify-content:center;color:#fff;font-weight:600;font-size:22px;">${getInitials(name)}</div>`;
            return `
                <div onclick="openStoryViewer(${ownerId})"
                     style="flex:0 0 auto;display:flex;flex-direction:column;align-items:center;gap:4px;cursor:pointer;width:64px;">
                    <div style="width:60px;height:60px;border-radius:50%;padding:2px;background:${ring};box-sizing:border-box;">
                        <div style="width:100%;height:100%;border-radius:50%;overflow:hidden;border:2px solid var(--tg-panel);box-sizing:border-box;">${avatarHtml}</div>
                    </div>
                    <span style="font-size:11px;color:var(--tg-text);text-align:center;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:64px;">${escapeHtml(name.split(' ')[0])}</span>
                </div>`;
        })
        .join('');
}

function openStoryViewer(ownerId) {
    // Строим порядок авторов: выбранный первым
    const owners = Object.values(_storiesPreviews)
        .filter((p) => p.totalCount > 0)
        .sort((a, b) => {
            const aUnread = a.totalCount - a.readCount;
            const bUnread = b.totalCount - b.readCount;
            if (aUnread > 0 !== bUnread > 0) return bUnread > 0 ? 1 : -1;
            return b.updateTime - a.updateTime;
        });
    _storyViewOwnerIds = owners.map((p) => p.owner.ownerId);
    _storyViewOwnerIdx = Math.max(0, _storyViewOwnerIds.indexOf(ownerId));
    _storyViewStoryIdx = 0;

    const viewer = document.getElementById('storyViewer');
    viewer.style.display = 'flex';
    document.body.style.overflow = 'hidden';
    showCurrentStory();
}

function closeStoryViewer() {
    clearStoryTimer();
    document.getElementById('storyViewer').style.display = 'none';
    document.body.style.overflow = '';
    _setStoryPlaceholder(null);
    const vid = document.getElementById('storyViewerVideo');
    // ВАЖНО: не vid.src = '' — пустая строка резолвится браузером в
    // URL текущей страницы, видео пытается её "загрузить" и валит
    // MEDIA_ERR_SRC_NOT_SUPPORTED (это и была ложная "Ошибка
    // загрузки медиа: http://127.0.0.1:8080/" в логе).
    // removeAttribute + load() сбрасывает элемент без попытки
    // что-либо грузить.
    if (vid) {
        vid.pause();
        vid.removeAttribute('src');
        vid.load();
    }
}

// Запускает анимацию заполнения сегмента прогресс-бара i от 0% до
// 100% за durationMs (см. Komet: AnimationController на
// _photoDuration/длительность видео, управляющий _SegmentBar).
// Форсируем reflow между сбросом width в 0% и включением
// transition — иначе браузер схлопывает оба изменения в одно, и
// анимации не будет видно вовсе.
function startSegmentFill(i, durationMs) {
    const seg = document.getElementById('storySeg-' + i);
    if (!seg) return;
    seg.style.transition = 'none';
    seg.style.width = '0%';
    void seg.offsetWidth;
    seg.style.transition = `width ${durationMs}ms linear`;
    seg.style.width = '100%';
}

// Показывает/прячет текстовый плейсхолдер (загрузка/ошибка) поверх
// медиа, не трогая innerHTML родителя #storyViewerMedia — там же
// лежат живые img/video/зоны тапа, которые НЕЛЬЗЯ стирать (иначе
// следующий showCurrentStory() падает на getElementById(...) === null
// для img/video, т.к. они физически удалены из DOM).
function _setStoryPlaceholder(html) {
    const ph = document.getElementById('storyViewerPlaceholder');
    if (!ph) return;
    if (html) {
        ph.innerHTML = html;
        ph.style.display = 'flex';
        ph.style.alignItems = 'center';
        ph.style.justifyContent = 'center';
        ph.style.width = '100%';
        ph.style.height = '100%';
    } else {
        ph.style.display = 'none';
        ph.innerHTML = '';
    }
}

function showCurrentStory() {
    clearStoryTimer();
    const ownerId = _storyViewOwnerIds[_storyViewOwnerIdx];
    if (!ownerId) {
        closeStoryViewer();
        return;
    }
    const preview = _storiesPreviews[ownerId];
    const stories = _peerStories[ownerId];

    // Шапка: аватар + имя
    const name = contactNameFromPayload(contactsById[ownerId] || { id: ownerId });
    const avatarUrl = memberAvatarUrl(ownerId);
    document.getElementById('storyViewerName').textContent = name;
    document.getElementById('storyViewerAvatar').innerHTML = avatarUrl
        ? `<img src="${avatarUrl}" style="width:100%;height:100%;object-fit:cover;">`
        : `<div style="width:100%;height:100%;background:${avatarGradient(ownerId)};display:flex;align-items:center;justify-content:center;color:#fff;font-size:14px;">${escapeHtml(getInitials(name))}</div>`;

    if (!stories || !stories.length) {
        if (_storyFetchedOwners.has(ownerId)) {
            // Уже запрашивали и сервер вернул пусто (история истекла
            // между превью и открытием) — не долбим сервер повторно.
            _setStoryPlaceholder(
                `<div style="color:rgba(255,255,255,.4);font-size:14px;">История недоступна</div>`
            );
            return;
        }
        _setStoryPlaceholder(`<div style="color:#fff;font-size:40px;">⏳</div>`);
        if (!_storyFetchInFlight.has(ownerId)) {
            // Раньше запрос слался безусловно при каждом вызове
            // showCurrentStory(), а ответ парсился неверно (см.
            // комментарий у handleStoriesGetByOwnerResponse) — из-за
            // этого _peerStories оставался пустым, и получался
            // бесконечный цикл: запрос → пустой ответ → повторный
            // рендер → новый запрос. Теперь шлём максимум один раз
            // на автора, пока не придёт ответ.
            _storyFetchInFlight.add(ownerId);
            send(210, { owners: [preview?.owner || { ownerId, type: 0 }] });
        }
        return;
    }

    // Есть данные — прячем плейсхолдер загрузки/ошибки, если он
    // остался от предыдущего рендера.
    _setStoryPlaceholder(null);

    if (_storyViewStoryIdx >= stories.length) _storyViewStoryIdx = stories.length - 1;
    const story = stories[_storyViewStoryIdx];

    // Прогресс-бар — каждый сегмент состоит из тусклой подложки и
    // "заливки" сверху. Заливка текущего сегмента анимируется от 0%
    // до 100% через CSS-transition, синхронно с длительностью показа
    // (см. Komet: AnimationController на _photoDuration/видео,
    // управляющий _SegmentBar). Раньше сегмент просто красился в
    // сплошной белый мгновенно — прогресс визуально не "двигался".
    const prog = document.getElementById('storyViewerProgress');
    prog.innerHTML = stories
        .map(
            (_, i) => `
                <div style="flex:1;height:3px;border-radius:2px;background:rgba(255,255,255,0.35);overflow:hidden;">
                    <div id="storySeg-${i}" style="height:100%;width:${i < _storyViewStoryIdx ? '100' : '0'}%;background:#fff;"></div>
                </div>
            `
        )
        .join('');

    // Время
    const t = story.time ? new Date(story.time) : null;
    document.getElementById('storyViewerTime').textContent = t
        ? t.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })
        : '';

    // Медиа
    const img = document.getElementById('storyViewerImg');
    const vid = document.getElementById('storyViewerVideo');
    const media = story.media;
    img.style.display = 'none';
    vid.style.display = 'none';
    vid.onloadedmetadata = null;
    if (media && media._type === 'PHOTO' && (media.photoUrl || media.baseUrl || media.url)) {
        const src = '/img?url=' + encodeURIComponent(media.photoUrl || media.baseUrl || media.url);
        img.src = src;
        img.style.display = 'block';
        startSegmentFill(_storyViewStoryIdx, STORY_DURATION_MS);
        _storyViewTimer = setTimeout(() => storyViewerNav(1), STORY_DURATION_MS);
    } else if (media && media._type === 'VIDEO' && (media.mp4Url || media.videoUrl || media.baseUrl)) {
        const src = media.mp4Url || media.videoUrl || media.baseUrl;
        vid.src = src;
        vid.style.display = 'block';
        // Длительность видео известна только после загрузки метаданных —
        // синхронизируем заливку с реальной длиной ролика, а не с
        // фиксированными 5с для фото.
        vid.onloadedmetadata = () => {
            const ms = vid.duration && isFinite(vid.duration) ? vid.duration * 1000 : STORY_DURATION_MS;
            startSegmentFill(_storyViewStoryIdx, ms);
        };
        vid.play();
        vid.onended = () => storyViewerNav(1);
    } else {
        _setStoryPlaceholder(
            `<div style="color:rgba(255,255,255,.4);font-size:14px;">Медиа недоступно</div>`
        );
    }

    // Отмечаем просмотренной (отдельным сообщением, оптимистично)
    if ((preview?.readCount || 0) <= _storyViewStoryIdx) {
        send(214, { owner: preview?.owner || { ownerId, type: 0 }, storyId: story.id });
        if (_storiesPreviews[ownerId]) {
            _storiesPreviews[ownerId].readCount = Math.max(
                _storiesPreviews[ownerId].readCount,
                _storyViewStoryIdx + 1
            );
            renderStoriesFeed();
        }
    }
}

function storyViewerNav(dir) {
    clearStoryTimer();
    const stories = _peerStories[_storyViewOwnerIds[_storyViewOwnerIdx]] || [];
    _storyViewStoryIdx += dir;
    if (_storyViewStoryIdx >= stories.length) {
        // Следующий автор
        _storyViewOwnerIdx++;
        _storyViewStoryIdx = 0;
        if (_storyViewOwnerIdx >= _storyViewOwnerIds.length) {
            closeStoryViewer();
            return;
        }
    } else if (_storyViewStoryIdx < 0) {
        // Предыдущий автор
        _storyViewOwnerIdx--;
        _storyViewStoryIdx = 0;
        if (_storyViewOwnerIdx < 0) {
            _storyViewOwnerIdx = 0;
            _storyViewStoryIdx = 0;
        }
    }
    showCurrentStory();
}

function clearStoryTimer() {
    if (_storyViewTimer) {
        clearTimeout(_storyViewTimer);
        _storyViewTimer = null;
    }
}

// Закрытие просмотрщика по свайпу вниз
(function () {
    let sy0 = 0;
    document.getElementById('storyViewer').addEventListener(
        'touchstart',
        (e) => {
            sy0 = e.touches[0].clientY;
        },
        { passive: true }
    );
    document.getElementById('storyViewer').addEventListener(
        'touchend',
        (e) => {
            const dy = e.changedTouches[0].clientY - sy0;
            if (dy > 80) closeStoryViewer();
        },
        { passive: true }
    );
})();

// Подгружаем данные профиля устройства сразу после того, как страница
// "Устройство" будет вставлена в DOM (render() уже вызвал innerHTML для
// всех страниц синхронно, так что элементы уже существуют).
setTimeout(() => {
    loadDeviceSettings();
}, 50);

function renderGifPreviewPage() {
    return `
                <div style="display:flex;flex-direction:column;align-items:center;gap:12px;padding:12px 0;">
                    <img src="/loading.gif" alt="Загрузка..." style="max-width:100%;max-height:50vh;border-radius:12px;"
                         onerror="this.nextElementSibling.style.display='block'">
                    <div class="settings-empty" style="display:none;">Файл /loading.gif не найден</div>
                </div>
            `;
}
