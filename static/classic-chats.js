function showAuthenticatedUI() {
    document.getElementById('loginSection').classList.add('hidden');
    document.getElementById('chatsSection').classList.remove('hidden');
    document.getElementById('passwordSection').classList.add('hidden');
    showBottomNav();
    bottomNavGoChats();
    settingsMenu.refreshPage('account');
    // Загружаем ленту историй и папки чатов сразу после авторизации
    setTimeout(() => {
        try {
            loadStoriesFeed();
        } catch (e) {}
        try {
            loadFolders();
        } catch (e) {}
    }, 1500);
}

function showLoginUI() {
    document.getElementById('loginSection').classList.remove('hidden');
    document.getElementById('chatsSection').classList.add('hidden');
    document.getElementById('chatDetailSection').classList.add('hidden');
    document.getElementById('passwordSection').classList.add('hidden');
    hideBottomNav();
    document.getElementById('authStatus').textContent = '🔄 Требуется авторизация';
    document.getElementById('code').value = '';
    document.getElementById('password').value = '';
    hideLoadingOverlay();
    settingsMenu.refreshPage('account');
}

function send(opcode, payload) {
    if (!isConnected) {
        log('❌ Нет соединения', 'error');
        return;
    }
    apiTrackPlainSend(opcode);
    ws.send(JSON.stringify({ opcode, payload }));
}

fetch('avatars.json')
    .then((r) => (r.ok ? r.json() : {}))
    .then((data) => {
        metadataOverride = data;
        if (Object.keys(chatsById).length > 0) {
            renderChats({ chats: Object.values(chatsById), contacts: Object.values(contactsById) });
        }
    })
    .catch(() => {
        metadataOverride = {};
    });

// Сервер не присылает данные о ботах/собеседниках в общей синхронизации
// (только "настоящие" сохранённые контакты). Для диалогов, для которых
// нет ни локального оверрайда (avatars.json), ни данных из sync,
// дозапрашиваем имя/аватар отдельным запросом CONTACT_INFO (32),
// batched по всем недостающим id сразу — как это делает Komet
// (см. ContactInfoFetch в info_cache.dart).
function fetchMissingContactInfo() {
    const missing = new Set();
    Object.values(chatsById).forEach((chat) => {
        if (chat.type !== 'DIALOG' || chat.id === 0) return;
        const otherId = otherParticipantId(chat);
        if (otherId == null) return;
        if (contactsById[otherId]) return;
        if (metadataOverride[otherId]) return;
        if (requestedContactIds.has(otherId)) return;
        missing.add(otherId);
    });
    if (!missing.size) return;
    const ids = Array.from(missing);
    ids.forEach((id) => requestedContactIds.add(id));
    send(32, { contactIds: ids });
}

// Аналог fetchMissingContactInfo для владельцев историй в ленте —
// без этого кольца и просмотрщик показывают "Контакт #<id>" вместо
// настоящего имени, пока пользователь не откроет с ним обычный чат.
function ensureStoryOwnersContactsLoaded(ownerIds) {
    const missing = ownerIds.filter(
        (id) =>
            id != null &&
            id !== selfId &&
            !contactsById[id] &&
            !metadataOverride[id] &&
            !requestedContactIds.has(id)
    );
    if (!missing.length) return;
    missing.forEach((id) => requestedContactIds.add(id));
    send(32, { contactIds: missing });
}

function otherParticipantId(chat) {
    if (!chat || !chat.participants) return null;
    const ids = Object.keys(chat.participants).map(Number);
    if (selfId) {
        // ВАЖНО: если среди участников есть только сам selfId (метка
        // собеседника ещё не пришла), НЕЛЬЗЯ откатываться на ids[0] —
        // это и есть selfId, из-за чего свои же сообщения сравнивались
        // с собственной меткой прочтения и получали ✓✓ (прочитано)
        // ещё до того, как собеседник их вообще увидел.
        const other = ids.find((id) => id !== selfId);
        return other !== undefined ? other : null;
    }
    return ids.length ? ids[0] : null;
}

function contactOptions(contact) {
    return Array.isArray(contact?.options) ? contact.options : [];
}

function isBotContact(contact) {
    return contactOptions(contact).includes('BOT');
}

function isBotChat(chat) {
    if (!chat) return false;
    if (Array.isArray(chat.options) && chat.options.includes('BOT')) return true;
    if (chat.type === 'DIALOG') {
        const otherId = otherParticipantId(chat);
        if (metadataOverride[otherId]?.bot) return true;
        return isBotContact(contactsById[otherId]);
    }
    return false;
}

function botBadgeHtml() {
    return '<span class="bot-badge">Бот</span>';
}

