// --- Расшифровка голосовых сообщений ---
// Основной путь — штатная серверная функция самого MAX (opcode 202,
// /api/transcribe/max-native): работает от своей же авторизованной
// сессии, ничего стороннего не задействует, ключей/своего сервера не
// требует. Если audioId недоступен (старый чат) или max-native не
// сработал — fallback на внешний провайдер (custom/yandex/groq),
// настроенный в openTranscribeSettings, через /api/transcribe.
async function transcribeViaMaxNative(chatId, messageId, audioId) {
    // ВАЖНО: messageId у MAX — 18-значное число (например
    // 117026493368903871), что больше Number.MAX_SAFE_INTEGER
    // (9007199254740991). Number(messageId) молча теряет точность
    // (последняя цифра меняется), из-за чего сервер получает чуть
    // другой messageId и не находит нужное медиа (отсюда странные
    // ответы вида "видео заблокировано или удалено" — это ошибка
    // по СЛУЧАЙНОМУ другому сообщению/медиа). Поэтому messageId
    // отправляем строкой как есть, без Number(); bridge.py разбирает
    // строку через int() на своей стороне (в Python это безопасно).
    const resp = await fetch('/api/transcribe/max-native', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chatId: Number(chatId), messageId: String(messageId), mediaId: audioId }),
    });
    const data = await resp.json();
    if (!resp.ok || data.error) throw new Error(data.error || 'HTTP ' + resp.status);
    return data.text;
}

// Сначала распознаём на устройстве (TinyASR). false — не вышло, дальше путь через сервер MAX.
async function transcribeLocally(uid, getUrl) {
    const box = document.getElementById(uid + '_transcript');
    const btn = document.getElementById(uid + '_t_btn');
    if (!box || !window.mxAsr) return false;
    if (btn) {
        btn.disabled = true;
        btn.textContent = '…';
    }
    showTranscriptBox(box);
    box.style.color = '#888';
    box.textContent = 'Распознаю на устройстве… (в первый раз скачивается модель, ~33 МБ)';
    try {
        const text = await window.mxAsr.transcribe(await getUrl());
        box.style.color = text ? '' : '#888';
        box.textContent = text || '(пусто — речь не распознана)';
        return true;
    } catch (e) {
        console.warn('[transcribe][tinyasr] не удалось:', e.message);
        box.textContent = '⚠️ Локально распознать не удалось: ' + e.message;
        return false;
    } finally {
        if (btn) {
            btn.disabled = false;
            btn.textContent = '📝';
        }
    }
}

async function transcribeVoiceMessage(uid, messageId, chatId, audioId, rawUrl, force) {
    console.debug('[transcribe] старт распознавания (нажата кнопка 📝):', {
        uid,
        messageId,
        chatId,
        audioId,
        force: !!force,
    });

    if (rawUrl && (await transcribeLocally(uid, () => '/video?url=' + encodeURIComponent(rawUrl)))) return;

    // Запасной путь не локальный: запрос (opcode 202) уходит
    // на сервер MAX от своей же авторизованной сессии — внешних
    // провайдеров/своих серверов в этом клиенте больше нет (как и в
    // Komet — там тоже только штатный путь, см.
    // lib/backend/modules/messages.dart:requestTranscription).
    const confirmed = window.confirm(
        'Аудио этого голосового сообщения будет отправлено на сервер ' +
            'для расшифровки (это не полностью локальная обработка). Продолжить?'
    );
    if (!confirmed) {
        console.debug('[transcribe] отменено пользователем (диалог подтверждения)');
        return;
    }

    const btn = document.getElementById(uid + '_t_btn');
    const box = document.getElementById(uid + '_transcript');
    if (!box) {
        console.error('[transcribe] не найден элемент #' + uid + '_transcript — распознавание отменено');
        return;
    }
    if (audioId == null) {
        box.style.color = '#c00';
        showTranscriptBox(box);
        box.textContent = '⚠️ Нет audioId — расшифровка недоступна для этого сообщения';
        return;
    }

    if (btn) {
        btn.disabled = true;
        btn.textContent = '…';
    }
    showTranscriptBox(box);
    box.style.color = '#888';
    box.textContent = 'Распознаю…';

    // Сервер MAX иногда отвечает status=0 ("ещё обрабатывается") —
    // в этом случае недолго поллим сам эндпоинт.
    const MAX_NATIVE_ATTEMPTS = 5;
    const MAX_NATIVE_POLL_MS = 2000;
    for (let attempt = 0; attempt < MAX_NATIVE_ATTEMPTS; attempt++) {
        try {
            const text = await transcribeViaMaxNative(chatId, messageId, audioId);
            console.debug('[transcribe][max-native] успех:', text);
            box.style.color = text.trim() ? '' : '#888';
            box.textContent = text.trim() ? text : '(пусто — речь не распознана)';
            if (btn) {
                btn.disabled = false;
                btn.textContent = '📝';
            }
            return;
        } catch (e) {
            const stillProcessing = /status=0/.test(e.message || '');
            console.warn(
                `[transcribe][max-native] попытка ${attempt + 1}/${MAX_NATIVE_ATTEMPTS} не удалась:`,
                e.message
            );
            if (!stillProcessing) {
                box.style.color = '#c00';
                box.textContent = '⚠️ ' + (e.message || 'Ошибка распознавания');
                if (btn) {
                    btn.disabled = false;
                    btn.textContent = '📝';
                }
                return;
            }
            await new Promise((r) => setTimeout(r, MAX_NATIVE_POLL_MS));
        }
    }
    box.style.color = '#c00';
    box.textContent = '⚠️ Сервер MAX не ответил — попробуйте ещё раз позже';
    if (btn) {
        btn.disabled = false;
        btn.textContent = '📝';
    }
}

