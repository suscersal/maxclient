// ========================================
// СКАМ-ПРОВЕРКА СООБЩЕНИЙ ЛОКАЛЬНОЙ ИИ-МОДЕЛЬЮ
// ========================================
//
// На Android бридж (bridge.py) прогоняет сообщения через ИИ-модель,
// работающую ПРЯМО В ПРИЛОЖЕНИИ (MediaPipe LLM Inference через
// Chaquopy) — ничего ставить/настраивать не нужно, модель качается
// один раз в фоне сама. На десктопе (или пока модель ещё не
// скачалась) используется fallback на внешний OpenAI-совместимый
// сервер (Ollama/llama.cpp/LM Studio), см. поля URL/модель ниже.

let scamCheckSettingsCache = null;
let scamCheckModelsCache = null;
// Промис первичной загрузки настроек — нужен, чтобы queueScamCheck()
// не "молча" пропускал сообщения, которые отрендерились ДО того, как
// настройки успели прийти с сервера (см. комментарий в queueScamCheck).
let scamCheckSettingsPromise = null;
const scamVerdictCache = {}; // msgId -> { is_scam, confidence, reason }
let scamCheckQueue = [];
let scamCheckBusy = false;

// Модели (особенно слабые on-device) иногда присылают confidence вне
// диапазона 0..100 (300, -500 и т.п.). Бэкенд уже зажимает диапазон,
// но подстраховываемся и на фронте — на случай старого закэшированного
// вердикта или бриджа, запущенного без последнего обновления кода.
function clampPct(v) {
    if (typeof v !== 'number' || isNaN(v)) return v;
    return Math.max(0, Math.min(100, Math.round(v)));
}

// Три категории риска по проценту confidence (те же пороги, что и на
// бэкенде — см. SCAM_THRESHOLD_LIKELY/SCAM_THRESHOLD_SCAM в bridge.py):
// <50 — не скам, [50,90) — вероятно скам, >=90 — скам (красным).
// verdict.category уже приходит с бэкенда, но пересчитываем на всякий
// случай (например, для старого кэша без этого поля).
function scamCategory(verdict) {
    if (verdict && verdict.category) return verdict.category;
    const pct = verdict ? verdict.confidence : null;
    if (typeof pct === 'number') {
        if (pct >= 90) return 'scam';
        if (pct >= 50) return 'likely';
        return 'safe';
    }
    return verdict && verdict.is_scam ? 'scam' : 'safe';
}
// Сколько записей из st.results уже выведено в консоль при опросе
// /api/scam-check/scan-all/status — чтобы при поллинге логировать
// только НОВЫЕ проверенные сообщения, а не весь список каждый раз.
let scamScanLoggedCount = 0;

async function loadScamCheckSettings() {
    try {
        const res = await fetch('/api/scam-check/settings');
        scamCheckSettingsCache = await res.json();
    } catch (e) {
        scamCheckSettingsCache = { enabled: false, url: '', model: '', hfToken: '' };
    }
    return scamCheckSettingsCache;
}

// Гарантирует, что scamCheckSettingsCache уже загружен (или загрузка
// хотя бы запущена), переиспользуя один и тот же промис при
// повторных вызовах — чтобы не слать лишние запросы /settings.
function ensureScamCheckSettingsLoaded() {
    if (!scamCheckSettingsPromise) {
        scamCheckSettingsPromise = loadScamCheckSettings();
    }
    return scamCheckSettingsPromise;
}

function formatBytes(n) {
    if (!n) return '0 МБ';
    return (n / (1024 * 1024)).toFixed(0) + ' МБ';
}

async function loadScamCheckModels() {
    try {
        const res = await fetch('/api/scam-check/models');
        scamCheckModelsCache = await res.json();
    } catch (e) {
        scamCheckModelsCache = { models: [], current: '' };
    }
    return scamCheckModelsCache;
}