// ========================================
// КОЛИЧЕСТВО УЧАСТНИКОВ/ПОДПИСЧИКОВ ПОД НАЗВАНИЕМ ЧАТА
// ========================================
// Сервер не присылает participantsCount в общей синхронизации чатов —
// как и в Komet (см. _loadParticipantsCount в chat_screen.dart), это
// отдельно дозапрашивается через CHAT_INFO (opcode 48) при открытии
// группы/канала и кэшируется по chatId.
let chatParticipantsCountCache = {};
let requestedChatInfoIds = new Set();

function pluralRu(n, one, few, many) {
    const mod10 = n % 10;
    const mod100 = n % 100;
    if (mod10 === 1 && mod100 !== 11) return one;
    if (mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)) return few;
    return many;
}

function participantsCountLabel(chat, count) {
    if (count == null) return '';
    if (chat.type === 'CHANNEL') {
        return count + ' ' + pluralRu(count, 'подписчик', 'подписчика', 'подписчиков');
    }
    return count + ' ' + pluralRu(count, 'участник', 'участника', 'участников');
}

// Обновляет строку под названием чата в шапке (если открыт именно
// этот groupovой/канальный чат) актуальным количеством участников.

// ========================================
// «Печатает…» (формат: Komet messages.dart sendTyping /
// chat_activity_store.dart). Отправка: MSG_TYPING 65
// {chatId, type} — подтверждённые в Komet типы 'STICKER' и 'FILE',
// для обычного набора текста беру 'TEXT' по аналогии (не нашёл явного
// вызова в Komet для простого текста, но на стороне получателя
// ЛЮБОЙ тип кроме 'STICKER' показывается как «Печатает…» — так что
// это не меняет видимое поведение, даже если сам тип не 1-в-1 как в
// оригинальном клиенте). Приём: NOTIF_TYPING 129 {chatId, userId,
// type}, TTL 6 секунд на запись, переотправка раз в 4 секунды, пока
// печатают (тайминги — из Komet).
// ========================================
const _typingByChat = new Map(); // chatId -> Map(userId -> {label, timer})
let _typingSendTimer = null;
let _typingLastSentAt = 0;

function typingLabelForType(type) {
    return type === 'STICKER' ? 'выбирает стикер…' : 'печатает…';
}

function markTypingActivity(chatId, userId, type) {
    if (userId === selfId) return;
    let users = _typingByChat.get(chatId);
    if (!users) {
        users = new Map();
        _typingByChat.set(chatId, users);
    }
    const entry = users.get(userId) || {};
    clearTimeout(entry.timer);
    entry.label = typingLabelForType(type);
    entry.timer = setTimeout(() => {
        users.delete(userId);
        if (!users.size) _typingByChat.delete(chatId);
        refreshTypingUi(chatId);
    }, 6000);
    users.set(userId, entry);
    refreshTypingUi(chatId);
}

function typingSummaryFor(chatId) {
    const users = _typingByChat.get(chatId);
    if (!users || !users.size) return null;
    const labels = Array.from(users.values()).map((e) => e.label);
    if (labels.length === 1) {
        const chat = chatsById[chatId];
        if (chat && chat.type === 'DIALOG') return labels[0][0].toUpperCase() + labels[0].slice(1);
        const [uid] = users.keys();
        const c = contactsById[uid];
        const nm = (c && (c.name || c.firstName)) || 'Участник';
        return `${nm} ${labels[0]}`;
    }
    return `${labels.length} участников печатают…`;
}

function refreshTypingUi(chatId) {
    const summary = typingSummaryFor(chatId);
    if (chatId === currentChatId) {
        const statusEl = document.getElementById('chatDetailStatus');
        if (statusEl) {
            if (summary) {
                statusEl.textContent = summary;
                statusEl.style.color = 'var(--tg-blue, #2481cc)';
            } else {
                statusEl.style.color = '';
                const chat = chatsById[chatId];
                if (chat) renderChatDetailStatus(chat);
            }
        }
    }
    const previewEl = document.querySelector(`.chat-item-wrap[data-chat-id="${chatId}"] .chat-preview`);
    if (previewEl) {
        if (summary) {
            previewEl.textContent = summary;
            previewEl.style.color = 'var(--tg-blue, #2481cc)';
        } else {
            previewEl.style.color = '';
            const chat = chatsById[chatId];
            if (chat) previewEl.textContent = chatPreview(chat);
        }
    }
}

// Пока поле ввода непусто — раз в 4 секунды шлём MSG_TYPING (как в
// Komet: Timer.periodic(4s)); как только очистили/отправили/ушли из
// чата — останавливаем, сервер сам погасит индикатор через TTL.
function notifyTypingActivity() {
    if (currentChatId == null) return;
    const now = Date.now();
    if (now - _typingLastSentAt < 3500) return; // не чаще, чем раз в ~4с
    _typingLastSentAt = now;
    send(65, { chatId: currentChatId, type: 'TEXT' });
}

