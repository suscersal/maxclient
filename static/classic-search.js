// ========================================
// ЛОКАЛЬНЫЙ ПОИСК ПО ЧАТАМ И КОНТАКТАМ
//
// В отличие от peopleSearchPanel (запросы к серверу по номеру/юзернейму),
// это чисто клиентский фильтр по уже загруженным chatsById/contactsById —
// сервер при синке чатов (opcode 19) и так присылает contacts вместе
// с chats, так что искать можно без лишних запросов.
// ========================================
let chatsSortedCache = [];
let chatFilterQuery = '';

function normalizeSearchText(s) {
    return String(s || '')
        .toLowerCase()
        .trim();
}

function stripHtmlText(html) {
    const d = document.createElement('div');
    d.innerHTML = html;
    return (d.textContent || d.innerText || '').trim();
}

function contactSearchStrings(contact) {
    if (!contact) return [];
    const names = Array.isArray(contact.names) ? contact.names : [];
    const strs = [];
    names.forEach((n) => {
        if (n.name) strs.push(n.name);
        if (n.firstName) strs.push(n.firstName);
        if (n.lastName) strs.push(n.lastName);
        // Добавляем полное имя, собранное из firstName + lastName
        if (n.firstName && n.lastName) {
            strs.push(n.firstName + ' ' + n.lastName);
        }
    });
    if (contact.phone != null) strs.push(String(contact.phone));
    return strs;
}

function chatSearchStrings(chat) {
    const strs = [stripHtmlText(chatDisplayName(chat))];
    const otherId = chat.type === 'DIALOG' ? otherParticipantId(chat) : null;
    if (otherId != null) {
        const contact = contactsById[otherId];
        if (contact) {
            // Добавляем все возможные варианты имени
            const names = Array.isArray(contact.names) ? contact.names : [];
            names.forEach((n) => {
                if (n.name) strs.push(n.name);
                if (n.firstName) strs.push(n.firstName);
                if (n.lastName) strs.push(n.lastName);
                if (n.firstName && n.lastName) {
                    strs.push(n.firstName + ' ' + n.lastName);
                }
            });
            if (contact.phone != null) strs.push(String(contact.phone));
        }
    }
    return strs;
}

function textMatchesQuery(strs, q, qDigits) {
    return strs.some((s) => {
        const norm = normalizeSearchText(s);
        if (norm.includes(q)) return true;
        if (qDigits && qDigits.length >= 3) {
            const digits = norm.replace(/[^\d]/g, '');
            if (digits && digits.includes(qDigits)) return true;
        }
        return false;
    });
}

function hasDialogWithContact(contactId) {
    for (const id in chatsById) {
        if (chatsById[id].type === 'DIALOG' && otherParticipantId(chatsById[id]) === contactId) return true;
    }
    return false;
}

// Строка списка для кастомного бота (добавлен вручную или из GitHub-реестра) —
// выглядит и ведёт себя как обычный чат с контактом: попадает в общий
// список (см. renderChatsList), по клику открывается в
// #chatDetailSection тем же способом, что и чаты с сервером MAX
// (см. openLocalBotChat).
function customBotSearchStrings(bot) {
    return [bot.name, bot.url];
}

function buildCustomBotItemEl(bot) {
    const el = document.createElement('div');
    el.className = 'chat-item';
    el.dataset.botId = bot.id;
    const initial = getInitials(bot.name);
    const history = getBotChatHistory(bot.id);
    const last = history.length ? history[history.length - 1] : null;
    const preview = last
        ? (last.role === 'user' ? 'Вы: ' : '') + last.text.replace(/\n+/g, ' ').slice(0, 60)
        : 'Кастомный бот · нажмите, чтобы написать';
    el.innerHTML = `
        <div class="chat-avatar" data-initials="${initial}" style="background:${avatarGradient(bot.id)};">🤖</div>
        <div class="chat-info">
            <div class="chat-name">${escapeHtml(bot.name)}</div>
            <div class="chat-preview">${escapeHtml(preview)}</div>
        </div>
    `;
    el.onclick = () => openLocalBotChat(bot.id);
    return el;
}