function renderScamCheckModelSelect() {
    const wrap = document.getElementById('scamCheckModelSelectWrap');
    if (!wrap) return;
    const data = scamCheckModelsCache;
    if (!data || !data.models || !data.models.length) {
        wrap.innerHTML = '';
        return;
    }
    const options = data.models
        .map(
            (m) => `
            <option value="${escapeHtml(m.id)}" ${m.selected ? 'selected' : ''}>
                ${escapeHtml(m.label)}${m.downloaded ? ' ✓' : ''}
            </option>
        `
        )
        .join('');
    wrap.innerHTML = `
            <div style="margin:14px 0 6px;font-weight:600;">Модель на устройстве</div>
            <div class="settings-row">
                <select id="scamCheckOnDeviceModel" class="setting-value" style="flex:1;"
                        onchange="saveScamCheckSettings()">
                    ${options}
                </select>
            </div>
            <div class="settings-empty" style="text-align:left;font-size:11px;line-height:1.4;margin:2px 0 0;">
                ✓ — уже скачана на этом устройстве. При смене модели старая
                удаляется, новая скачивается автоматически.
            </div>
        `;
}

async function refreshScamCheckModelSelect() {
    await loadScamCheckModels();
    renderScamCheckModelSelect();
}

async function refreshScamCheckModelStatus() {
    const box = document.getElementById('scamCheckModelStatus');
    const barWrap = document.getElementById('scamCheckProgressWrap');
    const bar = document.getElementById('scamCheckProgressBar');
    const deleteBtn = document.getElementById('scamCheckDeleteBtn');
    const retryBtn = document.getElementById('scamCheckRetryBtn');
    if (!box) return;
    try {
        const res = await fetch('/api/scam-check/model-status');
        const st = await res.json();
        if (barWrap) barWrap.style.display = 'none';
        if (deleteBtn) deleteBtn.style.display = 'none';
        if (retryBtn) retryBtn.style.display = 'none';

        if (!st.onDeviceSupported) {
            box.textContent =
                'On-device модель недоступна (не Android-сборка) — используется внешний сервер ниже.';
        } else if (st.modelReady) {
            box.innerHTML =
                '✅ Модель на устройстве готова, проверка работает автоматически. <span class="msg-scam-speed-chip">⚡ Быстро</span>';
            if (deleteBtn) deleteBtn.style.display = '';
        } else if (st.downloading) {
            const pct = st.totalBytes ? Math.round((st.downloadedBytes / st.totalBytes) * 100) : null;
            box.textContent =
                pct != null
                    ? `⏳ Скачивается модель: ${pct}% (${formatBytes(st.downloadedBytes)} / ${formatBytes(st.totalBytes)})`
                    : `⏳ Скачивается модель: ${formatBytes(st.downloadedBytes)}…`;
            if (barWrap && bar) {
                barWrap.style.display = '';
                bar.style.width = (pct != null ? pct : 0) + '%';
            }
            setTimeout(refreshScamCheckModelStatus, 1500);
        } else if (st.error) {
            box.textContent = '❌ Не удалось скачать модель: ' + st.error;
            if (retryBtn) retryBtn.style.display = '';
        } else {
            box.textContent = 'Модель ещё не скачана — начнётся автоматически после включения проверки.';
        }
    } catch (e) {
        box.textContent = '';
    }
}

let transcribeSettingsCache = null;

const TRANSCRIBE_ENGINE_INFO = {
    vosk: { label: 'Vosk (лёгкая, ~40 МБ)', sizeLabel: '~40 МБ' },
    whisper: { label: 'Whisper (точнее, 190 МБ)', sizeLabel: '190 МБ' },
};

function getSelectedTranscribeEngine() {
    const checked = document.querySelector('input[name="transcribeEngine"]:checked');
    return checked?.value || transcribeSettingsCache?.onDeviceEngine || 'vosk';
}

async function loadTranscribeSettings() {
    try {
        const resp = await fetch('/api/transcribe/settings');
        transcribeSettingsCache = await resp.json();
    } catch (e) {
        transcribeSettingsCache = {
            enabled: false,
            url: '',
            model: '',
            language: 'ru',
            onDeviceEngine: 'vosk',
        };
    }
    return transcribeSettingsCache;
}

