// ===================================================================
// Стикеры (Assets — opcode-и 26 assetsGet, 27 assetsUpdate,
// 28 assetsGetByIds, 29 assetsAdd, 259 assetsRemove). Payload'ы и сама
// последовательность запросов взяты из StickersModule в исходниках
// Komet (lib/backend/modules/stickers.dart) — сервер сам не даёт
// готовый список "прямо все стикеры", это многошаговая загрузка:
// 1) assetsUpdate — секции (какие паки новые + недавние стикеры)
// 2) assetsGetByIds(STICKER_SET) — метаданные паков (имя, iconUrl, список id стикеров)
// 3) assetsGetByIds(STICKER) — сами стикеры (url) конкретного пака, по клику на его вкладку
//
// relay в bridge.py ничего не коррелирует по id запроса, поэтому, как и
// для создания группы/вступления по ссылке выше, используем pending-флаги,
// чтобы отличить, какой из двух вызовов assetsGetByIds пришёл в ответ.
// ===================================================================
let stickerSetsById = {}; // setId -> {id, name, iconUrl, stickerIds}
let stickerItemsById = {}; // stickerId -> {id, url, lottieUrl, width, height, tags}
let stickerSetOrder = []; // порядок вкладок (избранные + новые), как прислал сервер
let favoriteStickerSetIds = [];
let recentStickerIds = [];
let stickerReorderMode = false;

// ---- Локальный порядок паков ----
// ВАЖНО: сервер (и Komet тоже) не хранит явный "порядок паков" —
// только принадлежность к избранному (FAVORITE_STICKER_SET), при этом
// недавно добавленный в избранное просто встаёт первым. Настоящей
// произвольной пользовательской сортировки в протоколе нет (opcode
// assetsListModify=261 существует в карте опкодов, но не используется
// даже в самом Komet — проверенного формата запроса нет). Поэтому
// порядок здесь — ЛОКАЛЬНЫЙ, хранится в localStorage этого браузера
// и не синхронизируется между устройствами.
function getStickerOrderOverride() {
    try {
        return JSON.parse(localStorage.getItem('maxclient_sticker_order') || '[]');
    } catch (e) {
        return [];
    }
}
function saveStickerOrderOverride(order) {
    try {
        localStorage.setItem('maxclient_sticker_order', JSON.stringify(order));
    } catch (e) {}
}
function applyStickerOrderOverride(ids) {
    const override = getStickerOrderOverride();
    if (!override.length) return ids;
    const idSet = new Set(ids);
    const ordered = override.filter((id) => idSet.has(id));
    ids.forEach((id) => {
        if (!ordered.includes(id)) ordered.push(id);
    });
    return ordered;
}
function moveStickerSet(setId, dir) {
    const current = applyStickerOrderOverride(stickerSetOrder.slice());
    const idx = current.indexOf(setId);
    const newIdx = idx + dir;
    if (idx === -1 || newIdx < 0 || newIdx >= current.length) return;
    [current[idx], current[newIdx]] = [current[newIdx], current[idx]];
    saveStickerOrderOverride(current);
    renderStickerPanel();
}
function toggleStickerReorderMode() {
    stickerReorderMode = !stickerReorderMode;
    renderStickerPanel();
}