// Строка списка для контакта, с которым ещё нет чата — по клику
// открывает/создаёт диалог (та же логика, что у peopleSearchPanel).
function buildContactItemEl(contact) {
    const name = contactNameFromPayload(contact);
    const el = document.createElement('div');
    el.className = 'chat-item';
    el.dataset.contactId = contact.id;
    const avatarUrl = contact.baseUrl ? '/img?url=' + encodeURIComponent(contact.baseUrl) : null;
    const initial = getInitials(name);
    const avatarHtml = avatarUrl
        ? `<img src="${avatarUrl}" alt="" loading="lazy" onerror="handleAvatarError(this)">`
        : initial;
    const avatarBg = avatarUrl ? '' : `background:${avatarGradient(contact.id)};`;
    el.innerHTML = `
        <div class="chat-avatar" data-initials="${initial}" data-avatar-seed="${contact.id}" style="${avatarBg}">${avatarHtml}</div>
        <div class="chat-info">
            <div class="chat-name">${escapeHtml(name)}</div>
            <div class="chat-preview">Контакт · нажмите, чтобы написать</div>
        </div>
    `;
    el.onclick = () => openOrCreateDialogWithContact(contact);
    return el;
}

// ----------------------------------------
// Локальные контакты телефона (мост AndroidContacts из MainActivity).
// Разрешение READ_CONTACTS уже объявлено в манифесте, но запрашивать
// его в рантайме нужно явно — и делаем это лениво, при первом
// обращении к локальному поиску, а не при каждом запуске приложения.
// ----------------------------------------
let localPhoneContacts = [];
let localPhoneContactsRequested = false;

function hasAndroidContactsBridge() {
    return typeof AndroidContacts !== 'undefined' && AndroidContacts.isAvailable();
}

// Дёргается из MainActivity.notifyContactsPermissionResult() после
// ответа пользователя на системный диалог разрешения.
window.onAndroidContactsPermissionResult = function (granted) {
    if (granted) {
        loadLocalPhoneContacts();
    } else {
        log('❌ Нет доступа к контактам телефона — локальный поиск ограничен контактами MAX', 'info');
    }
};

function loadLocalPhoneContacts() {
    if (!hasAndroidContactsBridge()) return;
    try {
        const raw = AndroidContacts.getContacts();
        const parsed = JSON.parse(raw || '[]');
        localPhoneContacts = Array.isArray(parsed) ? parsed : [];
        log(`📱 Загружено ${localPhoneContacts.length} контактов из телефона`, 'success');
    } catch (e) {
        localPhoneContacts = [];
    }
    updateRevokeContactsButton();
    renderChatsList();
}

// Кнопку показываем, только если доступ реально есть — Android не
// даёт приложению отозвать разрешение самому, поэтому кнопка ведёт
// на системный экран настроек приложения, где это может сделать
// сам пользователь.
function updateRevokeContactsButton() {
    const btn = document.getElementById('revokeContactsAccessBtn');
    const hasAccess = hasAndroidContactsBridge() && AndroidContacts.hasPermission();
    btn.classList.toggle('hidden', !hasAccess);
}

function openContactsAppSettings() {
    if (hasAndroidContactsBridge()) {
        AndroidContacts.openAppSettings();
    } else {
        log('❌ Открыть настройки приложения можно только из Android-приложения', 'error');
    }
}

// Вызывается при первом взаимодействии с полем локального поиска.
// Если бриджа нет (не Android-обёртка, а обычный браузер) — тихо
// ничего не делает, поиск просто продолжает работать по
// contactsById, полученным от сервера MAX.
function ensureLocalPhoneContacts() {
    if (localPhoneContactsRequested || !hasAndroidContactsBridge()) return;
    localPhoneContactsRequested = true;
    if (AndroidContacts.hasPermission()) {
        loadLocalPhoneContacts();
    } else {
        AndroidContacts.requestPermission();
    }
}

function phoneDigitsTail(phone, n = 10) {
    const digits = String(phone || '').replace(/[^\d]/g, '');
    return digits.slice(-n);
}