async function saveTranscribeSettings() {
    const body = {
        enabled: document.getElementById('transcribeEnabled')?.checked || false,
        url: document.getElementById('transcribeUrl')?.value.trim() || '',
        model: document.getElementById('transcribeModel')?.value.trim() || '',
        language: document.getElementById('transcribeLanguage')?.value.trim() || 'ru',
        onDeviceEngine: getSelectedTranscribeEngine(),
    };
    const statusEl = document.getElementById('transcribeSaveStatus');
    try {
        const resp = await fetch('/api/transcribe/settings', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        });
        transcribeSettingsCache = await resp.json();
        if (statusEl) statusEl.textContent = '✅ Сохранено';
        refreshTranscribeModelStatus();
    } catch (e) {
        if (statusEl) statusEl.textContent = '❌ Ошибка: ' + (e.message || e);
    }
}

// Меняем движок (radio) без нажатия "Сохранить" — сразу показываем
// статус его модели, но настройку на бэкенде не трогаем, пока
// пользователь явно не сохранит (соответствует остальным полям формы).
function onTranscribeEngineChange() {
    refreshTranscribeModelStatus();
}

async function refreshTranscribeModelStatus() {
    const box = document.getElementById('transcribeModelStatus');
    const barWrap = document.getElementById('transcribeProgressWrap');
    const bar = document.getElementById('transcribeProgressBar');
    const deleteBtn = document.getElementById('transcribeDeleteBtn');
    const retryBtn = document.getElementById('transcribeRetryBtn');
    if (!box) return;
    const engine = getSelectedTranscribeEngine();
    const sizeLabel = TRANSCRIBE_ENGINE_INFO[engine]?.sizeLabel || '';
    try {
        const res = await fetch('/api/transcribe/model-status?engine=' + encodeURIComponent(engine));
        const st = await res.json();
        console.debug('[transcribe] model-status:', st);
        if (barWrap) barWrap.style.display = 'none';
        if (deleteBtn) deleteBtn.style.display = 'none';
        if (retryBtn) retryBtn.style.display = 'none';

        if (!st.onDeviceSupported) {
            box.textContent =
                'On-device модель недоступна (не Android-сборка) — можно указать внешний сервер ниже.';
        } else if (st.ready) {
            box.innerHTML = '✅ Модель на устройстве готова, распознавание работает офлайн.';
            if (deleteBtn) deleteBtn.style.display = '';
        } else if (st.downloading) {
            const pct = st.totalBytes ? Math.round((st.downloadedBytes / st.totalBytes) * 100) : null;
            box.textContent =
                pct != null
                    ? `⏳ Скачивается модель (${sizeLabel}): ${pct}% (${formatBytes(st.downloadedBytes)} / ${formatBytes(st.totalBytes)})`
                    : `⏳ Скачивается модель: ${formatBytes(st.downloadedBytes)}…`;
            if (barWrap && bar) {
                barWrap.style.display = '';
                bar.style.width = (pct != null ? pct : 0) + '%';
            }
            setTimeout(refreshTranscribeModelStatus, 1500);
        } else if (st.error) {
            console.error('[transcribe] model download error:', st.error, 'full status:', JSON.stringify(st));
            const hdrHex = (st.whisper && st.whisper.debugHeaderHex) || st.debugHeaderHex;
            if (hdrHex) {
                let asText = '';
                try {
                    asText = hdrHex
                        .match(/.{1,2}/g)
                        .map((b) => {
                            const c = parseInt(b, 16);
                            return c >= 32 && c < 127 ? String.fromCharCode(c) : '.';
                        })
                        .join('');
                } catch (e) {}
                console.error('[transcribe] первые 64 байта скачанного файла (hex):', hdrHex);
                console.error('[transcribe] те же байты как текст:', asText);
            }
            box.textContent = '❌ Не удалось скачать модель: ' + st.error;
            if (retryBtn) retryBtn.style.display = '';
        } else {
            box.textContent = `Модель ещё не скачана (${sizeLabel}).`;
            if (retryBtn) {
                retryBtn.style.display = '';
                retryBtn.textContent = '⬇️ Скачать модель';
            }
        }
    } catch (e) {
        console.error('[transcribe] refreshTranscribeModelStatus failed:', e);
        box.textContent = '';
    }
}