// ---- Добавление стикерпака по ссылке ----
// Точно как ChatsModule.resolveSetByLink + favoriteSet в Komet:
// opcode 89 (linkInfo) резолвит ссылку в stickerSet, opcode 29
// (assetsAdd, type: FAVORITE_STICKER_SET) добавляет пак в свой список.
function submitAddStickerPackByLink() {
    const input = document.getElementById('stickerAddLinkInput');
    const link = (input?.value || '').trim();
    if (!link) return;
    send(89, { link });
    input.value = '';
    log('⏳ Ищу стикерпак по ссылке…', 'info');
}
// Ответ на opcode 89 (linkInfo) для стикерпака — отдельная ветка от
// handleLinkResolved (та для чат-ссылок), проверяем по наличию
// payload.stickerSet.
function handleStickerSetLinkResolved(payload) {
    const raw = payload?.stickerSet;
    if (!raw || typeof raw.id !== 'number') {
        log('❌ Ссылка не похожа на стикерпак MAX', 'error');
        return;
    }
    stickerSetsById[raw.id] = {
        id: raw.id,
        name: raw.name || raw.title || '',
        iconUrl: raw.iconUrl || raw.icon || '',
        stickerIds: Array.isArray(raw.stickerIds)
            ? raw.stickerIds
            : (raw.stickers || []).map((s) => s.id).filter((id) => typeof id === 'number'),
    };
    send(29, { type: 'FAVORITE_STICKER_SET', id: raw.id });
    if (!favoriteStickerSetIds.includes(raw.id)) favoriteStickerSetIds = [raw.id, ...favoriteStickerSetIds];
    if (!stickerSetOrder.includes(raw.id)) stickerSetOrder = [raw.id, ...stickerSetOrder];
    activeStickerSetId = raw.id;
    log(`✅ Стикерпак «${stickerSetsById[raw.id].name || raw.id}» добавлен`, 'success');
    renderStickerPanel();
}
let stickersLoaded = false;
let stickersLoading = false;
let activeStickerSetId = null;
let stickerSearchQuery = '';
let pendingFavoriteStickerSync = false; // не используется, оставлен для совместимости

// Все запросы assetsGetByIds (opcode 28) идут строго ОДИН за другим через
// эту очередь, а не параллельно с разными "pending"-флагами. Раньше было
// три отдельных флага (для метаданных пака / стикеров пака / стикеров
// вкладки "Избранное"), и если два запроса оказывались в полёте
// одновременно (что реально случалось: избранное досинхронизируется
// сразу после основной загрузки, а панель тем временем уже пытается
// догрузить стикеры для вкладки "Избранное"), ответ на один запрос по
// ошибке обрабатывался как ответ на другой — отсюда "не те" стикеры в
// избранном. Теперь ответ всегда однозначно привязан к своему запросу.
let stickerFetchQueue = [];
let stickerFetchInFlight = null;

function queueStickerFetch(payload, kind, extra) {
    stickerFetchQueue.push({ payload, kind, extra });
    pumpStickerFetchQueue();
}

function pumpStickerFetchQueue() {
    if (stickerFetchInFlight || !stickerFetchQueue.length) return;
    stickerFetchInFlight = stickerFetchQueue.shift();
    send(28, stickerFetchInFlight.payload);
}

// renderStickerPanel() может вызываться повторно ещё до того, как
// предыдущий запрос по той же вкладке успел отработать (например,
// если пользователь быстро переключает вкладки) — эта проверка не
// даёт поставить в очередь дубликат того же самого запроса.
function isStickerFetchPending(kind, matchExtra) {
    if (stickerFetchInFlight && stickerFetchInFlight.kind === kind && matchExtra(stickerFetchInFlight.extra))
        return true;
    return stickerFetchQueue.some((r) => r.kind === kind && matchExtra(r.extra));
}

// Избранные паки хранятся не только на сервере (opcode 29/259), но и
// локально — раньше при перезагрузке страницы список избранного
// "терялся": он жил только в переменной в памяти и с сервера при
// старте не перезапрашивался (специально, чтобы не ловить гонку двух
// параллельных assetsUpdate-ответов). Теперь запрашиваем правильно —
// ПОСЛЕДОВАТЕЛЬНО, отдельным шагом после основной загрузки — а localStorage
// даёт мгновенное отображение ещё до ответа сервера.
function getPersistedFavoriteStickerSetIds() {
    try {
        return JSON.parse(localStorage.getItem('maxclient_favorite_sticker_sets') || '[]');
    } catch (e) {
        return [];
    }
}
function savePersistedFavoriteStickerSetIds(ids) {
    try {
        localStorage.setItem('maxclient_favorite_sticker_sets', JSON.stringify(ids));
    } catch (e) {}
}

function toggleStickerPanel() {
    const panel = document.getElementById('stickerPanel');
    if (!panel) return;
    const show = panel.style.display === 'none';
    panel.style.display = show ? 'flex' : 'none';
    document.getElementById('botMenuPanel').style.display = 'none';
    if (show) {
        if (!stickersLoaded && !stickersLoading) loadStickerSections();
        else renderStickerPanel();
    }
}