// Волна амплитуды голосового — поле 'wave' у вложения (Komet:
// AudioAttachment.fromMap читает map['wave'], в Dart-модели
// переименовывает в waveform; на проводе это либо строка, где код
// символа = амплитуда 0-255, либо массив чисел 0-255 после
// распаковки msgpack bin). Даунсэмплим до фиксированного числа
// столбиков — сырых точек обычно намного больше, чем нужно для
// компактного отображения.
const VOICE_WAVE_BARS = 32;
function parseVoiceWave(raw) {
    if (!raw) return null;
    let samples;
    if (typeof raw === 'string') {
        samples = Array.from(raw, (c) => c.charCodeAt(0));
    } else if (Array.isArray(raw)) {
        samples = raw;
    } else {
        return null;
    }
    if (!samples.length) return null;
    const max = Math.max(1, ...samples);
    const bars = [];
    for (let i = 0; i < VOICE_WAVE_BARS; i++) {
        const start = Math.floor((i * samples.length) / VOICE_WAVE_BARS);
        const end = Math.max(start + 1, Math.floor(((i + 1) * samples.length) / VOICE_WAVE_BARS));
        let sum = 0,
            count = 0;
        for (let j = start; j < end && j < samples.length; j++) {
            sum += samples[j];
            count++;
        }
        bars.push(count ? sum / count / max : 0.1);
    }
    return bars;
}