async function transcribeModelDownload() {
    const engine = getSelectedTranscribeEngine();
    console.debug('[transcribe] starting download, engine=', engine);
    const r = await fetch('/api/transcribe/model/download?engine=' + encodeURIComponent(engine), {
        method: 'POST',
    });
    console.debug('[transcribe] download POST response status=', r.status);
    try {
        console.debug('[transcribe] download POST response body=', await r.clone().text());
    } catch (e) {}
    refreshTranscribeModelStatus();
}

async function transcribeModelDelete() {
    const engine = getSelectedTranscribeEngine();
    if (
        !confirm(
            'Удалить скачанную модель распознавания речи (' +
                (TRANSCRIBE_ENGINE_INFO[engine]?.label || engine) +
                ')?'
        )
    )
        return;
    await fetch('/api/transcribe/model?engine=' + encodeURIComponent(engine), { method: 'DELETE' });
    refreshTranscribeModelStatus();
}

function transcribeModelImportPick() {
    document.getElementById('transcribeModelImportInput')?.click();
}

async function transcribeModelImportFile(input) {
    const file = input.files && input.files[0];
    input.value = ''; // чтобы повторный выбор того же файла снова триггерил change
    if (!file) return;
    const engine = getSelectedTranscribeEngine();
    const box = document.getElementById('transcribeModelStatus');
    const importBtn = document.getElementById('transcribeImportBtn');
    const label = TRANSCRIBE_ENGINE_INFO[engine]?.label || engine;
    if (engine === 'vosk' && !/\.zip$/i.test(file.name)) {
        if (
            !confirm(
                `Файл «${file.name}» не похож на .zip — для Vosk обычно нужен архив модели с alphacephei.com. Всё равно попробовать?`
            )
        )
            return;
    }
    if (engine === 'whisper' && !/\.bin$/i.test(file.name)) {
        if (
            !confirm(
                `Файл «${file.name}» не похож на .bin — для Whisper нужен ggml-файл whisper.cpp (например ggml-large-v3-turbo.bin). Всё равно попробовать?`
            )
        )
            return;
    }
    if (importBtn) importBtn.disabled = true;
    if (box)
        box.textContent = `⏳ Импортируется «${file.name}» как модель ${label} — для больших файлов это может занять минуту-другую…`;
    try {
        const fd = new FormData();
        fd.append('file', file, file.name);
        const resp = await fetch('/api/transcribe/model/import?engine=' + encodeURIComponent(engine), {
            method: 'POST',
            body: fd,
        });
        const data = await resp.json();
        if (!resp.ok) throw new Error(data.error || 'не удалось импортировать модель');
    } catch (e) {
        if (box) box.textContent = '❌ Импорт не удался: ' + (e.message || e);
    } finally {
        if (importBtn) importBtn.disabled = false;
        refreshTranscribeModelStatus();
    }
}

async function runTranscribeJavaDiag() {
    const el = document.getElementById('transcribeDiagOut');
    if (el) el.textContent = 'Проверяю…';
    try {
        const resp = await fetch('/api/debug/java-diag');
        const data = await resp.json();
        console.log('[java-diag]', JSON.stringify(data));
        if (el) el.textContent = JSON.stringify(data, null, 1);
    } catch (e) {
        console.error('[java-diag] fetch failed', e.message);
        if (el) el.textContent = '⚠️ ' + e.message;
    }
}

function renderTranscribePage() {
    if (!transcribeSettingsCache) {
        loadTranscribeSettings().then(() => refreshTranscribeModelStatus());
    }
    setTimeout(refreshTranscribeModelStatus, 0);
    return ``;
}

