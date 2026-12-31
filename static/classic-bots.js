// ========================================
// КАСТОМНЫЕ БОТЫ: реестр на GitHub + локальный чат по HTTP API бота
// ========================================
//
// ИДЕЯ: пользователь может подключить любого «стороннего» бота, не
// связанного с протоколом MAX — достаточно, чтобы у бота был свой
// веб-сервер (адрес + порт), отвечающий на два простых HTTP-эндпоинта.
// Список публичных ботов («реестр») — это обычный JSON-файл, лежащий
// в GitHub-репозитории и отдаваемый через raw.githubusercontent.com —
// никакого спец. бэкенда для реестра не нужно, GitHub и есть хранилище.
//
// КОНТРАКТ API БОТА (реализует сервер бота, любой стек — Python/Node/Go/...):
//
//   GET  {baseUrl}/api/info
//     -> 200 { "name": "MyBot", "description": "...", "avatar_url": "...", "version": "1.0" }
//
//   POST {baseUrl}/api/message
//     тело запроса:  { "chat_id": "<локальный id чата>",
//                      "user": { "id": <selfId>, "name": "<имя>" },
//                      "text": "<текст сообщения>",
//                      "history": [ { "role": "user"|"bot", "text": "...", "ts": 1690000000000 }, ... ] }
//     ответ:         { "text": "<ответ бота, поддерживает ``` код ``` >",
//                      "buttons": [ [ { "text": "Кнопка", "value": "payload" } ] ] } // необязательно
//
// ФОРМАТ РЕЕСТРА (bots.json в репозитории на GitHub):
//   [
//     { "name": "EchoBot", "url": "http://1.2.3.4:8080", "description": "Отвечает эхом" },
//     { "name": "WeatherBot", "url": "http://myhost.example.com:9090", "description": "Прогноз погоды" }
//   ]

const DEFAULT_BOT_REGISTRY_URL = 'https://raw.githubusercontent.com/suscersal/maxclient/main/bots.json';
let botRegistryCache = [];
let activeBotChatId = null;

function getBotRegistryUrl() {
    return localStorage.getItem('maxclient_bot_registry_url') || DEFAULT_BOT_REGISTRY_URL;
}

function getCustomBots() {
    try {
        return JSON.parse(localStorage.getItem('maxclient_custom_bots') || '[]');
    } catch (e) {
        return [];
    }
}

function saveCustomBotsList(bots) {
    localStorage.setItem('maxclient_custom_bots', JSON.stringify(bots));
}

function normalizeBotBaseUrl(url) {
    return String(url || '')
        .trim()
        .replace(/\/+$/, '');
}

function renderBotsPage() {
    const bots = getCustomBotsSorted();
    const installedHtml = bots.length
        ? bots
              .map(
                  (bot) => `
            <div class="chat-profile-option" style="align-items:flex-start;">
                ${getBotAvatarHtml(bot.id, 36)}
                <div style="flex:1;min-width:0;">
                    <div style="font-weight:600;">${escapeHtml(bot.name)}</div>
                    <div style="font-size:12px;color:#888;word-break:break-all;">${escapeHtml(bot.url)}</div>
                    <div style="font-size:11px;color:#aaa;margin-top:2px;">${bot.source === 'manual' ? 'добавлен вручную' : 'из реестра'}${bot.lastUsedAt ? ' · запускался' : ''}</div>
                </div>
                <button class="settings-menu-item" style="width:auto;padding:6px 10px;" onclick="openLocalBotChat('${bot.id}')">${icon('chat', 15)} Чат</button>
                <button class="settings-menu-item danger" style="width:auto;padding:6px 10px;" onclick="removeCustomBot('${bot.id}')">${icon('trash', 15)}</button>
            </div>`
              )
              .join('')
        : `<div class="settings-empty">Пока нет добавленных ботов</div>`;

    return `
        <div style="margin-bottom:14px;">
            <div style="font-weight:600;margin-bottom:6px;">Мои боты</div>
            ${installedHtml}
        </div>
        <hr class="settings-menu-divider">
        <div style="margin:14px 0 6px;font-weight:600;">Реестр ботов (GitHub)</div>
        <div class="settings-row">
            <input class="setting-key" id="botRegistryUrlInput" placeholder="Raw-ссылка на bots.json"
                   value="${escapeHtml(getBotRegistryUrl())}" style="flex:1;">
        </div>
        <div class="settings-content-footer" style="margin-bottom:10px;">
            <button class="btn-save" onclick="loadBotRegistry()">⟳ Загрузить реестр</button>
        </div>
        <div id="botRegistryList"></div>
        <hr class="settings-menu-divider">
        <div style="margin:14px 0 6px;font-weight:600;">Добавить бота вручную</div>
        <div class="settings-row">
            <input class="setting-key" id="manualBotName" placeholder="Имя бота">
            <input class="setting-value" id="manualBotUrl" placeholder="http://host:port">
        </div>
        <div class="settings-content-footer">
            <button class="btn-add" onclick="addManualCustomBot()">+ Добавить бота</button>
        </div>
    `;
}