function createAudioPlayer(messageId, chatId, attach) {
    const src = resolveMediaSrc(attach);
    const rawUrl = attach.baseUrl || attach.fileUrl || attach.url || '';
    const totalLabel = attach.duration ? formatTime(Math.round(attach.duration / 1000)) : '';
    if (!src) {
        return `<div class="msg-file" style="color:#888;">🎤 Голосовое сообщение ${totalLabel ? '(' + totalLabel + ')' : ''} — недоступно</div>`;
    }
    const uid = 'voiceplayer_' + ++audioPlayerSeq;
    // audioId — отдельный ID медиа голосового (не fileId), нужен для
    // штатной серверной расшифровки MAX (opcode 202) — см. Komet
    // lib/models/attachment.dart (map['audioId']). Если сервер его не
    // прислал (старый чат/иная версия протокола) — используем fallback
    // на внешний провайдер (custom/yandex/groq) по rawUrl, как раньше.
    const audioId = attach.audioId ?? attach.mediaId ?? null;
    const transcribeBtn =
        audioId != null
            ? `
    <button type="button" id="${uid}_t_btn" title="Расшифровать"
            onclick="transcribeVoiceMessage('${uid}', '${messageId}', '${chatId}', ${audioId != null ? audioId : 'null'}, '${rawUrl.replace(/'/g, "\\'")}', false)"
            style="flex:0 0 auto;border:none;background:none;cursor:pointer;font-size:14px;padding:2px 4px;">📝</button>`
            : '';

    // Полоса амплитуды (waveform) — как в Telegram, вместо плоской
    // линии прогресса. attach.wave (см. Komet: AudioAttachment,
    // сырое поле 'wave') — не всегда присутствует (старые сообщения,
    // другой источник записи), тогда используем прежнюю плоскую
    // полосу как честный фолбэк, а не рисуем волну из ничего.
    const waveBars = parseVoiceWave(attach.wave);
    const BAR_W = 2,
        BAR_GAP = 2;
    let progressHtml;
    if (waveBars) {
        const waveWidthPx = waveBars.length * (BAR_W + BAR_GAP) - BAR_GAP;
        const renderBars = (color) =>
            waveBars
                .map(
                    (h) =>
                        `<span style="width:${BAR_W}px;flex:0 0 ${BAR_W}px;height:${Math.max(3, Math.round(h * 20))}px;background:${color};border-radius:1px;"></span>`
                )
                .join('');
        progressHtml = `
    <div class="voice-wave" onclick="seekAudioPlayer(event,'${uid}')"
         style="position:relative;width:${waveWidthPx}px;height:22px;cursor:pointer;flex:0 0 auto;">
      <div style="position:absolute;inset:0;display:flex;align-items:flex-end;gap:${BAR_GAP}px;">
        ${renderBars('rgba(120,120,120,.35)')}
      </div>
      <div class="voice-wave-fill" style="position:absolute;left:0;top:0;bottom:0;width:0%;overflow:hidden;">
        <div style="display:flex;align-items:flex-end;gap:${BAR_GAP}px;width:${waveWidthPx}px;height:100%;">
          ${renderBars('var(--tg-blue,#2196f3)')}
        </div>
      </div>
    </div>`;
    } else {
        progressHtml = `
    <div class="voice-progress-track" onclick="seekAudioPlayer(event, '${uid}')"
        style="flex:1 1 auto;height:4px;border-radius:2px;background:rgba(0,0,0,0.15);position:relative;cursor:pointer;">
      <div class="voice-progress-fill" style="position:absolute;left:0;top:0;bottom:0;width:0%;border-radius:2px;background:var(--tg-blue,#2196f3);"></div>
    </div>`;
    }

    // <audio> без атрибута controls — интерфейс полностью свой,
    // элемент используется только как источник звука/событий.
    return `
  <div class="msg-audio-player" id="${uid}" data-duration-ms="${attach.duration || 0}"
       style="display:flex;flex-direction:column;gap:4px;min-width:220px;max-width:280px;">
  <div style="display:flex;align-items:center;gap:10px;">
    <audio preload="none" src="${src}" style="display:none;"></audio>
    <button type="button" class="voice-play-btn" onclick="toggleAudioPlayer('${uid}')"
        style="flex:0 0 auto;width:34px;height:34px;border-radius:50%;border:none;background:#2196f3;color:#fff;cursor:pointer;display:flex;align-items:center;justify-content:center;font-size:14px;">▶</button>
    ${progressHtml}
    <span class="voice-time-label" style="flex:0 0 auto;font-size:11px;color:#888;min-width:32px;text-align:right;">${totalLabel || '0:00'}</span>
    ${transcribeBtn}
  </div>
  <div id="${uid}_transcript" class="transcript-box" style="font-size:12.5px;line-height:1.4;padding:0 2px;white-space:pre-wrap;"></div>
  </div>`;
}

function toggleAudioPlayer(uid) {
    const root = document.getElementById(uid);
    if (!root) return;
    const audio = root.querySelector('audio');
    const btn = root.querySelector('.voice-play-btn');
    if (!audio) return;
    if (audio.paused) {
        // На всякий случай ставим на паузу остальные плееры — как в
        // большинстве мессенджеров, одновременно играет одно голосовое.
        document.querySelectorAll('.msg-audio-player audio').forEach((a) => {
            if (a !== audio && !a.paused) {
                a.pause();
                const otherRoot = a.closest('.msg-audio-player');
                const otherBtn = otherRoot?.querySelector('.voice-play-btn');
                if (otherBtn) otherBtn.textContent = '▶';
            }
        });
        audio.play().catch(() => {});
        btn.textContent = '⏸';
    } else {
        audio.pause();
        btn.textContent = '▶';
    }
}

function seekAudioPlayer(e, uid) {
    const root = document.getElementById(uid);
    if (!root) return;
    const audio = root.querySelector('audio');
    const track = root.querySelector('.voice-wave, .voice-progress-track');
    if (!audio || !track || !audio.duration) return;
    const rect = track.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
    audio.currentTime = ratio * audio.duration;
}