function renderDebugDumpPage() {
    const enabled = getDebugDumpEnabled();
    return `
    <div class="settings-empty" style="text-align:left;line-height:1.5;margin-bottom:12px;">
        Выводить в debug-консоль (браузера, F12) полный JSON-дамп ответов
        сервера при синхронизации — профиль, список чатов, контакты и
        загружаемые сообщения. Полезно при отладке ошибок, но дамп большой
        и содержит чувствительные данные, поэтому по умолчанию выключено.
    </div>
    <div class="settings-row">
        <label style="display:flex;align-items:center;gap:8px;">
            <input type="checkbox" id="debugDumpEnabled" ${enabled ? 'checked' : ''}
                   onchange="setDebugDumpEnabled(this.checked)">
            Выводить полный дамп в консоль
        </label>
    </div>
    <div class="settings-row">
        <label style="display:flex;align-items:center;gap:8px;">
            <input type="checkbox" id="logPanelEnabled" ${getLogPanelEnabled() ? 'checked' : ''}
                   onchange="setLogPanelEnabled(this.checked)">
            Показывать лог ниже (тот же, что раньше торчал под чатом)
        </label>
    </div>
    <button type="button" class="settings-menu-item" style="width:auto;padding:6px 12px;margin:6px 0;" onclick="fetchPyLogOnce()">Обновить логи сервера</button>
    <div id="debugDumpLogSlot"></div>
`;
}

// #logSection/#log — тот самый живой элемент, в который пишет
// log(). Раньше он всегда сидел в основной вёрстке под чатом;
// теперь физически переносим тот же DOM-узел (не копию — с уже
// накопленными записями) сюда при открытии страницы, а видимость
// внутри регулирует тот же чекбокс/getLogPanelEnabled(), что и
// раньше.
function mountDebugLogPanel() {
    const slot = document.getElementById('debugDumpLogSlot');
    const section = document.getElementById('logSection');
    if (slot && section && section.parentElement !== slot) {
        slot.appendChild(section);
    }
    if (section) section.classList.toggle('hidden', !getLogPanelEnabled());
    fetchPyLogOnce();
    clearInterval(_pyLogPollTimer);
    _pyLogPollTimer = setInterval(fetchPyLogOnce, 3000);
}
let _pyLogPollTimer = null;
function stopPyLogPoll() {
    clearInterval(_pyLogPollTimer);
    _pyLogPollTimer = null;
}

// В APK нет терминала — без этого строки вида "[push] Отправлена
// регистрация..." из bridge.py физически негде увидеть. Подтягиваем
// последние записи с /api/debug/pylog прямо в ту же панель "Лог"
// (помечены префиксом [py], чтобы не путать с JS-логами).
let _pyLogShown = new Set();
async function fetchPyLogOnce() {
    try {
        const res = await fetch('/api/debug/pylog');
        const data = await res.json();
        (data.lines || []).forEach((line) => {
            if (_pyLogShown.has(line)) return;
            _pyLogShown.add(line);
            log('[py] ' + line, line.includes(' ERROR') || line.includes(' WARNING') ? 'error' : 'info');
        });
    } catch (e) {
        /* bridge.py мог ещё не успеть поднять этот роут — не критично */
    }
}