function loadStickerSections() {
    stickersLoading = true;
    panelSetLoadingHtml('Загрузка стикеров...');
    send(27, { type: 'STICKER', sync: 0 });
}

function panelSetLoadingHtml(text) {
    const body = document.getElementById('stickerPanelBody');
    if (body)
        body.innerHTML = `<div style="padding:10px;color:var(--tg-text-secondary);font-size:13px;">${escapeHtml(text)}</div>`;
}

// Общий финал ПЕРВИЧНОЙ загрузки: помечает готовность, ОДИН раз
// запрашивает актуальный список избранного с сервера (уже после того
// как основная загрузка полностью завершилась — без гонки с ней) и
// перерисовывает.
function finishStickersLoad() {
    stickersLoaded = true;
    stickersLoading = false;
    renderStickerPanel();
}

// Вызывается из ws.onmessage при получении ответа на opcode 27 (assetsUpdate).
function handleAssetsUpdateResponse(payload) {
    const sections = payload?.sections;
    if (!Array.isArray(sections)) return;

    const newSetIds = [];
    let nextMarker = 0;
    sections.forEach((s) => {
        if (!s || typeof s !== 'object') return;
        if (s.id === 'NEW_STICKER_SETS' && Array.isArray(s.stickerSets)) {
            newSetIds.push(...s.stickerSets);
            if (typeof s.marker === 'number') nextMarker = s.marker;
        } else if (s.type === 'RECENTS' && Array.isArray(s.recentsList)) {
            recentStickerIds = s.recentsList
                .filter(
                    (e) =>
                        e &&
                        e.type === 'STICKER' &&
                        (typeof e.stickerId === 'number' || typeof e.id === 'number')
                )
                .map((e) => e.stickerId ?? e.id);
        }
    });
    // Если паков больше, чем влезло в первую страницу — сервер прислал
    // marker; донагружаем остальные страницы через assetsGet (opcode 26),
    // как это делает ChatsModule.ensureLoaded в Komet.
    if (nextMarker) send(26, { sectionId: 'NEW_STICKER_SETS', from: nextMarker, count: 100 });
    if (newSetIds.length) {
        const order = [];
        const seen = new Set();
        [...favoriteStickerSetIds, ...newSetIds].forEach((id) => {
            if (!seen.has(id)) {
                seen.add(id);
                order.push(id);
            }
        });
        stickerSetOrder = order;
        const missing = order.filter((id) => !stickerSetsById[id]);
        if (missing.length) {
            queueStickerFetch({ type: 'STICKER_SET', ids: missing }, 'initialSetMeta');
            return; // рендер — после того как метаданные паков подгрузятся
        }
    }
    finishStickersLoad();
}

// Вызывается из ws.onmessage при получении ответа на opcode 28 (assetsGetByIds).
// Ответ всегда относится к запросу, который сейчас стоит "в полёте"
// (stickerFetchInFlight) — параллельных запросов через эту очередь
// не бывает, поэтому перепутать с чужим ответом невозможно.
function handleAssetsGetByIdsResponse(payload) {
    const req = stickerFetchInFlight;
    stickerFetchInFlight = null;
    if (!req) {
        pumpStickerFetchQueue();
        return;
    }

    if (req.kind === 'initialSetMeta' || req.kind === 'favSetMeta') {
        const list = payload?.stickerSets;
        if (Array.isArray(list)) {
            list.forEach((s) => {
                if (s && typeof s.id === 'number') {
                    stickerSetsById[s.id] = {
                        id: s.id,
                        name: s.name || '',
                        iconUrl: s.iconUrl || '',
                        stickerIds: Array.isArray(s.stickers) ? s.stickers : [],
                    };
                }
            });
        }
        if (req.kind === 'favSetMeta') {
        }
        if (req.kind === 'initialSetMeta') finishStickersLoad();
        else renderStickerPanel();
    } else if (req.kind === 'itemsForSet' || req.kind === 'itemsForView') {
        const list = payload?.stickers;
        if (Array.isArray(list)) {
            list.forEach((s) => {
                if (s && typeof s.id === 'number') {
                    stickerItemsById[s.id] = {
                        id: s.id,
                        url: s.url || '',
                        lottieUrl: s.lottieUrl || null,
                        width: s.width || 170,
                        height: s.height || 170,
                        tags: Array.isArray(s.tags) ? s.tags : [],
                    };
                }
            });
        }
        if (req.kind === 'itemsForView') {
        }
        renderStickerPanel();
    }
    pumpStickerFetchQueue();
}