document.addEventListener(
    'timeupdate',
    (e) => {
        if (!(e.target instanceof HTMLAudioElement)) return;
        const root = e.target.closest('.msg-audio-player');
        if (!root) return;
        const fill = root.querySelector('.voice-wave-fill, .voice-progress-fill');
        const label = root.querySelector('.voice-time-label');
        const dur = e.target.duration || Number(root.dataset.durationMs) / 1000 || 0;
        if (fill && dur) fill.style.width = Math.min(100, (e.target.currentTime / dur) * 100) + '%';
        if (label) label.textContent = formatTime(Math.round(e.target.currentTime));
    },
    true
);

document.addEventListener(
    'ended',
    (e) => {
        if (!(e.target instanceof HTMLAudioElement)) return;
        const root = e.target.closest('.msg-audio-player');
        if (!root) return;
        const btn = root.querySelector('.voice-play-btn');
        const fill = root.querySelector('.voice-wave-fill, .voice-progress-fill');
        const label = root.querySelector('.voice-time-label');
        if (btn) btn.textContent = '▶';
        if (fill) fill.style.width = '0%';
        if (label) label.textContent = formatTime(Math.round((Number(root.dataset.durationMs) || 0) / 1000));
    },
    true
);

// Видео-кружок (video note, videoType === 1 / isNote в Komet).
// ВАЖНО: в отличие от AUDIO/PHOTO, у VIDEO-вложений (обычных и
// кружочков) сервер не кладёт готовый playable URL в baseUrl/url —
// там только token+videoId, а реальную ссылку нужно резолвить
// отдельным запросом (opcode 83, см. /api/video-sources) — так же,
// как это уже делает обычное видео в createVideoPreview/
// inlineVideoTap. Раньше здесь ошибочно ждали attach.baseUrl
// напрямую — отсюда и "недоступно" на каждый присланный кружок.
// Резолвим по клику (лениво, чтобы не грузить видео заранее).
function createVideoNotePlayer(messageId, chatId, attach) {
    const size = 200;
    const durationLabel = attach.duration ? formatTime(Math.round(attach.duration / 1000)) : '';
    const token = attach.token || attach.videoToken || '';
    const videoId = attach.videoId || 0;
    const uid = 'note_' + Math.random().toString(36).slice(2, 9);
    if (!token || !videoId) {
        return `<div class="msg-file" style="color:#888;">⏺️ Видео-кружок ${durationLabel ? '(' + durationLabel + ')' : ''} — недоступно</div>`;
    }
    // "thumbnail" в реальном ответе сервера указывает на тот же
    // видео-эндпоинт (v.oneme.ru/videoMsg?...), а не на статичную
    // картинку — /img через него отдаёт не image, грузить это как
    // <img> нельзя. Зато у сообщения обычно есть attach.previewData —
    // маленькое локальное блюр-превью, оно приходит вместе с
    // сообщением (без сети) и в Komet тоже показывается сразу
    // (video_note_bubble.dart: Image.memory(preview)) — используем
    // его как фон вместо голой иконки ⏺️.
    const previewUrl = attach.previewData ? hexPreviewToDataUrl(attach.previewData) : null;
    // Расшифровка: на момент прошлой версии этого файла в MAX её для
    // видео-кружков не было (и в снапшоте Komet, который есть под
    // рукой, её тоже нет — video_note_bubble.dart без кнопки). Но в
    // мае 2026 MAX выкатил серверную расшифровку видеосообщений
    // (тот же принцип, что у голосовых — просто позже добавили),
    // поэтому кнопку возвращаем и дергаем тот же штатный путь
    // (opcode 202, mediaId = videoId).
    return `
  <div style="display:inline-block;">
    <div class="msg-video-note" id="${uid}"
         data-msg-id="${messageId}" data-chat-id="${chatId}" data-token="${token}" data-video-id="${videoId}"
         style="width:${size}px;height:${size}px;border-radius:50%;overflow:hidden;position:relative;cursor:pointer;background:#000;"
         onclick="playVideoNoteInline('${uid}')">
      <div class="video-note-placeholder" style="position:absolute;inset:0;display:flex;align-items:center;justify-content:center;${previewUrl ? `background-image:url('${previewUrl}');background-size:cover;background-position:center;` : 'background:#1a1a1a;'}color:#666;font-size:32px;">${previewUrl ? '' : '⏺️'}</div>
      <div class="video-note-play-overlay"
           style="position:absolute;inset:0;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,0.25);color:#fff;font-size:28px;">▶</div>
      ${durationLabel ? `<span style="position:absolute;bottom:6px;right:10px;color:#fff;font-size:11px;text-shadow:0 0 4px rgba(0,0,0,0.8);">${durationLabel}</span>` : ''}
    </div>
    <div style="display:flex;align-items:center;gap:4px;margin-top:4px;">
      <button type="button" id="${uid}_t_btn" title="Расшифровать"
              onclick="event.stopPropagation(); transcribeVideoNote('${uid}', '${messageId}', '${chatId}', ${videoId})"
              style="border:none;background:none;cursor:pointer;font-size:14px;padding:2px 4px;">📝</button>
    </div>
    <div id="${uid}_transcript" class="transcript-box" style="max-width:${size}px;font-size:12px;white-space:pre-wrap;"></div>
  </div>`;
}