function renderScamCheckPage() {
    const cfg = scamCheckSettingsCache || {
        enabled: false,
        url: 'http://localhost:11434/v1/chat/completions',
        model: 'llama3.1',
        hfToken: '',
    };
    setTimeout(refreshScamCheckModelStatus, 0);
    setTimeout(refreshScamCheckModelSelect, 0);
    return `
    <div class="settings-empty" style="text-align:left;line-height:1.5;margin-bottom:12px;">
        Проверка новых сообщений на скам/мошенничество ИИ-моделью. На Android
        модель работает прямо в приложении (скачивается один раз в фоне после
        включения) — текст сообщений никуда не отправляется.
    </div>
    <div class="settings-row">
        <label style="display:flex;align-items:center;gap:8px;">
            <input type="checkbox" id="scamCheckEnabled" ${cfg.enabled ? 'checked' : ''}>
            Включить проверку
        </label>
    </div>
    <div id="scamCheckModelSelectWrap"></div>
    <div id="scamCheckModelStatus" style="font-size:12px;color:#888;margin:6px 0 4px;"></div>
    <div id="scamCheckProgressWrap" style="display:none;height:6px;border-radius:3px;background:rgba(0,0,0,0.08);overflow:hidden;margin-bottom:10px;">
        <div id="scamCheckProgressBar" style="height:100%;width:0%;background:#4caf50;transition:width .3s;"></div>
    </div>
    <div style="display:flex;gap:8px;margin-bottom:10px;">
        <button id="scamCheckDeleteBtn" class="settings-menu-item danger" style="display:none;width:auto;padding:6px 10px;" onclick="deleteScamCheckModel()">🗑️ Удалить модель с устройства</button>
        <button id="scamCheckRetryBtn" class="settings-menu-item" style="display:none;width:auto;padding:6px 10px;" onclick="retryScamCheckDownload()">🔁 Повторить скачивание</button>
    </div>
    <div style="display:flex;gap:8px;margin-bottom:10px;flex-wrap:wrap;">
        <button class="settings-menu-item" style="width:auto;padding:6px 10px;" onclick="importScamCheckModelFile()">📥 Импортировать скачанный .task</button>
        <button class="settings-menu-item" style="width:auto;padding:6px 10px;" onclick="scanScamCheckModelFolder()">📂 Найти в папке</button>
    </div>
    <hr class="settings-menu-divider">
    <div style="margin:14px 0 6px;font-weight:600;">Внешний сервер (fallback, для десктопа)</div>
    <div class="settings-row">
        <input class="setting-key" id="scamCheckUrl" placeholder="http://localhost:11434/v1/chat/completions"
               value="${escapeHtml(cfg.url || '')}" style="flex:1;">
    </div>
    <div class="settings-row">
        <input class="setting-value" id="scamCheckModel" placeholder="Имя модели (например llama3.1)"
               value="${escapeHtml(cfg.model || '')}" style="flex:1;">
    </div>
    <div class="settings-content-footer">
        <button class="btn-save" onclick="saveScamCheckSettings()">💾 Сохранить</button>
    </div>
    <div id="scamCheckStatus" style="font-size:12px;color:#888;margin-top:8px;"></div>
    <div class="settings-empty" style="text-align:left;font-size:11px;line-height:1.4;margin-top:14px;">
        Чтобы проверить конкретный чат — откройте его → профиль (иконка/имя
        собеседника вверху) → «🛡️ Проверить чат на скам».
    </div>
`;
}

async function saveScamCheckSettings() {
    const enabled = document.getElementById('scamCheckEnabled')?.checked || false;
    const url = document.getElementById('scamCheckUrl')?.value.trim() || '';
    const model = document.getElementById('scamCheckModel')?.value.trim() || '';
    const onDeviceModelId = document.getElementById('scamCheckOnDeviceModel')?.value || undefined;
    const statusEl = document.getElementById('scamCheckStatus');
    try {
        const res = await fetch('/api/scam-check/settings', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ enabled, url, model, onDeviceModelId }),
        });
        const json = await res.json();
        if (!json.ok) throw new Error(json.error || 'unknown error');
        scamCheckSettingsCache = json;
        if (statusEl) statusEl.textContent = '✅ Сохранено';
        refreshScamCheckModelStatus();
        refreshScamCheckModelSelect();
    } catch (e) {
        if (statusEl) statusEl.textContent = '❌ Ошибка: ' + (e.message || e);
    }
}

async function deleteScamCheckModel() {
    try {
        await fetch('/api/scam-check/model', { method: 'DELETE' });
    } catch (e) {
        /* ignore */
    }
    refreshScamCheckModelStatus();
    refreshScamCheckModelSelect();
}