function stopTypingActivity() {
    clearInterval(_typingSendTimer);
    _typingSendTimer = null;
    _typingLastSentAt = 0;
}

(function initTypingComposerHook() {
    const input = document.getElementById('messageText');
    if (!input) return;
    input.addEventListener('input', () => {
        if (!input.value.trim()) {
            stopTypingActivity();
            return;
        }
        if (!_typingSendTimer) {
            notifyTypingActivity();
            _typingSendTimer = setInterval(notifyTypingActivity, 4000);
        }
    });
})();

function clearTypingOnChatLeave() {
    stopTypingActivity();
}

function renderChatDetailStatus(chat) {
    const statusEl = document.getElementById('chatDetailStatus');
    if (!statusEl) return;
    if (isBotChat(chat)) {
        statusEl.textContent = '🤖 Бот';
        return;
    }
    if (chat.type === 'CHAT' || chat.type === 'CHANNEL') {
        const count =
            chatParticipantsCountCache[chat.id] ??
            (chat.participants ? Object.keys(chat.participants).length : null);
        statusEl.textContent = participantsCountLabel(chat, count);
        return;
    }
    statusEl.textContent = '';
}

function fetchChatParticipantsCount(chatId) {
    if (requestedChatInfoIds.has(chatId)) return;
    requestedChatInfoIds.add(chatId);
    send(48, { chatIds: [chatId] });
}

function stripHtml(html) {
    const d = document.createElement('div');
    d.innerHTML = html;
    return (d.textContent || d.innerText || '').trim();
}

function getBotWebAppInfo(chat) {
    if (!chat || chat.type !== 'DIALOG' || !isBotChat(chat)) return null;
    const botId = otherParticipantId(chat);
    if (!botId) return null;
    const contact = contactsById[botId] || {};
    const webApp = contact.webApp || contact.web_app;
    const menuBtn = contact.menuButton || contact.menu_button;
    const menuText =
        (menuBtn && typeof menuBtn === 'object' ? menuBtn.text : null) ||
        contact.menuButtonText ||
        contact.webAppTitle;
    const deeplink = parseWebAppDeeplink(webApp);
    let title = menuText;
    if (!title) {
        const botName = stripHtml(chatDisplayName(chat));
        title = botName ? `Открыть «${botName.slice(0, -3)}»` : 'Открыть приложение';
    }
    return {
        botId,
        title,
        startParam: deeplink.startParam || '',
        chatId: chat.id,
    };
}

function updateBotWebAppButton(chat) {
    const btn = document.getElementById('botWebAppBtn');
    const info = chat ? getBotWebAppInfo(chat) : null;
    if (!info) {
        btn.classList.add('hidden');
        return;
    }
    document.getElementById('botWebAppBtnText').textContent = info.title;
    btn.classList.remove('hidden');
}

function openBotWebApp() {
    const chat = chatsById[currentChatId];
    const info = getBotWebAppInfo(chat);
    if (!info) return;
    openMiniAppViaServer(info.botId, {
        title: info.title,
        startParam: info.startParam,
        chatId: info.chatId,
    });
}

// Резолвит отображаемое имя из массива names контакта/бота.
// Приоритет: CUSTOM (имя из контактов — то, что задал сам пользователь
// в своей адресной книге / переименовал вручную) > ONEME (имя,
// заданное собеседником в самом MAX) > первая запись с непустым
// именем (обычно это как раз display-имя, заданное при регистрации —
// актуально для ботов, у которых нет ни CUSTOM, ни ONEME записи).
// ВАЖНО: раньше здесь стоял жёсткий фильтр только по CUSTOM/ONEME —
// это ломало имена ботов (падало в "Контакт #id"). Потом фильтр
// заменили на "первая непустая запись ИЛИ ONEME", но по ошибке
// потеряли ветку CUSTOM — из-за этого личные контакты с сохранённым
// именем в адресной книге стали показывать display-имя вместо
// сохранённого. Сейчас проверяются все три варианта по порядку.
function bestNameFromNames(names) {
    if (!Array.isArray(names) || !names.length) return null;

    const labelOf = (n) =>
        (n.name && String(n.name).trim()) || `${n.firstName || ''} ${n.lastName || ''}`.trim();

    let custom = null;
    let oneme = null;
    let firstLabel = null;
    for (const n of names) {
        if (!n) continue;
        const label = labelOf(n);
        if (!label) continue;
        if (firstLabel === null) firstLabel = label;
        if (custom === null && n.type === 'CUSTOM') custom = label;
        if (oneme === null && n.type === 'ONEME') oneme = label;
    }
    return custom || oneme || firstLabel;
}