// Расшифровка видео-кружка — тот же штатный путь MAX (opcode 202),
// что и у голосовых (см. transcribeVoiceMessage/transcribeViaMaxNative
// выше), просто mediaId = videoId вместо audioId. Без внешнего
// провайдера — его в этом клиенте больше нет.
async function transcribeVideoNote(uid, messageId, chatId, videoId) {
    console.debug('[transcribe][video-note] старт распознавания (нажата кнопка 📝):', {
        uid,
        messageId,
        chatId,
        videoId,
    });

    const local = await transcribeLocally(uid, async () => {
        const d = document.getElementById(uid).dataset;
        const res = await fetch('/api/video-sources', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ messageId, chatId, token: d.token, videoId: d.videoId }),
        });
        const s = (await res.json()).sources || {};
        const url = s['480p'] || s['720p'] || Object.values(s)[0];
        if (!url) throw new Error('нет ссылки на видео');
        return '/video?url=' + encodeURIComponent(url);
    });
    if (local) return;

    const confirmed = window.confirm(
        'Аудиодорожка этого видео-кружка будет отправлена на сервер ' +
            'для расшифровки (это не полностью локальная обработка). Продолжить?'
    );
    if (!confirmed) {
        console.debug('[transcribe][video-note] отменено пользователем (диалог подтверждения)');
        return;
    }

    const btn = document.getElementById(uid + '_t_btn');
    const box = document.getElementById(uid + '_transcript');
    if (!box) {
        console.error(
            '[transcribe][video-note] не найден элемент #' + uid + '_transcript — распознавание отменено'
        );
        return;
    }
    if (btn) {
        btn.disabled = true;
        btn.textContent = '…';
    }
    showTranscriptBox(box);
    box.style.color = '#888';
    box.textContent = 'Распознаю…';

    const MAX_NATIVE_ATTEMPTS = 5;
    const MAX_NATIVE_POLL_MS = 2000;
    for (let attempt = 0; attempt < MAX_NATIVE_ATTEMPTS; attempt++) {
        try {
            const text = await transcribeViaMaxNative(chatId, messageId, videoId);
            console.debug('[transcribe][video-note][max-native] успех:', text);
            box.style.color = text.trim() ? '' : '#888';
            box.textContent = text.trim() ? text : '(пусто — речь не распознана)';
            if (btn) {
                btn.disabled = false;
                btn.textContent = '📝';
            }
            return;
        } catch (e) {
            const stillProcessing = /status=0/.test(e.message || '');
            console.warn(
                `[transcribe][video-note][max-native] попытка ${attempt + 1}/${MAX_NATIVE_ATTEMPTS} не удалась:`,
                e.message
            );
            if (!stillProcessing) {
                box.style.color = '#c00';
                box.textContent = '⚠️ ' + (e.message || 'Ошибка распознавания');
                if (btn) {
                    btn.disabled = false;
                    btn.textContent = '📝';
                }
                return;
            }
            await new Promise((r) => setTimeout(r, MAX_NATIVE_POLL_MS));
        }
    }
    box.style.color = '#c00';
    box.textContent = '⚠️ Сервер MAX не ответил — попробуйте ещё раз позже';
    if (btn) {
        btn.disabled = false;
        btn.textContent = '📝';
    }
}