async function retryScamCheckDownload() {
    // Токен из поля мог поменяться, но ещё не сохранён — сохраняем
    // настройки заново перед повторной попыткой, чтобы бридж уже
    // использовал актуальный hfToken.
    await saveScamCheckSettings();
    try {
        await fetch('/api/scam-check/model/redownload', { method: 'POST' });
    } catch (e) {
        /* ignore */
    }
    refreshScamCheckModelStatus();
}
async function importScamCheckModelFile() {
    if (!window.AndroidModelImport || !AndroidModelImport.isAvailable()) {
        alert('Импорт файла модели доступен только в Android-приложении.');
        return;
    }
    const modelId =
        document.getElementById('scamCheckOnDeviceModel')?.value ||
        (scamCheckModelsCache && scamCheckModelsCache.current) ||
        '';
    if (!modelId) {
        alert('Сначала выберите модель в списке выше.');
        return;
    }
    const statusEl = document.getElementById('scamCheckModelStatus');
    if (statusEl) statusEl.textContent = '⏳ Выберите файл модели (.task)…';
    AndroidModelImport.pickAndImport(modelId);
}

window.onAndroidModelImportResult = function (res) {
    if (res && res.ok) {
        refreshScamCheckModelStatus();
        refreshScamCheckModelSelect();
    } else {
        const statusEl = document.getElementById('scamCheckModelStatus');
        if (statusEl)
            statusEl.textContent = '❌ Импорт не удался: ' + ((res && res.error) || 'неизвестная ошибка');
    }
};

async function scanScamCheckModelFolder() {
    if (!window.AndroidModelImport || !AndroidModelImport.isAvailable()) {
        alert('Поиск .task-файлов доступен только в Android-приложении.');
        return;
    }
    const statusEl = document.getElementById('scamCheckModelStatus');
    if (statusEl) statusEl.textContent = '⏳ Выберите папку (например «Загрузки»)…';
    AndroidModelImport.scanFolder();
}

window.onAndroidModelScanResult = function (res) {
    const box = document.getElementById('scamCheckModelStatus');
    if (!res || !res.ok) {
        if (box) box.textContent = '❌ ' + ((res && res.error) || 'Не удалось прочитать папку');
        return;
    }
    if (!res.items || !res.items.length) {
        if (box) box.textContent = 'В выбранной папке .task-файлы не найдены.';
        return;
    }
    const modelId =
        document.getElementById('scamCheckOnDeviceModel')?.value ||
        (scamCheckModelsCache && scamCheckModelsCache.current) ||
        '';
    const list = res.items
        .map(
            (it) =>
                `<div class="settings-row" style="align-items:center;">
        <span style="flex:1;font-size:12px;word-break:break-all;">${escapeHtml(it.name)}</span>
        <button class="settings-menu-item" style="width:auto;padding:4px 8px;"
                onclick='AndroidModelImport.importFromUri(${JSON.stringify(it.uri)}, ${JSON.stringify(modelId)})'>
            Импортировать
        </button>
    </div>`
        )
        .join('');
    if (box) box.innerHTML = 'Найдены файлы модели в папке:' + list;
};

