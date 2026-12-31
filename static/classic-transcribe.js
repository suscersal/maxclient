async function transcribeViaMaxNative(chatId, messageId, mediaId) {
    // MAX использует идентификаторы сообщений длиннее Number.MAX_SAFE_INTEGER.
    const resp = await fetch('/api/transcribe/max-native', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chatId: Number(chatId), messageId: String(messageId), mediaId }),
    });
    const data = await resp.json();
    if (!resp.ok || data.error) throw new Error(data.error || 'HTTP ' + resp.status);
    return data.text;
}

async function transcribeMessage(uid, messageId, chatId, mediaId, getUrl, description) {
    const box = document.getElementById(uid + '_transcript');
    const btn = document.getElementById(uid + '_t_btn');
    if (!box || btn?.disabled) return;
    if (btn) {
        btn.disabled = true;
        btn.textContent = '…';
    }
    function display(text) {
        box.style.color = text.trim() ? '' : '#888';
        box.textContent = text.trim() ? text : '(пусто — речь не распознана)';
    }
    try {
        if (window.mxAsr && getUrl) {
            showTranscriptBox(box);
            box.style.color = '#888';
            box.textContent = 'Распознаю на устройстве… (в первый раз скачивается модель, ~33 МБ)';
            try {
                display(await window.mxAsr.transcribe(await getUrl()));
                return;
            } catch (error) {
                box.textContent = '⚠️ Локально распознать не удалось: ' + error.message;
            }
        }
        if (mediaId == null) throw new Error('Для этого сообщения расшифровка недоступна');
        if (!window.confirm(description + ' будет отправлено на сервер MAX для расшифровки. Продолжить?'))
            return;
        showTranscriptBox(box);
        box.style.color = '#888';
        box.textContent = 'Распознаю…';
        // status=0 означает, что MAX ещё обрабатывает запрос.
        for (let attempt = 1; attempt <= 5; attempt++) {
            try {
                display(await transcribeViaMaxNative(chatId, messageId, mediaId));
                return;
            } catch (error) {
                if (!/status=0/.test(error.message)) throw error;
                if (attempt === 5) throw new Error('Сервер MAX не ответил — попробуйте ещё раз позже');
                await new Promise((resolve) => setTimeout(resolve, 2000));
            }
        }
    } catch (error) {
        showTranscriptBox(box);
        box.style.color = '#c00';
        box.textContent = '⚠️ ' + (error.message || 'Ошибка распознавания');
    } finally {
        if (btn) {
            btn.disabled = false;
            btn.textContent = '📝';
        }
    }
}

function transcribeVoiceMessage(uid, messageId, chatId, audioId, rawUrl) {
    return transcribeMessage(
        uid,
        messageId,
        chatId,
        audioId,
        rawUrl && (() => '/video?url=' + encodeURIComponent(rawUrl)),
        'Аудио этого голосового сообщения'
    );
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
    const audioId = attach.audioId ?? attach.mediaId ?? null;
    const transcribeBtn =
        audioId != null
            ? `
    <button type="button" id="${uid}_t_btn" title="Расшифровать"
            onclick="transcribeVoiceMessage('${uid}', '${messageId}', '${chatId}', ${audioId}, '${rawUrl.replace(/'/g, "\\'")}')"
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

function transcribeVideoNote(uid, messageId, chatId, videoId) {
    return transcribeMessage(
        uid,
        messageId,
        chatId,
        videoId,
        () => resolveVideoUrl(document.getElementById(uid).dataset, ['480p', '720p']),
        'Аудио этого видео-кружка'
    );
}

async function playVideoNoteInline(uid) {
    const container = document.getElementById(uid);
    if (!container || container.classList.contains('loading')) return;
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
    container.classList.add('loading');
    try {
        const videoUrl = await resolveVideoUrl(container.dataset);
        container.classList.remove('loading');
        const v = document.createElement('video');
        v.playsInline = true;
        v.muted = false;
        v.autoplay = true;
        v.style.cssText = 'width:100%;height:100%;object-fit:cover;display:block;';
        v.src = videoUrl;
        v.onended = () => {
            if (overlay) overlay.style.display = 'flex';
        };
        container.querySelector('.video-note-placeholder').replaceWith(v);
        if (overlay) overlay.style.display = 'none';
    } catch (err) {
        container.classList.remove('loading');
        log('❌ Ошибка загрузки видео-кружка: ' + err, 'error');
    }
}

function createVideoPreview(messageId, chatId, attach) {
    const poster = attach.previewData ? hexPreviewToDataUrl(attach.previewData) : null;
    const duration = attach.duration ? formatTime(Math.round(attach.duration / 1000)) : '';
    const token = attach.token || attach.videoToken || '';
    const videoId = attach.videoId || 0;
    const uid = 'vid_' + Math.random().toString(36).slice(2, 9);
    let html = `
    <div class="msg-video-container" id="${uid}"
         data-msg-id="${messageId}" data-chat-id="${chatId}" data-token="${token}" data-video-id="${videoId}"
         onclick="inlineVideoTap('${uid}')">
        <div class="msg-video-poster">
`;
    if (poster) {
        html += `<img src="${poster}" alt="Превью видео" onerror="this.style.display='none'">`;
    } else {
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
    const { token, videoId, chatId } = container.dataset;
    if (!token || !videoId || !chatId) return;
    try {
        const videoUrl = await resolveVideoUrl(container.dataset, ['480p', '720p']);
        const posterEl = container.querySelector('img');
        const v = document.createElement('video');
        v.src = videoUrl;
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