// Контакт телефона считается "уже известным", если такой же номер
// (по последним 10 цифрам — без учёта кода страны/формата) уже есть
// среди контактов MAX, полученных от сервера — тогда его и так
// покажет buildContactItemEl/buildChatItemEl выше, дублировать не нужно.
function isLocalContactKnownOnMax(phone) {
    const tail = phoneDigitsTail(phone);
    if (!tail) return false;
    return Object.values(contactsById).some((c) => c.phone && phoneDigitsTail(c.phone) === tail);
}

// Строка для контакта из телефонной книги, которого ещё нет в MAX —
// по клику ищем его на сервере по номеру (тот же путь, что и ручной
// поиск по номеру в peopleSearchPanel).
function buildLocalContactItemEl(localContact) {
    const name = localContact.name || localContact.phone;
    const el = document.createElement('div');
    el.className = 'chat-item';
    const initial = getInitials(name);
    el.innerHTML = `
        <div class="chat-avatar" data-initials="${initial}" data-avatar-seed="${escapeHtml(String(localContact.phone))}" style="background:${avatarGradient(localContact.phone)};">${initial}</div>
        <div class="chat-info">
            <div class="chat-name">${escapeHtml(name)}</div>
            <div class="chat-preview">📱 Из контактов телефона · найти в MAX</div>
        </div>
    `;
    el.onclick = () => findLocalContactOnMax(localContact);
    return el;
}

function findLocalContactOnMax(localContact) {
    const phone = normalizePhoneForSearch(localContact.phone);
    if (!phone) return;
    const input = document.getElementById('localChatSearchInput');
    input.value = phone;
    log(`🔎 Ищу ${localContact.name || phone} на MAX...`, 'info');
    applyChatFilter(phone);
}