// Проверяем не чаще, чем по одному сообщению за раз — локальная модель
// на обычном железе не тянет параллельные запросы без деградации.
async function queueScamCheck(msgId, text, context) {
    if (!text) {
        scamLog('[scam-check] skip: пустой текст сообщения', { msgId });
        return;
    }
    if (scamVerdictCache[msgId]) {
        scamLog('[scam-check] skip: вердикт уже в кэше', { msgId, verdict: scamVerdictCache[msgId] });
        return;
    }
    // РАНЬШЕ здесь была проверка `if (!scamCheckSettingsCache || ...) return`
    // ДО первого ответа /api/scam-check/settings — а loadScamCheckSettings()
    // на старте приложения не await-ится (см. вызов рядом с connect()).
    // Из-за этого первые же сообщения, отрисованные при открытии/подгрузке
    // истории чата СРАЗУ после старта, вызывали queueScamCheck() раньше,
    // чем настройки успевали прийти с сервера — проверка тихо
    // пропускалась. А т.к. msgId сразу попадает в existingIds при
    // рендере, повторно этот же элемент никогда не перерисовывается —
    // сообщение так и оставалось непроверенным навсегда, даже когда
    // проверка включена и настройки в итоге загрузились.
    // Теперь вместо немедленного skip — дожидаемся первой загрузки
    // настроек (или её результата, если уже загружены) и только
    // потом решаем, продолжать проверку или нет.
    if (!scamCheckSettingsCache) {
        await ensureScamCheckSettingsLoaded();
    }
    if (!scamCheckSettingsCache || !scamCheckSettingsCache.enabled) {
        scamLog('[scam-check] skip: проверка выключена', { msgId, settings: scamCheckSettingsCache });
        return;
    }
    // Вердикт мог прийти, пока мы ждали настройки (или сообщение уже
    // поставлено в очередь другим путём) — проверяем ещё раз.
    if (scamVerdictCache[msgId]) return;
    scamLog('[scam-check] queued', { msgId, text, contextLen: (context || '').length });
    // unshift, а не push: сообщения ставятся в очередь в том порядке,
    // в котором рендерятся (обычно от старых к новым), а по запросу
    // "сначала новейшие" реальные скам-попытки интереснее только что
    // пришедших сообщений — поэтому каждое следующее (более новое)
    // сообщение встаёт в НАЧАЛО очереди и обгоняет уже ждущие там
    // более старые.
    scamCheckQueue.unshift({ msgId, text, context: context || '' });
    processScamCheckQueue();
}

async function processScamCheckQueue() {
    if (scamCheckBusy) return;
    const job = scamCheckQueue.shift();
    if (!job) return;
    scamCheckBusy = true;
    scamLog('[scam-check] sending request', job);
    try {
        const res = await fetch('/api/scam-check', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ text: job.text, context: job.context || '' }),
        });
        if (res.ok) {
            const verdict = await res.json();
            if (typeof verdict.confidence === 'number') {
                verdict.confidence = clampPct(verdict.confidence);
            }
            scamLog('[scam-check] verdict received', { msgId: job.msgId, verdict });
            scamVerdictCache[job.msgId] = verdict;
            applyScamVerdictToDom(job.msgId, verdict);
        } else {
            const errText = await res.text();
            scamWarn('[scam-check] server returned error', res.status, errText);
        }
    } catch (e) {
        scamWarn('[scam-check] request failed (fetch exception)', e);
    } finally {
        scamCheckBusy = false;
        if (scamCheckQueue.length) processScamCheckQueue();
    }
}

function applyScamVerdictToDom(msgId, verdict) {
    const el = document.querySelector(`.msg-bubble[data-msg-id="${msgId}"] .msg-scam-badge`);
    if (!el) {
        scamWarn(
            '[scam-check] badge element not found in DOM for msgId',
            msgId,
            '(сообщение уже перерисовано/удалено?)'
        );
        return;
    }
    const pct =
        typeof verdict.confidence === 'number' ? clampPct(verdict.confidence) : (verdict.confidence ?? '?');
    const cat = scamCategory(verdict);
    el.style.display = '';
    el.classList.remove('msg-scam-badge-safe', 'msg-scam-badge-likely');
    if (cat === 'scam') {
        el.textContent = `⚠️ Похоже на скам (${pct}%): ${verdict.reason || ''}`;
    } else if (cat === 'likely') {
        el.classList.add('msg-scam-badge-likely');
        el.textContent = `⚠️ Вероятно скам (${pct}%): ${verdict.reason || ''}`;
    } else {
        // Раньше бейдж просто удалялся для "чистых" сообщений — теперь
        // процент риска показываем всегда, даже когда это не скам.
        el.classList.add('msg-scam-badge-safe');
        el.textContent = `✅ Скам-проверка: ${pct}% риска`;
    }
}
