import { blurButton, frameProcessor, subtitleButton } from './mx-ui-effects.js';
import { fmtSize, h } from './mx-ui-components.js';

const presets = {
  high: { label: 'Высокое · 1080p', edge: 1080, bitrate: 4500000, fraction: 0.85 },
  medium: { label: 'Среднее · 720p', edge: 720, bitrate: 2000000, fraction: 0.62 },
  low: { label: 'Эконом · 480p', edge: 480, bitrate: 800000, fraction: 0.38 },
};

function bitrate(media, preset) {
  // Низкобитрейтный оригинал не стоит кодировать с битрейтом для Full HD.
  const source = (media.file.size * 8) / media.duration;
  return Math.min(preset.bitrate, Math.max(100000, Math.round(source * preset.fraction)));
}

export function qualitySelector() {
  const select = h(
    'select',
    null,
    h('option', { value: '' }, 'Без сжатия'),
    Object.entries(presets).map(([id, preset]) => h('option', { value: id }, preset.label))
  );
  const label = h('label', null, 'Качество', select);
  function estimate(videos, trimDuration, muted) {
    const preset = presets[select.value];
    let size = 0,
      predicted = 0;
    for (const media of videos) {
      size += media.file.size;
      const duration = trimDuration ?? media.duration;
      const rate = preset
        ? bitrate(media, preset) + (muted ? 0 : 96000)
        : (media.file.size * 8) / media.duration;
      predicted += (rate * duration) / 8;
    }
    if (!preset && Math.abs(size - predicted) < 1) return fmtSize(size);
    return fmtSize(size) + ' → ≈ ' + fmtSize(Math.min(size, predicted));
  }
  return { label, select, estimate };
}

export async function exportVideo(media, level, trim, angle, muted, signal, onProgress) {
  const { file, width, height } = media;
  const preset = presets[level];
  const video = { rotate: angle, codec: 'avc' };
  const effects = media.effects;
  if (effects?.regions.length || effects?.cues?.length) {
    const regions = effects.regions.map((area) => {
      let [x, y, w, h] = area;
      for (let turn = 0; turn < angle; turn += 90) [x, y, w, h] = [1 - y - h, x, h, w];
      return [x, y, w, h];
    });
    video.process = frameProcessor({ ...effects, regions }, trim?.start ?? 0);
    video.allowRotationMetadata = false;
  }
  const audio = muted ? { discard: true } : {};
  const portrait = width < height !== (angle % 180 !== 0);
  const scale = preset ? Math.min(1, preset.edge / Math.min(width, height)) : 1;
  if (preset) {
    video.bitrate = bitrate(media, preset);
    if (scale < 1) video[portrait ? 'width' : 'height'] = preset.edge;
    if (!muted) audio.bitrate = 96000;
  }
  const { Input, Output, BlobSource, BufferTarget, Conversion, Mp4OutputFormat, MP4, QTFF } = await import(
    './src-_RregMOO.js'
  );
  signal.throwIfAborted();
  const input = new Input({ source: new BlobSource(file), formats: [MP4, QTFF] });
  let conversion;
  const cancel = () => conversion.cancel().catch((error) => console.warn('Отмена обработки видео', error));
  try {
    const output = new Output({ format: new Mp4OutputFormat(), target: new BufferTarget() });
    conversion = await Conversion.init({
      input,
      output,
      trim,
      tracks: 'primary',
      video,
      audio,
    });
    signal.throwIfAborted();
    // Не отправляем немой ролик, если пользователь не отключал звук.
    if (
      !conversion.isValid ||
      !conversion.utilizedTracks.some((track) => track.type === 'video') ||
      conversion.discardedTracks.some(({ track }) => track.type === 'audio' && !muted)
    ) {
      await cancel();
      throw new Error('Неподдерживаемый формат видео или звука');
    }
    signal.addEventListener('abort', cancel, { once: true });
    conversion.onProgress = onProgress;
    await conversion.execute();
    const name = file.name.replace(/\.[^.]*$/, '') + '.mp4';
    const compressed = new File([output.target.buffer], name, { type: 'video/mp4' });
    if (compressed.size >= file.size && !trim && !muted && !angle && !video.process) return media;
    return { file: compressed, width: Math.round(width * scale), height: Math.round(height * scale) };
  } finally {
    signal.removeEventListener('abort', cancel);
    input.dispose();
  }
}

// Web K пересобирает превью при правках, смене группировки и удалении вложений.
export function videoOptions(container, items, getFile) {
  const videos = [];
  for (const item of items) {
    const player = item.itemDiv.querySelector('video');
    if (!player || !Number.isFinite(player.duration) || !player.videoWidth) continue;
    const file = getFile(item);
    if (!/^video\/(mp4|quicktime)$/.test(file.type) || file.size > 100 * 1024 * 1024) continue;
    const saved = (container.mxEffects ??= new WeakMap());
    if (!saved.has(item.file)) saved.set(item.file, { regions: [] });
    videos.push({
      player,
      effects: saved.get(item.file),
      item,
      file,
      duration: player.duration,
      width: player.videoWidth,
      height: player.videoHeight,
    });
  }
  if (!videos.length || !window.VideoEncoder) return;
  const { label, select, estimate } = qualitySelector();
  const status = h('output');
  const stop = h('button', { type: 'button', hidden: true }, 'Отмена');
  const controls = h('div', { class: 'mx-quality' }, label, status, stop);
  for (const media of videos) {
    const mask = blurButton(media.player, media.effects);
    const captions = subtitleButton(media.file, media.effects);
    const tools = h('div', { class: 'mx-video-actions' }, mask, captions);
    if (videos.length > 1) tools.prepend(h('span', null, 'Видео ' + (videos.indexOf(media) + 1)));
    controls.append(tools);
  }
  container.append(controls);
  select.value = container.dataset.quality || '';
  select.onchange = () => {
    container.dataset.quality = select.value;
    status.textContent = estimate(videos);
  };
  select.onchange();

  return async (signal) => {
    if (!select.value && videos.every((v) => !v.effects.regions.length && !v.effects.cues?.length)) return;
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal.addEventListener('abort', abort, { once: true });
    const results = new Map();
    select.disabled = true;
    stop.hidden = false;
    stop.onclick = abort;
    try {
      for (const media of videos) {
        if (!select.value && !media.effects.regions.length && !media.effects.cues?.length) continue;
        status.textContent = 'Подготовка видео…';
        const result = await exportVideo(
          media,
          select.value,
          undefined,
          0,
          false,
          controller.signal,
          (fraction) => {
            const progress = (results.size + fraction) / videos.length;
            status.textContent = 'Обработка · ' + Math.round(100 * progress) + '%';
          }
        );
        controller.signal.throwIfAborted();
        results.set(media.item, result);
      }
      return results;
    } catch (error) {
      status.textContent = controller.signal.aborted
        ? 'Сжатие отменено'
        : 'Не удалось обработать видео. Измените настройки и повторите.';
      return null;
    } finally {
      signal.removeEventListener('abort', abort);
      select.disabled = false;
      stop.hidden = true;
      stop.onclick = null;
    }
  };
}