function gatherStickerIdsForView(view) {
    if (view === 'recent') return recentStickerIds.slice();
    return null;
}

function renderStickerPanel() {
    const panel = document.getElementById('stickerPanel');
    const body = document.getElementById('stickerPanelBody');
    if (!panel || !body) return;
    if (!stickerSetOrder.length) {
        body.innerHTML =
            '<div style="padding:10px;color:var(--tg-text-secondary);font-size:13px;">Нет доступных стикерпаков</div>';
        return;
    }
    if (activeStickerSetId == null && !stickerSearchQuery) {
        activeStickerSetId = recentStickerIds.length ? 'recent' : stickerSetOrder[0];
    }

    const q = (stickerSearchQuery || '').trim().toLowerCase();
    const orderedIds = applyStickerOrderOverride(stickerSetOrder.slice());
    const visiblePackIds = q
        ? orderedIds.filter((id) => (stickerSetsById[id]?.name || '').toLowerCase().includes(q))
        : orderedIds;

    const specialTabsHtml =
        q || stickerReorderMode
            ? ''
            : [recentStickerIds.length ? { id: 'recent', icon: '🕐', title: 'Недавние' } : null]
                  .filter(Boolean)
                  .map(
                      (t) => `
        <button type="button" onclick="selectStickerSet('${t.id}')" title="${t.title}"
            style="flex:0 0 auto;width:36px;height:36px;padding:4px;border:none;background:${activeStickerSetId === t.id ? 'var(--tg-blue)' : 'transparent'};border-radius:8px;cursor:pointer;font-size:18px;line-height:28px;">
            ${t.icon}
        </button>
    `
                  )
                  .join('');

    const packTabsHtml = visiblePackIds
        .map((id, i) => {
            const set = stickerSetsById[id];
            if (!set) return '';
            const active = id === activeStickerSetId;
            const iconHtml = set.iconUrl
                ? `<img src="${set.iconUrl}" alt="${escapeHtml(set.name)}" style="width:28px;height:28px;object-fit:contain;display:block;" loading="lazy" onerror="this.replaceWith(Object.assign(document.createElement('span'),{textContent:'🙂',style:'font-size:20px;'}))">`
                : `<span style="font-size:20px;display:block;width:28px;height:28px;text-align:center;line-height:28px;">🙂</span>`;
            if (stickerReorderMode) {
                // Режим локальной сортировки — вместо клика по паку показываем
                // стрелки для перестановки. Никакого запроса на сервер — это
                // чисто клиентский порядок (см. комментарий у getStickerOrderOverride).
                return `
            <div style="flex:0 0 auto;display:flex;flex-direction:column;align-items:center;width:36px;">
                <button type="button" onclick="moveStickerSet(${id},-1)" ${i === 0 ? 'disabled' : ''} style="border:none;background:none;cursor:pointer;font-size:10px;padding:0;color:var(--tg-text-secondary);">◀</button>
                <div style="width:28px;height:28px;" title="${escapeHtml(set.name)}">${iconHtml}</div>
                <button type="button" onclick="moveStickerSet(${id},1)" ${i === visiblePackIds.length - 1 ? 'disabled' : ''} style="border:none;background:none;cursor:pointer;font-size:10px;padding:0;color:var(--tg-text-secondary);">▶</button>
            </div>`;
            }
            return `
        <button type="button" onclick="selectStickerSet(${id})" title="${escapeHtml(set.name)}"
            style="flex:0 0 auto;width:36px;height:36px;padding:4px;border:none;background:${active ? 'var(--tg-blue)' : 'transparent'};border-radius:8px;cursor:pointer;opacity:${active ? '1' : '0.6'};">
            ${iconHtml}
        </button>
    `;
        })
        .join('');

    let sectionLabel = '';
    let favBtnHtml = '';
    let gridHtml =
        activeStickerSetId == null
            ? '<div style="padding:10px;color:var(--tg-text-secondary);font-size:13px;">Ничего не найдено</div>'
            : '<div style="padding:10px;color:var(--tg-text-secondary);font-size:13px;">Загрузка...</div>';
    const view = activeStickerSetId === 'recent' ? 'recent' : null;

    if (view) {
        sectionLabel = 'Недавние';
        const ids = gatherStickerIdsForView(view);
        const missing = ids.filter((id) => !stickerItemsById[id]);
        if (missing.length) {
            if (!isStickerFetchPending('itemsForView', (e) => e && e.view === view)) {
                queueStickerFetch({ type: 'STICKER', ids: missing }, 'itemsForView', { view });
            }
        } else if (!ids.length) {
            gridHtml =
                '<div style="padding:10px;color:var(--tg-text-secondary);font-size:13px;">Пока нет недавних стикеров</div>';
        } else {
            gridHtml = `
            <div style="display:grid;grid-template-columns:repeat(4,1fr);gap:6px;">
                ${ids
                    .map((id) => {
                        const st = stickerItemsById[id];
                        if (!st) return '';
                        const src = st.url ? '/img?url=' + encodeURIComponent(st.url) : '';
                        return `<img src="${src}" loading="lazy" style="width:100%;aspect-ratio:1;object-fit:contain;cursor:pointer;"
                            onclick="sendStickerMessage(${id})" onerror="this.style.opacity='0.3'">`;
                    })
                    .join('')}
            </div>
        `;
        }
    } else {
        const set = stickerSetsById[activeStickerSetId];
        if (set) {
            sectionLabel = set.name || '';
            const missing = set.stickerIds.filter((id) => !stickerItemsById[id]);
            if (missing.length) {
                if (!isStickerFetchPending('itemsForSet', (e) => e && e.setId === activeStickerSetId)) {
                    queueStickerFetch({ type: 'STICKER', ids: missing }, 'itemsForSet', {
                        setId: activeStickerSetId,
                    });
                }
            } else {
                const isFav = favoriteStickerSetIds.includes(activeStickerSetId);
                gridHtml = `
                <div style="display:grid;grid-template-columns:repeat(4,1fr);gap:6px;">
                    ${set.stickerIds
                        .map((id) => {
                            const st = stickerItemsById[id];
                            if (!st) return '';
                            const src = st.url ? '/img?url=' + encodeURIComponent(st.url) : '';
                            return `<img src="${src}" loading="lazy" style="width:100%;aspect-ratio:1;object-fit:contain;cursor:pointer;"
                                onclick="sendStickerMessage(${id})" onerror="this.style.opacity='0.3'">`;
                        })
                        .join('')}
                </div>
            `;
                favBtnHtml = `
                <button type="button" onclick="toggleFavoriteStickerSet(${activeStickerSetId})"
                    style="border:none;background:none;cursor:pointer;font-size:16px;color:var(--tg-text);" title="В избранное">
                    ${isFav ? '⭐' : '☆'}
                </button>`;
            }
        }
    }

    body.innerHTML = `
        <div style="flex:0 0 auto;display:flex;gap:6px;overflow-x:auto;overflow-y:hidden;height:44px;align-items:center;padding-bottom:6px;margin-bottom:6px;border-bottom:1px solid var(--tg-border);">${specialTabsHtml}${packTabsHtml}</div>
        <div style="display:flex;align-items:center;justify-content:space-between;padding:0 2px 4px;">
            <span style="font-size:13px;font-weight:600;color:var(--tg-text-secondary);">${escapeHtml(sectionLabel)}</span>
            <div style="display:flex;align-items:center;gap:8px;">
                ${favBtnHtml}
                <button type="button" onclick="toggleStickerReorderMode()" title="${stickerReorderMode ? 'Готово' : 'Изменить порядок паков (только на этом устройстве)'}"
                    style="border:none;background:none;cursor:pointer;font-size:14px;color:${stickerReorderMode ? 'var(--tg-blue)' : 'var(--tg-text-secondary)'};">
                    ${stickerReorderMode ? '✅' : '↕️'}
                </button>
            </div>
        </div>
        ${gridHtml}
        <div style="flex:0 0 auto;display:flex;gap:6px;padding:6px 2px 2px;border-top:1px solid var(--tg-border);">
            <input type="text" id="stickerAddLinkInput" placeholder="Ссылка на стикерпак"
                style="flex:1;min-width:0;padding:6px 10px;border-radius:8px;border:1px solid var(--tg-border);font-size:12px;background:var(--tg-panel);color:var(--tg-text);"
                onkeydown="if(event.key==='Enter')submitAddStickerPackByLink()">
            <button type="button" onclick="submitAddStickerPackByLink()" style="border:none;background:var(--tg-blue);color:#fff;border-radius:8px;padding:6px 12px;font-size:12px;cursor:pointer;">Добавить</button>
        </div>
    `;
}