async function loadBotRegistry() {
    const input = document.getElementById('botRegistryUrlInput');
    const url = (input?.value || '').trim() || getBotRegistryUrl();
    localStorage.setItem('maxclient_bot_registry_url', url);
    const listEl = document.getElementById('botRegistryList');
    if (!listEl) return;
    listEl.innerHTML = '<div class="settings-empty">⏳ Загружаю реестр...</div>';
    try {
        const res = await fetch(url, { cache: 'no-store' });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const registry = await res.json();
        if (!Array.isArray(registry)) throw new Error('реестр должен быть JSON-массивом');
        botRegistryCache = registry;
        renderBotRegistryList(registry);
    } catch (e) {
        listEl.innerHTML = `<div class="settings-empty">❌ Не удалось загрузить реестр: ${escapeHtml(String(e.message || e))}</div>`;
    }
}

function renderBotRegistryList(registry) {
    const listEl = document.getElementById('botRegistryList');
    if (!listEl) return;
    if (!registry.length) {
        listEl.innerHTML = '<div class="settings-empty">Реестр пуст</div>';
        return;
    }
    const installed = getCustomBots();
    listEl.innerHTML = registry
        .map((bot, idx) => {
            const url = normalizeBotBaseUrl(bot.url);
            const already = installed.some((b) => b.url === url);
            return `
        <div class="chat-profile-option" style="align-items:flex-start;">
            <span class="opt-icon">${icon('bot', 20)}</span>
            <div style="flex:1;min-width:0;">
                <div style="font-weight:600;">${escapeHtml(bot.name || 'Бот без имени')}</div>
                <div style="font-size:12px;color:#888;word-break:break-all;">${escapeHtml(url)}</div>
                ${bot.description ? `<div style="font-size:12px;color:#666;margin-top:2px;">${escapeHtml(bot.description)}</div>` : ''}
            </div>
            <button class="settings-menu-item" style="width:auto;padding:6px 10px;" ${already ? 'disabled' : ''}
                onclick="addCustomBotFromRegistry(${idx})">${already ? 'Добавлен' : icon('plus', 14) + ' Добавить'}</button>
        </div>`;
        })
        .join('');
}

function addCustomBotFromRegistry(idx) {
    const bot = botRegistryCache[idx];
    if (!bot) return;
    addCustomBot(bot.name || bot.url, normalizeBotBaseUrl(bot.url), 'registry');
}

function addManualCustomBot() {
    const name = (document.getElementById('manualBotName')?.value || '').trim();
    const url = normalizeBotBaseUrl(document.getElementById('manualBotUrl')?.value || '');
    if (!url) {
        log('❌ Укажите адрес бота (с портом)', 'error');
        return;
    }
    addCustomBot(name || url, url, 'manual');
}

// source: 'manual' — бот, адрес которого пользователь ввёл сам (высокий
// приоритет в поиске), 'registry' — добавлен из GitHub-реестра.
function addCustomBot(name, url, source) {
    if (!url) return;
    const bots = getCustomBots();
    if (bots.some((b) => b.url === url)) {
        log('ℹ️ Такой бот уже добавлен', 'info');
        return;
    }
    bots.push({
        id: 'bot_' + Math.random().toString(36).slice(2, 10),
        name: name || url,
        url,
        source: source || 'manual',
        addedAt: Date.now(),
        lastUsedAt: null,
    });
    saveCustomBotsList(bots);
    log('✅ Бот добавлен: ' + (name || url), 'success');
    settingsMenu.refreshPage('bots');
    // Без этого новый бот не появлялся (и не открывался) в общем списке
    // чатов, пока список не перерисовывался по другой причине (например,
    // после перезагрузки страницы) — сама settings-страница обновлялась,
    // а #chatsList за модалкой настроек оставался старым.
    if (typeof renderChatsList === 'function') renderChatsList();
}