async function playVideoNoteInline(uid) {
    const container = document.getElementById(uid);
    if (!container) return;
    const overlay = container.querySelector('.video-note-play-overlay');
    const existingVideo = container.querySelector('video');
    if (existingVideo) {
        if (existingVideo.paused) {
            existingVideo.play().catch(() => {});
            if (overlay) overlay.style.display = 'none';
        } else {
            existingVideo.pause();
            if (overlay) overlay.style.display = 'flex';
        }
        return;
    }
    const messageId = container.dataset.msgId;
    const chatId = container.dataset.chatId;
    const token = container.dataset.token;
    const videoId = container.dataset.videoId;
    if (!token || !videoId) {
        log('❌ Нет данных для видео-кружка', 'error');
        return;
    }
    // Постер (если сервер его давал) грузим/кешируем только сейчас,
    // по клику — не блокируя запуск самого видео. Если из кеша
    // придёт раньше, чем видео начнёт играть, покажем его вместо
    // голой иконки 🎬.
    const posterUrl = container.dataset.poster;
    if (posterUrl && !container.querySelector('.msg-video-poster img')) {
        cachedObjectUrl(posterUrl)
            .then((objUrl) => {
                const posterBox = container.querySelector('.msg-video-poster');
                if (posterBox && !posterBox.querySelector('img') && !posterBox.querySelector('video')) {
                    const img = document.createElement('img');
                    img.src = objUrl;
                    img.alt = 'Превью видео';
                    img.draggable = false;
                    img.oncontextmenu = () => false;
                    posterBox.insertBefore(img, posterBox.firstChild);
                }
            })
            .catch((e) => console.warn('[video-poster] не удалось загрузить:', e));
    }
    container.classList.add('loading');
    try {
        const res = await fetch('/api/video-sources', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ messageId, chatId, token, videoId }),
        });
        const data = await res.json();
        const sources = data.sources || {};
        const best = sources['720p'] || sources['480p'] || Object.values(sources)[0];
        container.classList.remove('loading');
        if (!best) {
            log('❌ Не удалось получить видео-кружок' + (data.error ? ` (${data.error})` : ''), 'error');
            return;
        }
        const v = document.createElement('video');
        v.playsInline = true;
        v.muted = false;
        v.autoplay = true;
        v.style.cssText = 'width:100%;height:100%;object-fit:cover;display:block;';
        v.src = '/video?url=' + encodeURIComponent(best);
        v.onended = () => {
            if (overlay) overlay.style.display = 'flex';
        };
        const existingImg = container.querySelector('img, div[style*="background:#1a1a1a"]');
        if (existingImg) existingImg.remove();
        container.insertBefore(v, container.firstChild);
        if (overlay) overlay.style.display = 'none';
    } catch (err) {
        container.classList.remove('loading');
        log('❌ Ошибка загрузки видео-кружка: ' + err, 'error');
    }
}

function createVideoPreview(messageId, chatId, attach) {
    const poster = attach.thumbnail
        ? '/img?url=' + encodeURIComponent(attach.thumbnail)
        : attach.previewData
          ? hexPreviewToDataUrl(attach.previewData)
          : null;
    const duration = attach.duration ? formatTime(Math.round(attach.duration / 1000)) : '';
    const token = attach.token || attach.videoToken || '';
    const videoId = attach.videoId || 0;
    const uid = 'vid_' + Math.random().toString(36).slice(2, 9);
    let html = `
    <div class="msg-video-container" id="${uid}"
         data-msg-id="${messageId}" data-chat-id="${chatId}" data-token="${token}" data-video-id="${videoId}"
         ${attach.thumbnail ? `data-poster="${escapeHtml(poster)}"` : ''}
         onclick="inlineVideoTap('${uid}')">
        <div class="msg-video-poster">
`;
    if (attach.previewData) {
        // previewData — маленький локально декодируемый data:URL (без
        // сети), его можно показать сразу, это не автозагрузка.
        html += `<img src="${poster}" alt="Превью видео" onerror="this.style.display='none'">`;
    } else {
        // Настоящий thumbnail с сервера теперь не тянем автоматически —
        // качаем и кешируем (cachedObjectUrl) только по клику, см.
        // inlineVideoTap().
        html += `<div style="position:absolute;inset:0;display:flex;align-items:center;justify-content:center;background:#1a1a1a;color:#666;font-size:40px;">${icon('film', 40)}</div>`;
    }
    html += `
            <div class="play-icon">▶</div>
            ${duration ? `<div class="duration-badge">${duration}</div>` : ''}
        </div>
        <div class="inline-top-actions" onclick="event.stopPropagation();">
            <button class="inline-icon-btn" onclick="expandInlineVideo('${uid}')" aria-label="Развернуть на весь экран">⛶</button>
            <button class="inline-icon-btn inline-mute-btn" onclick="toggleInlineMute('${uid}')" aria-label="Звук">${icon('volumeOff', 18)}</button>
        </div>
    </div>
`;
    return html;
}