function onStickerSearchInput(value) {
    stickerSearchQuery = value.trim();
    if (stickerSearchQuery) {
        const q = stickerSearchQuery.toLowerCase();
        const matches = stickerSetOrder.filter((id) =>
            (stickerSetsById[id]?.name || '').toLowerCase().includes(q)
        );
        if (!matches.includes(activeStickerSetId)) {
            activeStickerSetId = matches.length ? matches[0] : null;
        }
    }
    // Раньше renderStickerPanel() пересоздавал весь #stickerPanel целиком,
    // включая сам <input>, на каждое нажатие клавиши — из-за этого на
    // части мобильных браузеров клавиатура иногда закрывалась сама
    // (поле ввода на мгновение исчезало и создавалось заново). Теперь
    // рендер пишет только в #stickerPanelBody, а сам <input> — снаружи
    // и не трогается вообще, так что фокус никогда не теряется.
    renderStickerPanel();
}

function selectStickerSet(setId) {
    activeStickerSetId = setId;
    renderStickerPanel();
}

function sendStickerMessage(stickerId) {
    if (currentChatId == null || activeBotChatId) return;
    send(64, {
        chatId: currentChatId,
        message: { text: '', cid: Date.now(), attaches: [{ _type: 'STICKER', stickerId }] },
        notify: true,
    });
    document.getElementById('stickerPanel').style.display = 'none';
}