// Отмечает бота как «запускавшийся» — влияет на порядок в поиске
// (недавно открытые/использованные боты поднимаются выше).
function touchCustomBot(botId) {
    const bots = getCustomBots();
    const bot = bots.find((b) => b.id === botId);
    if (!bot) return;
    bot.lastUsedAt = Date.now();
    saveCustomBotsList(bots);
}

// Приоритет: сначала боты, которые пользователь добавил сам вручную
// (source === 'manual'), затем — по недавнему использованию
// (те, что «запускались» позже, — выше), затем по дате добавления.
function getCustomBotsSorted() {
    return getCustomBots()
        .slice()
        .sort((a, b) => {
            const aManual = a.source === 'manual' ? 1 : 0;
            const bManual = b.source === 'manual' ? 1 : 0;
            if (aManual !== bManual) return bManual - aManual;
            const aUsed = a.lastUsedAt || 0;
            const bUsed = b.lastUsedAt || 0;
            if (aUsed !== bUsed) return bUsed - aUsed;
            return (b.addedAt || 0) - (a.addedAt || 0);
        });
}

function removeCustomBot(id) {
    const bots = getCustomBots().filter((b) => b.id !== id);
    saveCustomBotsList(bots);
    localStorage.removeItem('maxclient_bot_chat_' + id);
    localStorage.removeItem('maxclient_bot_info_' + id);
    localStorage.removeItem('maxclient_bot_keyboard_' + id);
    settingsMenu.refreshPage('bots');
    if (typeof renderChatsList === 'function') renderChatsList();
}

function getBotChatHistory(botId) {
    try {
        return JSON.parse(localStorage.getItem('maxclient_bot_chat_' + botId) || '[]');
    } catch (e) {
        return [];
    }
}

function saveBotChatHistory(botId, history) {
    // храним не более 200 последних сообщений на бота
    localStorage.setItem('maxclient_bot_chat_' + botId, JSON.stringify(history.slice(-200)));
}

// Рендерит текст сообщения бота: экранирование + блоки кода ``` ``` +
// ссылки (см. renderPlainMessageText) + простая Markdown-разметка,
// которую боты обычно используют в ответах (как в Telegram):
// **жирный**, *курсив*/_курсив_, `код`, ~~зачёркнутый~~, + подсветка
// известных команд бота (/info, /start...) кликабельными ссылками.
function renderBotMessageText(text) {
    const withCode = renderPlainMessageText(text || '');
    const withMarkdown = applySimpleMarkdown(withCode);
    return linkifyBotCommands(withMarkdown);
}