function chatDisplayName(chat) {
    const otherId = chat.type === 'DIALOG' ? otherParticipantId(chat) : chat.id;
    const meta = metadataOverride[otherId];
    let name;
    if (chat.type === 'DIALOG') {
        if (chat.id === 0) {
            name = 'Избранное';
        } else if (meta && meta.name) {
            name = meta.name;
        } else {
            const contact = contactsById[otherId];
            name = (contact && bestNameFromNames(contact.names)) || 'Контакт #' + otherId;
        }
    } else {
        if (meta && meta.name) {
            name = meta.name;
        } else {
            name = chat.title || 'Без названия';
        }
    }
    const optionsSource = chat.type === 'DIALOG' ? contactsById[otherId]?.options : chat.options;
    const officialFromServer = Array.isArray(optionsSource) && optionsSource.includes('OFFICIAL');
    const verified = officialFromServer || (meta && meta.verified === true);
    const botMark = isBotChat(chat) ? botBadgeHtml() : '';
    return (
        name +
        botMark +
        (verified
            ? ' <span class="verified-badge" style="display: inline-flex; align-items: center; vertical-align: middle;"><svg xmlns="http://w3.org" fill="none" viewBox="0 0 12 12" style="width: 14px; height: 14px;"><g clip-path="url(#clip0_71_614)"><path fill="#1d9bf0" fill-rule="evenodd" d="M.269 5.27a1.125 1.125 0 0 0 0 1.46l.8.938c.153.18.246.404.264.64l.098 1.229c.044.55.482.988 1.032 1.032l1.229.098c.236.018.46.111.64.265l.938.8c.42.358 1.04.358 1.46 0l.938-.8c.18-.154.404-.247.64-.265l1.229-.098c.55-.044.988-.482 1.032-1.032l.098-1.229c.018-.236.111-.46.265-.64l.8-.938a1.125 1.125 0 0 0 0-1.46l-.8-.938a1.12 1.12 0 0 1-.265-.64l-.098-1.229a1.125 1.125 0 0 0-1.032-1.032l-1.229-.098a1.13 1.13 0 0 1-.64-.265l-.938-.8a1.125 1.125 0 0 0-1.46 0l-.938.8c-.18.154-.404.247-.64.265l-1.229.098c-.55.044-.988.482-1.032 1.032l-.098 1.229c-.018.236-.111.46-.265.64z" clip-rule="evenodd"></path><path fill="#fff" d="M8.957 4.168a.603.603 0 0 1 0 .852L5.582 8.395a.603.603 0 0 1-.852 0L3.163 6.828a.603.603 0 1 1 .852-.852l1.14 1.14 2.95-2.948a.603.603 0 0 1 .852 0"></path></g><defs><clipPath id="clip0_71_614"><path fill="#fff" d="M0 0h12v12H0z"></path></clipPath></defs></svg></span>'
            : '')
    );
}

function avatarGradient(seed) {
    const str = String(seed ?? '0');
    let h = 0;
    for (let i = 0; i < str.length; i++) {
        h = (h * 31 + str.charCodeAt(i)) >>> 0;
    }

    // 1. Оставляем базовые оттенки
    const hue1 = h % 360;
    const hue2 = (hue1 + 21 + (h % 90)) % 360;

    // 2. ФОРМУЛА НЕОНОВОЙ ЯРКОСТИ (Идеальный диапазон 50% - 65% для сочности)
    // Для вашего seed (h % 13 = 11): 50 + 11 = 61% (самый сочный, "горящий" неон)
    const lightness1 = 50 + (h % 13);

    // Для второй точки делаем контрастный темный неон (около 30-35% яркости)
    // Для вашего seed (h % 11 = 4): 30 + 4 = 34% (глубокий, светящийся в темноте оттенок)
    const lightness2 = 30 + (h % 11);

    // Включаем 100% насыщенность (saturation) для ядовитого эффекта
    return `linear-gradient(135deg, hsl(${hue1},100%,${lightness1}%), hsl(${hue2},100%,${lightness2}%))`;
}

// Цвет имени отправителя над сообщением в группах — стабильный на
// основе id (тот же hash, что и avatarGradient), но сплошной цвет,
// а не градиент, и с яркостью, читаемой на любом фоне бабла.
function senderNameColor(seed) {
    const str = String(seed ?? '0');
    let h = 0;
    for (let i = 0; i < str.length; i++) {
        h = (h * 31 + str.charCodeAt(i)) >>> 0;
    }
    const hue = h % 360;
    return `hsl(${hue}, 70%, 50%)`;
}

function getInitials(name) {
    const parts = String(name || '')
        .trim()
        .split(/\s+/)
        .filter(Boolean);
    if (!parts.length) return '?';
    if (parts.length === 1) return parts[0].charAt(0).toUpperCase();
    return (parts[0].charAt(0) + parts[1].charAt(0)).toUpperCase();
}