function toggleFavoriteStickerSet(setId) {
    const isFav = favoriteStickerSetIds.includes(setId);
    if (isFav) {
        favoriteStickerSetIds = favoriteStickerSetIds.filter((id) => id !== setId);
        send(259, { type: 'FAVORITE_STICKER_SET', ids: [setId] });
    } else {
        favoriteStickerSetIds = [setId, ...favoriteStickerSetIds];
        send(29, { type: 'FAVORITE_STICKER_SET', id: setId });
    }
    savePersistedFavoriteStickerSetIds(favoriteStickerSetIds);
    renderStickerPanel();
}

function renderBotMenuPanel() {
    const panel = document.getElementById('botMenuPanel');
    if (!panel || !activeBotChatId) return;
    const commands = getBotCommandsCache(activeBotChatId) || {};
    const entries = Object.entries(commands);
    if (!entries.length) {
        panel.innerHTML =
            '<div style="font-size:12px;color:#999;padding:4px;">У бота нет команд для меню</div>';
        return;
    }
    panel.innerHTML = entries
        .map(
            ([cmd, desc]) => `
        <button class="bot-menu-item" onclick="sendBotChatMessage(${jsStrAttr(cmd)})">
            <span class="cmd">${escapeHtml(cmd)}</span>
            <span class="desc">${escapeHtml(desc || '')}</span>
        </button>`
        )
        .join('');
}