// Оборачивает в тексте сообщения ЛЮБОЕ слово вида "/что-то" (не только
// команды из /api/info — так бот может подсказывать и команды, которых
// нет в его официальном списке) в кликабельный span: клик отправляет
// эту команду боту заново — как тап по команде в Telegram. Работает и
// внутри `код`-разметки.
// Отрицательный lookbehind ["\w/:] и lookahead [\w/] отсекают куски
// ссылок вида href="...com/info" или "https://example.com/path" —
// токен считается командой, только если "/" не приклеен к другому
// слову/слэшу/двоеточию слева и не продолжается дальше словом/слэшем.
function linkifyBotCommands(html) {
    // "<" в исключениях — иначе паттерн ловит "/b", "/i", "/code" внутри
    // закрывающих тегов </b>, </i>, </code>, которые уже добавила
    // applySimpleMarkdown, и ломает HTML (это и было в баге со скриншота).
    const pattern = /(?<!["\w/:<])(\/[A-Za-zА-Яа-яЁё0-9_-]+)(?![\w/])/g;
    return html.replace(
        pattern,
        (m) => `<span class="bot-cmd-link" onclick="sendBotChatMessage(${jsStrAttr(m)})">${m}</span>`
    );
}

// Применяется к уже экранированному HTML (после renderPlainMessageText),
// поэтому работает с безопасным текстом — просто оборачивает разметку
// в теги. Блоки ``` ``` уже вынесены в div-ы до этого шага, так что
// Markdown-паттерны внутри них не трогаются.
function applySimpleMarkdown(html) {
    let out = html;
    out = out.replace(/`([^`\n]+?)`/g, '<code class="inline-code">$1</code>');
    out = out.replace(/\*\*([^\n*]+?)\*\*/g, '<b>$1</b>');
    out = out.replace(/~~([^\n~]+?)~~/g, '<s>$1</s>');
    out = out.replace(/(^|[^\w*])\*([^\n*]+?)\*(?!\w)/g, '$1<i>$2</i>');
    out = out.replace(/(^|[^\w_])_([^\n_]+?)_(?!\w)/g, '$1<i>$2</i>');
    return out;
}

// Инфо о боте (имя/описание/команды/аватар — для стартовой карточки,
// меню и шапки чата) кэшируется в localStorage на бота, чтобы не
// мигало пустым при каждом открытии чата.
function getBotInfoCache(botId) {
    try {
        return JSON.parse(localStorage.getItem('maxclient_bot_info_' + botId) || 'null');
    } catch (e) {
        return null;
    }
}

function saveBotInfoCache(botId, info) {
    localStorage.setItem('maxclient_bot_info_' + botId, JSON.stringify(info || {}));
}

function getBotCommandsCache(botId) {
    return (getBotInfoCache(botId) || {}).commands || null;
}

// Рендерит аватарку бота (картинка из /api/info -> avatar_url, либо
// эмодзи-заглушка, если аватар не задан/не загрузился). size — px.
function getBotAvatarHtml(botId, size) {
    const info = getBotInfoCache(botId) || {};
    const s = size || 36;
    if (info.avatar_url) {
        return `<img class="bot-avatar-img" style="--bot-avatar-size:${s}px;" src="${escapeHtml(info.avatar_url)}"
            alt="" onerror="this.outerHTML=${jsStrAttr(`<span class="bot-avatar-fallback" style="--bot-avatar-size:${s}px;">🤖</span>`)};">`;
    }
    return `<span class="bot-avatar-fallback" style="--bot-avatar-size:${s}px;">🤖</span>`;
}

async function fetchBotCommands(bot) {
    try {
        const res = await fetch(normalizeBotBaseUrl(bot.url) + '/api/info', { cache: 'no-store' });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const data = await res.json();
        saveBotInfoCache(bot.id, {
            name: data.name || bot.name,
            description: data.description || '',
            commands: data.commands || {},
            avatar_url: data.avatar_url || '',
        });
        if (activeBotChatId === bot.id) {
            renderBotMenuPanel();
            updateBotStartUi();
            updateBotChatHeader(bot);
        }
    } catch (e) {
        // Бот недоступен / не отдаёт /api/info — просто оставляем то, что было в кэше.
    }
}

function updateBotChatHeader(bot) {
    document.getElementById('chatDetailName').textContent = bot.name;
    document.getElementById('chatDetailAvatar').innerHTML = getBotAvatarHtml(bot.id, 40);
    document.getElementById('chatDetailAvatar').style.background = '';
}

// Открывает чат с кастомным ботом прямо в #chatDetailSection — том же
// экране, что и обычные чаты с контактами/группами (а не в отдельном
// всплывающем окне, как раньше). currentChatId в этом режиме — строка
// вида "bot:<id>", а не число, поэтому весь код реальных чатов
// (send/opcode-и/сервер MAX) её просто не встречает — сравнения вида
// `chatsById[currentChatId]` для такого id ничего не найдут.
function openLocalBotChat(botId) {
    try {
        const bot = getCustomBots().find((b) => b.id === botId);
        if (!bot) {
            log('❌ Бот не найден (id=' + botId + ')', 'error');
            return;
        }
        closeSettingsModal();
        exitBotChatInlineMode(); // на случай повторного открытия другого бота
        currentChatId = 'bot:' + botId;
        import('./tg/mx-ui-chat-theme.js').then(({ paintChat }) => {
            if (activeBotChatId) paintChat(null);
        });
        activeBotChatId = botId;
        cancelReply();
        document.getElementById('chatsSection').classList.add('hidden');
        document.getElementById('chatDetailSection').classList.remove('hidden');
        hideBottomNav();

        updateBotChatHeader(bot);
        document.getElementById('chatDetailStatus').textContent = 'Кастомный бот';
        document.getElementById('chatIdLabel').textContent = '';

        // Элементы, актуальные только для настоящих чатов с сервером MAX.
        document.getElementById('e2eToggleWrap').style.display = 'none';
        document.getElementById('botWebAppBtn').classList.add('hidden');
        document.getElementById('replyPreviewBar').classList.add('hidden');
        document.getElementById('joinChatBtn').classList.add('hidden');
        document.getElementById('attachBtn').style.display = 'none';
        document.getElementById('botMenuBtn').style.display = '';
        document.getElementById('stickerBtn').style.display = 'none';
        document.getElementById('videoNoteBtn').style.display = 'none';
        document.getElementById('stickerPanel').style.display = 'none';
        document.getElementById('messageText').placeholder = 'Сообщение боту...';
        document.getElementById('messageText').value = '';
        updateComposerSendState();

        touchCustomBot(botId);
        document.getElementById('botMenuPanel').style.display = 'none';
        renderBotMenuPanel();
        updateBotStartUi();
        fetchBotCommands(bot);
    } catch (e) {
        log('❌ Ошибка открытия чата с ботом: ' + (e && e.message ? e.message : e), 'error');
        console.error('openLocalBotChat error', e);
    }
}

// Возвращает #chatDetailSection в обычный режим (чат с контактом/группой
// на сервере MAX) — вызывается перед открытием такого чата и при выходе
// из чата по кнопке «Назад», чтобы элементы бота (меню-кнопка ☰,
// reply-клавиатура, карточка «Запустить бота») не оставались висеть,
// если до этого был открыт чат с кастомным ботом.
// ══════════════════════════════════════════════════════════════════
// Видео-кружки (videoType: 1)
// Удержи 🔴 → запись, отпусти или нажми «Отправить» → upload → send
// ══════════════════════════════════════════════════════════════════
let _vnStream = null;
let _vnRecorder = null;
let _vnChunks = [];
let _vnTimerInterval = null;
let _vnSeconds = 0;
const VN_MAX_SECONDS = 60;

function initVideoNoteBtn() {
    const btn = document.getElementById('videoNoteBtn');
    if (!btn) return;

    // Touch: начать по touchstart, остановить по touchend
    btn.addEventListener(
        'touchstart',
        (e) => {
            e.preventDefault();
            _vnSetBtnPressed(true);
            startVideoNote();
        },
        { passive: false }
    );
    btn.addEventListener(
        'touchend',
        (e) => {
            e.preventDefault();
            _vnSetBtnPressed(false);
            stopVideoNote();
        },
        { passive: false }
    );
    btn.addEventListener(
        'touchcancel',
        (e) => {
            e.preventDefault();
            _vnSetBtnPressed(false);
            cancelVideoNote();
        },
        { passive: false }
    );

    // Мышь: click opens recorder (т.к. удержание мышью неудобно на мобиле
    // через браузер) — просто открывает экран, стоп по кнопке
    btn.addEventListener('click', () => {
        if (_vnState !== 'idle') return;
        startVideoNote();
    });
}

// Мгновенная визуальная обратная связь на нажатие кнопки — ДО того,
// как браузер вообще ответит на запрос доступа к камере (это может
// занять от десятков мс до пары секунд). Без этого при обычном
// быстром тапе (без намеренного удержания — подсказка про "удержи"
// из title на тач-устройствах не показывается вовсе) казалось, что
// нажатие вообще ни на что не влияет.
function _vnSetBtnPressed(pressed) {
    const btn = document.getElementById('videoNoteBtn');
    if (!btn) return;
    btn.style.transform = pressed ? 'scale(1.35)' : '';
    btn.style.filter = pressed ? 'drop-shadow(0 0 6px #e53935)' : '';
}

// Состояние записи кружка: idle → starting (ждём getUserMedia) →
// recording → снова idle. 'starting' нужен отдельно от 'recording',
// чтобы touchend, случившийся ДО того как камера успела ответить
// (обычный быстрый тап), не терялся молча — раньше stopVideoNote()
// в этот момент видел _vnRecorder === null и просто ничего не делал,
// а запись всё равно потом стартовала без участия пользователя
// (или подвисал открытый экран записи).
let _vnState = 'idle';
let _vnStopRequested = false;

async function startVideoNote() {
    if (_vnState !== 'idle') return;
    if (currentChatId == null || activeBotChatId) return;
    _vnState = 'starting';
    _vnStopRequested = false;
    try {
        _vnStream = await navigator.mediaDevices.getUserMedia({
            video: { facingMode: 'user', width: 480, height: 480 },
            audio: true,
        });
    } catch (e) {
        _vnState = 'idle';
        _vnSetBtnPressed(false);
        const msg = 'Нет доступа к камере/микрофону: ' + e.message;
        log('❌ ' + msg, 'error');
        // Не только в отладочную консоль — её может быть не видно.
        alert('❌ ' + msg);
        return;
    }

    if (_vnStopRequested) {
        // Отпустили кнопку ещё до того, как камера ответила —
        // отменяем, ничего не записывая и не показывая.
        _vnState = 'idle';
        _vnStream.getTracks().forEach((t) => t.stop());
        _vnStream = null;
        _vnSetBtnPressed(false);
        return;
    }

    _vnChunks = [];
    _vnSeconds = 0;
    const preview = document.getElementById('videoNotePreview');
    preview.srcObject = _vnStream;
    document.getElementById('videoNoteRecorder').style.display = 'flex';
    document.body.style.overflow = 'hidden';
    document.getElementById('videoNoteTimer').textContent = '0:00';

    const mime =
        ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm', 'video/mp4'].find((m) =>
            MediaRecorder.isTypeSupported(m)
        ) || 'video/webm';
    _vnRecorder = new MediaRecorder(_vnStream, { mimeType: mime });
    _vnRecorder.ondataavailable = (e) => {
        if (e.data.size > 0) _vnChunks.push(e.data);
    };
    _vnRecorder.onstop = () => _finishVideoNote(mime);
    _vnRecorder.start(200);
    _vnState = 'recording';
    _vnSetBtnPressed(false);

    _vnTimerInterval = setInterval(() => {
        _vnSeconds++;
        const m = Math.floor(_vnSeconds / 60),
            s = _vnSeconds % 60;
        document.getElementById('videoNoteTimer').textContent = `${m}:${s.toString().padStart(2, '0')}`;
        if (_vnSeconds >= VN_MAX_SECONDS) stopVideoNote();
    }, 1000);
}

function stopVideoNote() {
    if (_vnState === 'starting') {
        // Камера ещё не ответила — попросим остановиться сразу же,
        // как только (если) запись всё-таки успеет начаться.
        _vnStopRequested = true;
        return;
    }
    if (_vnState !== 'recording' || !_vnRecorder || _vnRecorder.state !== 'recording') return;
    clearInterval(_vnTimerInterval);
    _vnRecorder.stop();
    _vnState = 'idle';
}

function cancelVideoNote() {
    _vnStopRequested = true;
    _vnSetBtnPressed(false);
    clearInterval(_vnTimerInterval);
    if (_vnRecorder && _vnRecorder.state === 'recording') _vnRecorder.stop();
    _vnStream?.getTracks().forEach((t) => t.stop());
    _vnStream = null;
    _vnRecorder = null;
    _vnState = 'idle';
    document.getElementById('videoNoteRecorder').style.display = 'none';
    document.body.style.overflow = '';
}

async function _finishVideoNote(mime) {
    _vnStream?.getTracks().forEach((t) => t.stop());
    document.getElementById('videoNoteRecorder').style.display = 'none';
    document.body.style.overflow = '';

    if (!_vnChunks.length) return;
    const blob = new Blob(_vnChunks, { type: mime });
    _vnChunks = [];

    log('⏳ Загрузка кружка...', 'info');
    try {
        const fd = new FormData();
        fd.append('file', blob, 'videonote.webm');
        const resp = await fetch('/api/upload-file', { method: 'POST', body: fd });
        const data = await resp.json();
        if (!data.success || !data.token) {
            log('❌ ' + (data.error || 'Не удалось загрузить кружок'), 'error');
            return;
        }
        // videoType: 1 = кружок (см. sendVideoNoteMessage в Komet)
        send(64, {
            chatId: currentChatId,
            message: {
                cid: -Date.now(),
                isLive: false,
                detectShare: false,
                elements: [],
                attaches: [
                    {
                        _type: 'VIDEO',
                        videoType: 1,
                        token: data.token,
                        duration: _vnSeconds,
                        // wave — 80 нулевых байт, кодируем в base64 для передачи
                        // через JSON; bridge.py декодирует его обратно в bytes
                        // перед msgpack-сериализацией (иначе сервер MAX
                        // получает JSON-массив вместо binary и отклоняет пакет).
                        wave: btoa(String.fromCharCode(...new Uint8Array(80))),
                        __binary__: ['wave'],
                    },
                ],
            },
            notify: true,
        });
        log('✅ Кружок отправлен', 'success');
    } catch (e) {
        log('❌ Ошибка загрузки кружка: ' + e.message, 'error');
    }
}

// ══════════════════════════════════════════════════════════════════
// Истории — создание и публикация (storiesSend, opcode 215)
// ══════════════════════════════════════════════════════════════════
let _storyFile = null;
let _storyDataUrl = null;

function openStoryCreator() {
    _storyFile = null;
    _storyDataUrl = null;
    const prev = document.getElementById('storyCreatorPreview');
    prev.innerHTML = '<span style="color:rgba(255,255,255,.4);font-size:14px;">Выберите фото</span>';
    document.getElementById('storyCreator').style.display = 'flex';
    document.body.style.overflow = 'hidden';
}

function closeStoryCreator() {
    document.getElementById('storyCreator').style.display = 'none';
    document.body.style.overflow = '';
}

function onStoryFileChosen(input) {
    const file = input.files[0];
    if (!file) return;
    _storyFile = file;
    const reader = new FileReader();
    reader.onload = (e) => {
        _storyDataUrl = e.target.result;
        const prev = document.getElementById('storyCreatorPreview');
        prev.innerHTML = `<img src="${_storyDataUrl}" style="width:100%;height:100%;object-fit:cover;">`;
    };
    reader.readAsDataURL(file);
}

// Фото с телефона бывает HEIC/огромным — сервер такое может принять и
// тихо не опубликовать. Приводим к JPEG до 1080x1920.
function storyFileToJpeg(file) {
    return new Promise((resolve, reject) => {
        const url = URL.createObjectURL(file);
        const img = new Image();
        img.onload = () => {
            const k = Math.min(1, 1080 / img.width, 1920 / img.height);
            const c = document.createElement('canvas');
            c.width = Math.max(1, Math.round(img.width * k));
            c.height = Math.max(1, Math.round(img.height * k));
            c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
            URL.revokeObjectURL(url);
            c.toBlob((b) => (b ? resolve(b) : reject(new Error('не удалось сжать фото'))), 'image/jpeg', 0.9);
        };
        img.onerror = () => {
            URL.revokeObjectURL(url);
            reject(new Error('не удалось прочитать фото'));
        };
        img.src = url;
    });
}

let _storyBusy = false;
async function submitStory() {
    if (_storyBusy) return;
    if (!_storyFile) {
        mxToast('Выберите фото для истории');
        return;
    }
    _storyBusy = true;
    mxToast('Публикую историю…');
    try {
        let blob = _storyFile;
        try {
            blob = await storyFileToJpeg(_storyFile);
        } catch (e) {
            /* уйдёт исходный файл */
        }
        const fd = new FormData();
        fd.append('file', blob, 'story.jpg');
        fd.append('type', '1'); // type=1 — фото для истории (Komet: requestPhotoUploadUrl(type: 1))
        const resp = await fetch('/api/upload-photo', { method: 'POST', body: fd });
        let data = {};
        try {
            data = await resp.json();
        } catch (e) {
            /* не JSON */
        }
        if (!data.success || !data.photoToken) {
            mxToast('Не удалось загрузить фото: ' + (data.error || 'HTTP ' + resp.status));
            return;
        }
        // storiesSend (215): payload как в Komet StoriesModule._publishMedia;
        // expiration — миллисекунды (86400000 = 24 ч).
        const res = await apiCall(
            215,
            {
                stories: [
                    {
                        cid: Date.now(),
                        settings: 1, // 1 = видно всем, 2 = только контактам
                        media: { _type: 'PHOTO', photoToken: data.photoToken },
                        expiration: 86400000,
                    },
                ],
            },
            30000
        );
        if (!res.ok) {
            const pl = res.payload || {};
            mxToast(
                'Не удалось опубликовать: ' +
                    (pl.localizedMessage ||
                        pl.message ||
                        (res.error === 'timeout' ? 'нет ответа сервера' : 'ошибка сервера'))
            );
            return;
        }
        closeStoryCreator();
        handleStoriesSendResponse(res.payload);
        mxToast('История опубликована');
    } catch (e) {
        mxToast('Ошибка публикации истории: ' + e.message);
    } finally {
        _storyBusy = false;
    }
}

// Ответ сервера на storiesSend: применяем обновлённое кольцо и саму
// историю в локальный кэш (как Komet StoriesModule._publishMedia),
// иначе только что опубликованная история не появлялась бы в ленте
// до следующей полной перезагрузки/пуша.
function handleStoriesSendResponse(payload) {
    if (!payload) return;
    const preview = payload.storiesPreview;
    if (preview && preview.owner && preview.owner.ownerId) {
        _storiesPreviews[preview.owner.ownerId] = {
            owner: preview.owner,
            totalCount: preview.totalCount || 0,
            readCount: preview.readCount || 0,
            updateTime: preview.updateTime || 0,
        };
    }
    const rawStories = payload.stories;
    if (Array.isArray(rawStories)) {
        rawStories.forEach((story) => {
            const ownerId = story?.owner?.ownerId;
            if (!ownerId) return;
            if (!_peerStories[ownerId]) _peerStories[ownerId] = [];
            _peerStories[ownerId].push(story);
        });
    }
    renderStoriesFeed();
    log('✅ История опубликована', 'success');
}

function exitBotChatInlineMode() {
    if (!activeBotChatId) return;
    activeBotChatId = null;
    document.getElementById('botStartFooter').style.display = 'none';
    document.getElementById('botReplyKeyboard').style.display = 'none';
    document.getElementById('botMenuPanel').style.display = 'none';
    document.getElementById('attachBtn').style.display = '';
    document.getElementById('botMenuBtn').style.display = 'none';
    document.getElementById('stickerBtn').style.display = '';
    document.getElementById('videoNoteBtn').style.display = '';
    document.getElementById('e2eToggleWrap').style.display = '';
    document.getElementById('messageText').placeholder = 'Сообщение';
}

// Пока в чате нет ни одного сообщения — показываем стартовую карточку
// бота ("Что умеет этот бот?"), плавающую по центру области сообщений,
// и кнопку "Запустить бота" отдельным подвалом снизу — как в Telegram,
// вместо обычного поля ввода. После первого сообщения — обычный чат.
function updateBotStartUi() {
    if (!activeBotChatId) return;
    const container = document.getElementById('messagesList');
    const footer = document.getElementById('botStartFooter');
    const composer = document.getElementById('composerRow');
    const menuPanel = document.getElementById('botMenuPanel');
    const replyKeyboard = document.getElementById('botReplyKeyboard');
    const history = getBotChatHistory(activeBotChatId);
    if (!history.length) {
        container.classList.add('bot-start-active');
        footer.style.display = 'block';
        composer.classList.add('hidden');
        menuPanel.style.display = 'none';
        if (replyKeyboard) replyKeyboard.style.display = 'none';
    } else {
        container.classList.remove('bot-start-active');
        footer.style.display = 'none';
        composer.classList.remove('hidden');
        renderBotReplyKeyboard();
    }
    renderBotChatMessages();
}

// Клик по кнопке "Запустить бота" — отправляет /start, как первое
// сообщение при запуске бота в Telegram, и переключает UI на обычный чат.
function startBotChat() {
    sendBotChatMessage('/start');
}

// Показывает/скрывает панель команд бота (аналог кнопки "меню" в Telegram).
function toggleBotMenu() {
    const panel = document.getElementById('botMenuPanel');
    if (!panel) return;
    const show = panel.style.display === 'none';
    panel.style.display = show ? 'flex' : 'none';
    if (show) renderBotMenuPanel();
}