// Имя участника группы по его id (аналог chatDisplayName, но для
// «сырого» userId из chat.participants, а не для целого chat/DIALOG).
// Единое форматирование "последний раз был(а) в сети" — использует
// presenceById[id].seen (эпоха в мс, приходит от сервера в opcode 132
// и в общем presence-снапшоте). Используется и в списке участников
// группы, и в мини-профиле, и в шапке личного чата.
function formatLastSeen(seenMs) {
    if (!seenMs) return '';
    // Защита от рассинхрона единиц: если сервер вдруг прислал
    // секунды вместо миллисекунд (значение до ~2001 года в мс-эпохе),
    // домножаем — иначе дата «улетает» в 1970-й и текст выглядит
    // сломанным вместо реального времени последнего захода.
    if (seenMs < 10000000000) seenMs *= 1000;
    const diffMs = Date.now() - seenMs;
    if (diffMs < 0) return 'был(а) в сети только что';
    const diffMin = Math.floor(diffMs / 60000);
    if (diffMin < 1) return 'был(а) в сети только что';
    if (diffMin < 60) return `был(а) в сети ${diffMin} мин. назад`;
    const diffH = Math.floor(diffMin / 60);
    if (diffH < 24) return `был(а) в сети ${diffH} ч. назад`;
    const diffD = Math.floor(diffH / 24);
    if (diffD === 1) return 'был(а) в сети вчера';
    if (diffD < 7) return `был(а) в сети ${diffD} дн. назад`;
    const d = new Date(seenMs);
    return 'был(а) в сети ' + d.toLocaleDateString();
}

// Текст статуса "в сети / был(а) в сети ..." для конкретного id —
// общая функция, чтобы не дублировать одну и ту же логику в трёх
// разных местах рендера (список участников, мини-профиль, шапка чата).
function presenceStatusText(id) {
    const p = presenceById[id];
    if (!p) return '';
    if (p.online) return '🟢 в сети';
    return p.seen ? '⚪ ' + formatLastSeen(p.seen) : '';
}

function memberDisplayName(id) {
    if (id === selfId) return 'Вы';
    const meta = metadataOverride[id];
    if (meta && meta.name) return meta.name;
    const contact = contactsById[id];
    const name = contact && bestNameFromNames(contact.names);
    if (name) return name;
    return 'Контакт #' + id;
}

function memberAvatarUrl(id) {
    const meta = metadataOverride[id];
    if (meta && meta.avatar) {
        // Явно заданный пользователем аватар (например, data: URL) —
        // не кэшируем по id, он и так стабилен/локален.
        return meta.avatar.startsWith('http') ? '/img?url=' + encodeURIComponent(meta.avatar) : meta.avatar;
    }
    // Если для этого id уже есть стабильный URL — используем именно
    // его, а не пересобираем заново из contact.baseUrl: так браузер
    // всегда обращается к одному и тому же адресу и реально кэширует
    // картинку, вместо повторной закачки при каждом обновлении
    // подписанного токена в contact.baseUrl. Раз в неделю всё же
    // обновляем URL — на случай, если человек сменил фото.
    const AVATAR_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
    const cached = avatarUrlCache[id];
    if (cached && Date.now() - (cached.ts || 0) < AVATAR_CACHE_TTL_MS) {
        return cached.url;
    }
    const contact = contactsById[id];
    if (contact?.baseUrl) {
        const url = '/img?url=' + encodeURIComponent(contact.baseUrl);
        avatarUrlCache[id] = { url, ts: Date.now() };
        persistAvatarUrlCache();
        return url;
    }
    // Не смогли получить свежий baseUrl (контакт ещё не дозагружен) —
    // лучше показать чуть устаревший, но кэшированный аватар, чем
    // ничего, пока не придёт ответ opcode 32.
    return cached ? cached.url : null;
}