// Перерисовывает #chatsList с учётом текущего chatFilterQuery.
// Порядок при активном поиске — как в Telegram: сначала контакты
// (их отдаёт сам MAX, это самый релевantный результат), затем
// тонкая разделительная черта, и только потом остальное — чаты,
// боты, локальные контакты телефона и подсказка по @юзернейму.
function renderChatsList() {
    const list = document.getElementById('chatsList');
    list.innerHTML = '';
    const qRaw = normalizeSearchText(chatFilterQuery);
    const qDigits = qRaw.replace(/[^\d]/g, '');

    let matchedContactsCount = 0;

    if (qRaw) {
        const shown = new Set();
        Object.values(contactsById).forEach((contact) => {
            if (typeof contact.id !== 'number') return;
            if (shown.has(contact.id)) return;
            if (hasDialogWithContact(contact.id)) return; // уже будет показан ниже как чат
            if (!textMatchesQuery(contactSearchStrings(contact), qRaw, qDigits)) return;
            shown.add(contact.id);
            matchedContactsCount++;
            list.appendChild(buildContactItemEl(contact));
        });
    }

    const chats = qRaw
        ? getActiveFolderChats(chatsSortedCache).filter((chat) =>
              textMatchesQuery(chatSearchStrings(chat), qRaw, qDigits)
          )
        : getActiveFolderChats(chatsSortedCache);

    let restCount = chats.length;

    if (qRaw && matchedContactsCount > 0 && restCount > 0) {
        const divider = document.createElement('div');
        divider.className = 'chat-list-divider';
        list.appendChild(divider);
    }

    if (qRaw) {
        chats.forEach((chat) => list.appendChild(buildChatItemEl(chat)));
    } else {
        // Без поиска — кастомные боты идут вперемешку с обычными чатами,
        // как самые обычные контакты, отсортированные по времени
        // последней активности (последнее сообщение/запуск бота), а не
        // отдельным списком, как раньше.
        //
        // ВАЖНО: раньше это сортировало ВЕСЬ merged-список (включая
        // закреплённые чаты) заново по одному только ts, тем самым
        // затирая порядок закрепления, который chats уже содержал
        // (getActiveFolderChats(chatsSortedCache) приходит сюда УЖЕ
        // отсортированным через sortChatsForDisplay — закреплённые
        // впереди). Боты в MAX не закрепляются, поэтому просто не
        // трогаем закреплённые чаты этой пересортировкой: выносим их
        // отдельным префиксом в исходном порядке, а по времени
        // мешаем с ботами только остальное.
        const pinnedChats = chats.filter((c) => isChatPinned(c.id));
        const restChats = chats.filter((c) => !isChatPinned(c.id));
        const merged = restChats
            .map((chat) => ({
                ts: chat.lastEventTime || chat.lastMessage?.time || 0,
                render: () => buildChatItemEl(chat),
            }))
            .concat(
                getCustomBots().map((bot) => {
                    const history = getBotChatHistory(bot.id);
                    const lastMsgTs = history.length ? history[history.length - 1].ts || 0 : 0;
                    const ts = Math.max(lastMsgTs, bot.lastUsedAt || 0, bot.addedAt || 0);
                    return { ts, render: () => buildCustomBotItemEl(bot) };
                })
            );
        merged.sort((a, b) => b.ts - a.ts);
        pinnedChats.forEach((chat) => list.appendChild(buildChatItemEl(chat)));
        merged.forEach((entry) => list.appendChild(entry.render()));
    }

    if (qRaw) {
        // Кастомные боты (добавлены вручную или из GitHub-реестра) — идут
        // после реальных контактов MAX, но до локальных телефонных контактов.
        // Порядок внутри: сначала добавленные вручную, затем недавно
        // запускавшиеся (см. getCustomBotsSorted).
        getCustomBotsSorted().forEach((bot) => {
            if (!textMatchesQuery(customBotSearchStrings(bot), qRaw, qDigits)) return;
            list.appendChild(buildCustomBotItemEl(bot));
        });

        const shownPhones = new Set();
        localPhoneContacts.forEach((localContact) => {
            const tail = phoneDigitsTail(localContact.phone);
            if (!tail || shownPhones.has(tail)) return;
            if (isLocalContactKnownOnMax(localContact.phone)) return; // уже показан выше
            if (!textMatchesQuery([localContact.name, localContact.phone], qRaw, qDigits)) return;
            shownPhones.add(tail);
            list.appendChild(buildLocalContactItemEl(localContact));
        });

        // Если запрос похож на @username или ссылку max.ru — предлагаем
        // найти/открыть его напрямую на сервере MAX (люди и боты, которых
        // ещё нет ни в контактах, ни в кэше чатов). Это самый нижний
        // приоритет — сначала показываем то, что уже есть локально.
        const trimmedRaw = (chatFilterQuery || '').trim();
        const usernameMatch = trimmedRaw.match(/^@([A-Za-z][A-Za-z0-9_]{2,31})$/);
        const isMaxLink = /^https?:\/\/(www\.)?max\.ru\//i.test(trimmedRaw);
        if (usernameMatch || isMaxLink) {
            const el = document.createElement('div');
            el.className = 'chat-item';
            el.innerHTML = `
                <div class="chat-avatar" style="background:#eee;color:#888;">🔎</div>
                <div class="chat-info">
                    <div class="chat-name">Найти в MAX: ${escapeHtml(trimmedRaw)}</div>
                    <div class="chat-preview">Открыть профиль, чат или бота по ссылке/@юзернейму</div>
                </div>
            `;
            el.onclick = () =>
                resolveMaxLink(usernameMatch ? 'https://max.ru/' + usernameMatch[1] : trimmedRaw);
            list.appendChild(el);
        }
    }

    if (qRaw && !list.children.length) {
        list.innerHTML = '<div class="search-empty">Ничего не найдено</div>';
    }
}

function applyChatFilter(raw) {
    try {
        chatFilterQuery = raw || '';
        ensureLocalPhoneContacts();
        renderChatsList();
        scheduleGlobalSearch(chatFilterQuery);
    } catch (e) {
        log('❌ Ошибка поиска: ' + (e && e.message ? e.message : e), 'error');
    }
}

// ========================================
// ЕДИНЫЙ ПОИСК (как в Telegram): то же поле localChatSearchInput,
// что фильтрует локальные чаты/контакты, с задержкой (debounce)
// дополнительно обращается к серверу MAX — по номеру телефона
// (opcode 46) или по имени/юзернейму (opcode 60) — и результаты
// дорисовываются отдельным блоком "Результаты из MAX" под
// локальным списком, без отдельной панели/кнопки.
// ========================================
let globalSearchTimer = null;
let globalSearchQuery = ''; // запрос, на который реально ушёл запрос к серверу
let globalSearchResults = [];
let globalSearchLoading = false;