// Безопасно вставляет строку как аргумент-литерал внутрь onclick="..."
// (атрибут в двойных кавычках) — экранирует кавычки/спецсимволы,
// чтобы значения кнопок вроде текста с апострофами не ломали HTML.
function jsStrAttr(s) {
    return (
        "'" +
        String(s == null ? '' : s)
            .replace(/\\/g, '\\\\')
            .replace(/'/g, "\\'")
            .replace(/"/g, '&quot;')
            .replace(/\n/g, '\\n') +
        "'"
    );
}

// Отрисовывает инлайн-кнопки бота под сообщением (аналог inline-клавиатуры
// в Telegram): buttons — массив рядов, каждый ряд — массив кнопок:
// {text, value} — отправляет value как сообщение;
// {text, url}   — просто открывает ссылку в новой вкладке, ничего не отправляет.
function renderBotInlineButtons(buttons) {
    if (!Array.isArray(buttons) || !buttons.length) return '';
    const rows = buttons
        .map((row) => {
            const cells = Array.isArray(row) ? row : [row];
            const btnsHtml = cells
                .map((btn) => {
                    if (!btn) return '';
                    const label = typeof btn === 'object' ? (btn.text ?? btn.label ?? '') : String(btn);
                    if (typeof btn === 'object' && btn.url) {
                        return `<button class="bot-inline-btn bot-inline-btn-url" onclick="window.open(${jsStrAttr(btn.url)}, '_blank', 'noopener')">${escapeHtml(label)} ↗</button>`;
                    }
                    const value = typeof btn === 'object' ? (btn.value ?? btn.text ?? '') : String(btn);
                    return `<button class="bot-inline-btn" onclick="sendBotChatMessage(${jsStrAttr(value)})">${escapeHtml(label)}</button>`;
                })
                .join('');
            return `<div class="bot-inline-row">${btnsHtml}</div>`;
        })
        .join('');
    return `<div class="bot-inline-buttons">${rows}</div>`;
}

// ===== Постоянная reply-клавиатура (не inline) =====
// В отличие от инлайн-кнопок (привязаны к конкретному сообщению),
// reply-клавиатура — общий набор кнопок над полем ввода, который
// держится, пока бот не пришлёт новый (data.keyboard) или не уберёт
// его (data.remove_keyboard: true). Хранится отдельно от истории.
function getBotReplyKeyboard(botId) {
    try {
        return JSON.parse(localStorage.getItem('maxclient_bot_keyboard_' + botId) || 'null');
    } catch (e) {
        return null;
    }
}

function saveBotReplyKeyboard(botId, keyboard) {
    if (keyboard) localStorage.setItem('maxclient_bot_keyboard_' + botId, JSON.stringify(keyboard));
    else localStorage.removeItem('maxclient_bot_keyboard_' + botId);
}

function renderBotReplyKeyboard() {
    const el = document.getElementById('botReplyKeyboard');
    if (!el || !activeBotChatId) return;
    const keyboard = getBotReplyKeyboard(activeBotChatId);
    if (!Array.isArray(keyboard) || !keyboard.length) {
        el.style.display = 'none';
        el.innerHTML = '';
        return;
    }
    el.innerHTML = keyboard
        .map((row) => {
            const cells = Array.isArray(row) ? row : [row];
            const btnsHtml = cells
                .map((btn) => {
                    if (!btn) return '';
                    const label = typeof btn === 'object' ? (btn.text ?? btn.label ?? '') : String(btn);
                    const value = typeof btn === 'object' ? (btn.value ?? btn.text ?? '') : String(btn);
                    return `<button class="bot-reply-btn" onclick="sendBotChatMessage(${jsStrAttr(value)})">${escapeHtml(label)}</button>`;
                })
                .join('');
            return `<div class="bot-reply-row">${btnsHtml}</div>`;
        })
        .join('');
    el.style.display = 'flex';
}

function renderBotChatMessages() {
    const container = document.getElementById('messagesList');
    if (!container || !activeBotChatId) return;
    const history = getBotChatHistory(activeBotChatId);
    if (!history.length) {
        const info = getBotInfoCache(activeBotChatId) || {};
        const body = info.description
            ? `Что умеет этот бот?\n\n${renderBotMessageText(info.description)}`
            : 'Нажмите «Запустить бота», чтобы начать общение.';
        container.innerHTML = `<div class="bot-start-card">${body}</div>`;
        return;
    }
    container.innerHTML = history
        .map(
            (m) => `
        <div style="align-self:${m.role === 'user' ? 'flex-end' : 'flex-start'};max-width:85%;
                    background:${m.role === 'user' ? '#007bff' : '#f0f0f0'};color:${m.role === 'user' ? '#fff' : '#000'};
                    padding:8px 10px;border-radius:12px;">
            ${renderBotMessageText(m.text)}
            ${m.role === 'bot' ? renderBotInlineButtons(m.buttons) : ''}
        </div>`
        )
        .join('');
    container.scrollTop = container.scrollHeight;
}
function getCurrentUserName() {
    // 1. Проверяем, есть ли у нас загруженный профиль
    if (currentProfilePayload && currentProfilePayload.names) {
        // Ищем имя с типом ONEME или CUSTOM
        const nameEntry = currentProfilePayload.names.find((n) => n.type === 'ONEME' || n.type === 'CUSTOM');
        if (nameEntry && nameEntry.name) {
            return nameEntry.name;
        }
    }

    // 2. Если профиля нет или там нет имени, пробуем взять из contactsById
    if (selfId && contactsById[selfId]) {
        const contact = contactsById[selfId];
        if (contact.names) {
            const nameEntry = contact.names.find((n) => n.type === 'ONEME' || n.type === 'CUSTOM');
            if (nameEntry && nameEntry.name) {
                return nameEntry.name;
            }
        }
    }

    // 3. Если ничего не нашли — возвращаем заглушку
    return 'Пользователь MAX';
}

// presetText — необязательный аргумент: приходит от клика по инлайн-кнопке
// под сообщением или по пункту меню команд (☰). В этом случае текст поля
// ввода не трогаем и отправляем presetText, как будто пользователь сам его напечатал.
async function sendBotChatMessage(presetText) {
    const input = document.getElementById('messageText');
    const text = (typeof presetText === 'string' ? presetText : input?.value || '').trim();
    if (!text || !activeBotChatId) return;
    const bot = getCustomBots().find((b) => b.id === activeBotChatId);
    if (!bot) return;
    if (typeof presetText !== 'string' && input) input.value = '';
    // Клик по пункту меню — сворачиваем панель, как в Telegram после выбора команды.
    const menuPanel = document.getElementById('botMenuPanel');
    if (menuPanel) menuPanel.style.display = 'none';
    touchCustomBot(activeBotChatId);

    const history = getBotChatHistory(activeBotChatId);
    history.push({ role: 'user', text, ts: Date.now() });
    saveBotChatHistory(activeBotChatId, history);
    renderBotChatMessages();
    updateBotStartUi();
    const fullUrl = normalizeBotBaseUrl(bot.url) + '/api/message';
    console.log('Request URL:', fullUrl);

    try {
        const res = await fetch(normalizeBotBaseUrl(bot.url) + '/api/message', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                chat_id: activeBotChatId,
                user: { id: selfId || null, name: getCurrentUserName() },
                text,
                history: history.slice(-20),
            }),
        });

        if (!res.ok) throw new Error('HTTP ' + res.status);
        const data = await res.json();
        const replyText = data.text || '(пустой ответ)';
        const freshHistory = getBotChatHistory(activeBotChatId);
        freshHistory.push({ role: 'bot', text: replyText, buttons: data.buttons || null, ts: Date.now() });
        saveBotChatHistory(activeBotChatId, freshHistory);
        // Постоянная reply-клавиатура: бот прислал новую — заменяем,
        // прислал remove_keyboard — убираем, ничего не прислал — оставляем как есть.
        if (data.remove_keyboard) {
            saveBotReplyKeyboard(activeBotChatId, null);
        } else if (Array.isArray(data.keyboard)) {
            saveBotReplyKeyboard(activeBotChatId, data.keyboard);
        }
        renderBotChatMessages();
        updateBotStartUi();
    } catch (e) {
        const freshHistory = getBotChatHistory(activeBotChatId);
        freshHistory.push({
            role: 'bot',
            text: '⚠️ Бот недоступен: ' + String(e.message || e),
            ts: Date.now(),
        });
        saveBotChatHistory(activeBotChatId, freshHistory);
        renderBotChatMessages();
        updateBotStartUi();
    }
}