// Список участников группы, отсортированный: сначала админы, затем
// остальные по времени вступления (как во «Участниках» в Телеграме).
function renderGroupMembersHtml(chat) {
    if (!chat || !chat.participants) return '';
    const adminIds = new Set(Object.keys(chat.adminParticipants || {}).map(Number));
    const ownerId = chat.owner;
    const ids = Object.keys(chat.participants).map(Number);
    ids.sort((a, b) => {
        const aRank = a === ownerId ? 0 : adminIds.has(a) ? 1 : 2;
        const bRank = b === ownerId ? 0 : adminIds.has(b) ? 1 : 2;
        if (aRank !== bRank) return aRank - bRank;
        return (chat.participants[a] || 0) - (chat.participants[b] || 0);
    });

    const rows = ids
        .map((id) => {
            const name = escapeHtml(memberDisplayName(id));
            const avatarUrl = memberAvatarUrl(id);
            const statusText = presenceStatusText(id);
            const roleBadge =
                id === ownerId
                    ? '<span class="member-role-badge owner">владелец</span>'
                    : adminIds.has(id)
                      ? '<span class="member-role-badge admin">админ</span>'
                      : '';
            const avatarHtml = avatarUrl
                ? `<img src="${avatarUrl}" alt="" onerror="this.style.display='none';this.parentElement.textContent='${getInitials(memberDisplayName(id))}'">`
                : getInitials(memberDisplayName(id));
            const avatarBg = avatarUrl ? '' : `style="background:${avatarGradient(id)}"`;
            return `
        <div class="chat-profile-option member-row" data-member-id="${id}">
            <div class="member-avatar" ${avatarBg}>${avatarHtml}</div>
            <div class="member-info">
                <div class="member-name">${name}${roleBadge}</div>
                ${statusText ? `<div class="member-status">${statusText}</div>` : ''}
            </div>
        </div>`;
        })
        .join('');

    return `
    <div style="display:flex;gap:4px;padding:6px 8px;border-bottom:1px solid var(--tg-border,#eee);">
        <button class="chat-media-tab active" style="cursor:default;">Участники</button>
        <button class="chat-media-tab" onclick="openChatMediaModal(${chat.id},'media')">Медиа</button>
        <button class="chat-media-tab" onclick="openChatMediaModal(${chat.id},'files')">Файлы</button>
    </div>
    <div class="chat-profile-members-header">Участники (${ids.length})</div>
    <div id="chatProfileMembersList">${rows}</div>
    <hr class="chat-profile-divider">
`;
}

// Дозапрашивает профили участников, которых ещё нет в contactsById
// (аналог fetchMissingContactInfo, но по конкретному списку id группы).
function ensureGroupMembersLoaded(chat) {
    if (!chat || !chat.participants) return;
    const missing = Object.keys(chat.participants)
        .map(Number)
        .filter(
            (id) =>
                id !== selfId && !contactsById[id] && !metadataOverride[id] && !requestedContactIds.has(id)
        );
    if (!missing.length) return;
    missing.forEach((id) => requestedContactIds.add(id));
    send(32, { contactIds: missing });
}

// Перерисовывает список участников, если сейчас открыт профиль этой же группы
// (вызывается после того, как пришли недостающие профили с сервера).
// Обновляет имя и аватар отправителя у уже отрисованных сообщений в
// текущем списке — вызывается, когда с сервера приходят недостающие
// профили участников (opcode 32), чтобы «Контакт #id» заменился на
// настоящее MAX-имя без необходимости перезаходить в чат.
function refreshVisibleMessageSenders() {
    const rows = document.querySelectorAll('#messagesList .msg-bubble[data-sender-id]');
    rows.forEach((row) => {
        const id = Number(row.dataset.senderId);
        const name = memberDisplayName(id);
        const avatarUrl = memberAvatarUrl(id);
        const nameEl = row.querySelector('.msg-sender-name');
        if (nameEl) nameEl.textContent = name;
        const avatarEl = row.querySelector('.msg-avatar');
        if (avatarEl) {
            avatarEl.title = name;
            if (avatarUrl) {
                avatarEl.style.background = '';
                avatarEl.innerHTML = `<img src="${avatarUrl}" alt="" onerror="this.style.display='none';this.parentElement.textContent='${escapeHtml(getInitials(name))}'">`;
            } else {
                avatarEl.style.background = avatarGradient(id);
                avatarEl.textContent = getInitials(name);
            }
        }
    });
}

function refreshChatProfileMembersIfOpen() {
    if (!document.getElementById('chatProfileModal').classList.contains('active')) return;
    const chat = chatsById[chatProfileChatId];
    if (!chat || chat.type !== 'CHAT') return;
    const container = document.getElementById('chatProfileMembersList');
    if (!container) return;
    const wrapper = document.createElement('div');
    wrapper.innerHTML = renderGroupMembersHtml(chat);
    const newList = wrapper.querySelector('#chatProfileMembersList');
    if (newList) container.innerHTML = newList.innerHTML;
    const headerEl = container.previousElementSibling;
    const newHeader = wrapper.querySelector('.chat-profile-members-header');
    if (headerEl && headerEl.classList.contains('chat-profile-members-header') && newHeader) {
        headerEl.textContent = newHeader.textContent;
    }
}

function chatAvatarUrl(chat) {
    if (chat.type === 'DIALOG' && chat.id === 0) {
        return '/assets/favorite.png';
    }
    const otherId = chat.type === 'DIALOG' ? otherParticipantId(chat) : chat.id;
    const meta = metadataOverride[otherId];
    if (meta && meta.avatar) {
        return meta.avatar.startsWith('http') ? '/img?url=' + encodeURIComponent(meta.avatar) : meta.avatar;
    }
    if (chat.baseIconUrl) return '/img?url=' + encodeURIComponent(chat.baseIconUrl);
    if (chat.type === 'DIALOG' && chat.id !== 0) {
        const contact = contactsById[otherId];
        if (contact?.baseUrl) return '/img?url=' + encodeURIComponent(contact.baseUrl);
    }
    return null;
}