function scheduleGlobalSearch(raw) {
    const trimmed = (raw || '').trim();
    if (globalSearchTimer) {
        clearTimeout(globalSearchTimer);
        globalSearchTimer = null;
    }
    if (trimmed.length < 2) {
        globalSearchQuery = '';
        globalSearchResults = [];
        globalSearchLoading = false;
        renderGlobalSearchResults();
        return;
    }
    globalSearchTimer = setTimeout(() => {
        globalSearchTimer = null;
        try {
            performGlobalSearch(trimmed);
        } catch (e) {
            log('❌ Ошибка поиска: ' + (e && e.message ? e.message : e), 'error');
        }
    }, 400);
}

function performGlobalSearch(trimmed) {
    // Поле могло измениться, пока ждали debounce — не ищем устаревшее.
    if ((chatFilterQuery || '').trim() !== trimmed) return;
    if (!isConnected) return; // нет соединения — обойдёмся локальными результатами
    globalSearchQuery = trimmed;
    globalSearchLoading = true;
    renderGlobalSearchResults();

    const digitCount = (trimmed.match(/\d/g) || []).length;
    const compact = trimmed.replace(/[\s()+-]/g, '');
    const looksLikePhone = digitCount >= 5 && compact.length > 0 && digitCount >= compact.length * 0.8;

    if (looksLikePhone) {
        const phone = normalizePhoneForSearch(trimmed);
        if (phone) {
            log(`🔎 Поиск по номеру ${phone}...`, 'info');
            send(46, { phone });
            return;
        }
    }

    const cleanQuery = trimmed.replace(/^@/, '');
    if (!cleanQuery) {
        globalSearchLoading = false;
        globalSearchResults = [];
        renderGlobalSearchResults();
        return;
    }
    log(`🔎 Поиск "${cleanQuery}"...`, 'info');
    send(60, { type: 'ALL', count: 20, query: cleanQuery });
}

function renderGlobalSearchResults() {
    const wrap = document.getElementById('globalSearchResultsList');
    if (!wrap) return;
    if (!globalSearchQuery) {
        wrap.classList.add('hidden');
        wrap.innerHTML = '';
        return;
    }
    wrap.classList.remove('hidden');
    wrap.innerHTML = '<div class="global-search-label">Результаты из MAX</div>';
    if (globalSearchLoading) {
        wrap.innerHTML += '<div class="search-empty">Ищем на сервере…</div>';
        return;
    }
    if (!globalSearchResults.length) {
        wrap.innerHTML += '<div class="search-empty">Ничего не найдено на сервере</div>';
        return;
    }
    globalSearchResults.forEach((item) => {
        if (!item) return;
        const el = document.createElement('div');
        el.className = 'chat-item';
        const avatarUrl = item.avatarUrl ? '/img?url=' + encodeURIComponent(item.avatarUrl) : null;
        const initial = getInitials(item.name);
        const avatarHtml = avatarUrl
            ? `<img src="${avatarUrl}" alt="" loading="lazy" onerror="handleAvatarError(this)">`
            : initial;
        const avatarBg = avatarUrl ? '' : `background:${avatarGradient(item.id)};`;
        // Маленький значок типа результата (человек/группа/канал) в
        // углу аватара — как бейдж типа результата в Telegram.
        const typeBadge = item.typeIcon
            ? `<span style="position:absolute;right:-2px;bottom:-2px;background:var(--tg-panel,#fff);border-radius:50%;font-size:11px;line-height:1;padding:1px;">${item.typeIcon}</span>`
            : '';
        el.innerHTML = `
            <div class="chat-avatar" data-initials="${initial}" data-avatar-seed="${item.id}" style="position:relative;${avatarBg}">${avatarHtml}${typeBadge}</div>
            <div class="chat-info">
                <div class="chat-name">${escapeHtml(item.name || '')}</div>
                <div class="chat-preview">${escapeHtml(item.subtitle || '')}</div>
            </div>
        `;
        el.onclick = item.onOpen;
        wrap.appendChild(el);
    });
}