// GIF-вложения. У сервера тут может быть два разных формата:
//  1) "настоящий" анимированный файл (baseUrl/url/baseRawUrl,
//     оканчивающийся на .gif или отданный как image/gif) — тогда
//     достаточно обычного <img>, он анимируется сам.
//  2) GIF, перекодированный сервером в короткое немое зацикленное
//     видео (как делают многие мессенджеры ради размера трафика) —
//     тогда рендерим как <video autoplay loop muted>, без плашки
//     "▶" и без тапа для воспроизведения (в отличие от VIDEO), т.к.
//     GIF должен проигрываться сразу и сам по себе.
function createGifPreview(messageId, chatId, attach) {
    const rawUrl = attach.baseRawUrl || attach.baseUrl || attach.url;
    const looksLikeImage = rawUrl && (/\.gif(\?|$)/i.test(rawUrl) || attach.mimeType === 'image/gif');

    if (looksLikeImage) {
        const src = '/img?url=' + encodeURIComponent(rawUrl);
        return `<img class="msg-img" src="${src}" alt="GIF" loading="lazy" draggable="false" oncontextmenu="return false;" style="max-width:100%;border-radius:8px;display:block;" onerror="this.style.display='none'" onclick="openPhotoViewer('${src}', '')">`;
    }

    // Иначе считаем, что это видео-GIF — тот же протокол, что и у
    // VIDEO-вложений: token/videoId сами по себе не воспроизводимая
    // ссылка, их сперва нужно обменять на реальный источник через
    // /api/video-sources (см. inlineVideoTap), поэтому здесь рисуем
    // постер-заглушку, а сам src подставляется асинхронно в
    // initGifVideo() после вставки элемента в DOM.
    const uid = 'gif_' + Math.random().toString(36).slice(2, 9);
    const posterUrl = attach.thumbnail ? '/img?url=' + encodeURIComponent(attach.thumbnail) : '';
    const token = attach.token || attach.videoToken || '';
    const videoId = attach.videoId || 0;
    return `
    <div class="msg-gif-container" id="${uid}" data-msg-id="${messageId}" data-chat-id="${chatId}" data-token="${escapeHtml(token)}" data-video-id="${videoId}" style="position:relative;max-width:100%;border-radius:8px;overflow:hidden;">
        ${posterUrl ? `<img src="${posterUrl}" alt="GIF" style="width:100%;display:block;">` : `<div style="aspect-ratio:1;background:#1a1a1a;"></div>`}
    </div>`;
}

/** Догружает реальный видео-источник для GIF-плейсхолдера и
 * подставляет вместо постера автоплеящийся <video>. Вызывается для
 * всех новых GIF-контейнеров после вставки сообщений в DOM (см.
 * renderMessages), аналогично loadLottieSticker для стикеров. */
async function initGifVideo(container) {
    const token = container.dataset.token;
    const videoId = container.dataset.videoId;
    const messageId = container.dataset.msgId;
    const chatId = container.dataset.chatId;
    if (!token || !videoId || !chatId) return;
    try {
        const res = await fetch('/api/video-sources', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ messageId, chatId, token, videoId }),
        });
        const data = await res.json();
        const sources = data.sources || {};
        const best = sources['480p'] || sources['720p'] || Object.values(sources)[0];
        if (!best) return;
        const posterEl = container.querySelector('img');
        const v = document.createElement('video');
        v.src = '/video?url=' + encodeURIComponent(best);
        v.loop = true;
        v.muted = true;
        v.autoplay = true;
        v.playsInline = true;
        v.style.cssText = 'width:100%;display:block;';
        if (posterEl) posterEl.replaceWith(v);
        else container.appendChild(v);
        v.play().catch(() => {});
    } catch (e) {
        console.log('[maxclient] не удалось загрузить GIF-видео:', e);
    }
}