function escapeHtml(s) {
    const d = document.createElement('div');
    d.textContent = s;
    return d.innerHTML;
}

// ========================================
// ТЕКСТ СООБЩЕНИЙ: разметка MAX (elements: MONOSPACED/STRONG/HEADING/...)
// + фолбэк на markdown ``` для кастомных ботов + ссылки/упоминания
// ========================================
//
// Реальные сообщения MAX (в т.ч. от встроенных ботов вроде GigaChat)
// размечаются НЕ через markdown-символы в тексте, а через отдельный
// массив `elements`: [{ type: 'MONOSPACED'|'STRONG'|'HEADING'|..., from, length }],
// где from/length — смещения в исходном m.text (индексы UTF-16 code unit,
// как и обычная длина JS-строки). Если elements нет (например, у
// кастомных ботов, отвечающих обычным текстом) — используется прежний
// markdown-парсинг ``` код ``` .

function buildMessageTextHtml(m) {
    const text = m.text || '';
    if (Array.isArray(m.elements) && m.elements.length) {
        return renderTextWithMaxElements(text, m.elements);
    }
    return renderPlainMessageText(text);
}

// Ссылки на max.ru, обычные http(s)-ссылки и @упоминания — общая логика,
// применяется только к «простым» (неразмеченным) кускам текста.
function linkifyPlainSegment(escapedSegment) {
    let out = escapedSegment;
    const maxLinkRegex = /(https?:\/\/(?:www\.)?max\.ru\/[^\s<>"']+)/gi;
    out = out.replace(maxLinkRegex, function (url) {
        return `<span class="mention-link" onclick="resolveMaxLink('${url.replace(/'/g, "\\'")}')">${url}</span>`;
    });
    const urlRegex = /(https?:\/\/[^\s<>"']+)/gi;
    out = out.replace(urlRegex, function (url) {
        if (/max\.ru\//i.test(url)) return url; // уже обработано выше
        return `<a href="${url}" target="_blank" rel="noopener noreferrer" style="color:#007bff;text-decoration:underline;">${url}</a>`;
    });
    const mentionRegex = /(^|[^\w@/])@([A-Za-z][A-Za-z0-9_]{2,31})/g;
    out = out.replace(mentionRegex, function (full, pre, username) {
        return `${pre}<span class="mention-link" onclick="handleMentionClick('${username.replace(/'/g, "\\'")}')">@${username}</span>`;
    });
    return out;
}

// Прежний путь: обычный текст (например, от кастомного бота), в котором
// ``` код ``` — единственный источник разметки.
function renderPlainMessageText(text) {
    let processedText = escapeHtml(text);
    const { text: textWithoutCode, blocks: codeBlocks } = extractCodeBlocks(processedText);
    processedText = linkifyPlainSegment(textWithoutCode);
    processedText = reinsertCodeBlocks(processedText, codeBlocks);
    return processedText;
}

// Новый путь: реальный формат MAX с массивом elements.
function renderTextWithMaxElements(text, elements) {
    const els = elements
        .filter((e) => e && typeof e.from === 'number' && typeof e.length === 'number' && e.length > 0)
        .sort((a, b) => a.from - b.from || b.length - a.length);

    let html = '';
    let pos = 0;
    els.forEach((el) => {
        const start = el.from;
        const end = el.from + el.length;
        // Защита от некорректных/пересекающихся диапазонов — пропускаем,
        // если элемент выходит за пределы текста или залезает на предыдущий.
        if (start < pos || end > text.length || end <= start) return;
        html += linkifyPlainSegment(escapeHtml(text.slice(pos, start)));
        html += wrapMaxElement(el, text.slice(start, end));
        pos = end;
    });
    html += linkifyPlainSegment(escapeHtml(text.slice(pos)));
    return html;
}

function wrapMaxElement(el, rawInner) {
    const inner = escapeHtml(rawInner);
    switch (String(el.type || '').toUpperCase()) {
        case 'MONOSPACED':
            return `<code class="msg-inline-code">${inner}</code>`;
        case 'STRONG':
        case 'BOLD':
            return `<b>${inner}</b>`;
        case 'EMPHASIZED':
        case 'ITALIC':
            return `<i>${inner}</i>`;
        case 'STRIKETHROUGH':
        case 'STRIKE':
            return `<s>${inner}</s>`;
        case 'UNDERLINE':
            return `<u>${inner}</u>`;
        case 'HEADING':
            return `<div class="msg-heading">${inner}</div>`;
        case 'LINK': {
            const url = el.url || el.link || '';
            return url
                ? `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer" style="color:#007bff;text-decoration:underline;">${inner}</a>`
                : inner;
        }
        default:
            // Неизвестный тип разметки — показываем как обычный текст,
            // чтобы сообщение не потерялось из-за нового/незнакомого типа.
            return inner;
    }
}

// ========================================
// MARKDOWN: блоки кода ```lang ... ``` с подсветкой языка и кнопкой «Копировать»
// ========================================
//
// Работает поверх уже escapeHtml()-нутого текста (обратные кавычки не
// экранируются, поэтому регэксп по ним безопасно матчится). Блоки кода
// вырезаются и заменяются на плейсхолдеры ДО обработки ссылок/упоминаний,
// чтобы их содержимое не превращалось в кликабельные ссылки, а затем
// подставляются обратно уже готовым HTML.
function extractCodeBlocks(escapedText) {
    const codeBlockRegex = /```([a-zA-Z0-9_+#.-]*)[ \t]*\r?\n?([\s\S]*?)```/g;
    const blocks = [];
    const text = escapedText.replace(codeBlockRegex, (match, lang, code) => {
        const trimmedCode = code.replace(/\r?\n$/, '');
        const langLabel = (lang || '').trim();
        blocks.push(renderCodeBlockHtml(langLabel, trimmedCode));
        return `\u0000CODEBLOCK${blocks.length - 1}\u0000`;
    });
    return { text, blocks };
}

function reinsertCodeBlocks(text, blocks) {
    return text.replace(/\u0000CODEBLOCK(\d+)\u0000/g, (m, idx) => blocks[Number(idx)] || '');
}

function renderCodeBlockHtml(langLabel, codeHtml) {
    const displayLang = langLabel || 'text';
    return `<div class="msg-code-block">
        <div class="msg-code-header">
            <span class="msg-code-lang">${escapeHtml(displayLang)}</span>
            <button type="button" class="msg-code-copy" onclick="copyCodeBlock(this)">${icon('copy', 13)} Копировать</button>
        </div>
        <pre class="msg-code-pre"><code class="msg-code-content language-${escapeHtml(displayLang)}">${codeHtml}</code></pre>
    </div>`;
}

function copyCodeBlock(btn) {
    const block = btn.closest('.msg-code-block');
    const codeEl = block && block.querySelector('code');
    if (!codeEl) return;
    const text = codeEl.textContent;
    const done = () => {
        const original = btn.textContent;
        btn.textContent = '✅ Скопировано';
        btn.classList.add('copied');
        setTimeout(() => {
            btn.textContent = original;
            btn.classList.remove('copied');
        }, 1500);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard
            .writeText(text)
            .then(done)
            .catch(() => {
                log('❌ Не удалось скопировать код', 'error');
            });
    } else {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        try {
            document.execCommand('copy');
            done();
        } catch (e) {
            log('❌ Не удалось скопировать код', 'error');
        }
        document.body.removeChild(ta);
    }
}
async function downloadFileAttach(linkEl) {
    const fileId = linkEl.dataset.fileId;
    const messageId = linkEl.dataset.msgId2;
    const chatId = linkEl.dataset.chatId;
    const fileName = linkEl.querySelector('.file-card-name')?.textContent || 'file';

    const originalHtml = linkEl.innerHTML;
    linkEl.innerHTML = '<span class="file-card-name">⏳ Получаю ссылку...</span>';

    try {
        const res = await fetch('/api/file-url', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ fileId, messageId, chatId }),
        });
        const data = await res.json();
        if (!res.ok || !data.url) {
            log('❌ Не удалось получить ссылку на файл: ' + (data.error || res.status), 'error');
            linkEl.innerHTML = originalHtml;
            return;
        }
        const a = document.createElement('a');
        a.href = data.url;
        a.download = fileName;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        document.body.appendChild(a);
        a.click();
        a.remove();
    } catch (e) {
        log('❌ Ошибка получения ссылки на файл: ' + e, 'error');
    } finally {
        linkEl.innerHTML = originalHtml;
    }
}

function handleAvatarError(img) {
    img.style.display = 'none';
    const parent = img.parentElement;
    if (parent && parent.classList.contains('chat-avatar')) {
        parent.textContent = parent.dataset.initials || '?';
        if (parent.dataset.avatarSeed) {
            parent.style.background = avatarGradient(parent.dataset.avatarSeed);
        }
    }
}

function hexPreviewToDataUrl(hex) {
    try {
        const bytes = new Uint8Array(hex.length / 2);
        for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.substr(i * 2, 2), 16);
        let binary = '';
        bytes.forEach((b) => (binary += String.fromCharCode(b)));
        return 'data:image/webp;base64,' + btoa(binary);
    } catch (e) {
        return null;
    }
}
