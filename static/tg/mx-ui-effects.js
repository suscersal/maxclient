import { h } from './mx-ui-components.js';

// Координаты хранятся относительно кадра, независимо от размера предпросмотра.
export function blurAreas(ctx, regions) {
  const { width, height } = ctx.canvas;
  const small = document.createElement('canvas');
  for (const [left, top, w, h] of regions) {
    const x = Math.floor(left * width),
      y = Math.floor(top * height);
    const dx = Math.ceil(w * width),
      dy = Math.ceil(h * height);
    if (!dx || !dy) continue;
    small.width = Math.max(1, Math.round((6 * dx) / Math.max(dx, dy)));
    small.height = Math.max(1, Math.round((6 * dy) / Math.max(dx, dy)));
    const copy = small.getContext('2d');
    copy.imageSmoothingQuality = 'high';
    copy.drawImage(ctx.canvas, x, y, dx, dy, 0, 0, small.width, small.height);
    ctx.drawImage(small, x, y, dx, dy);
  }
}

export function blurButton(source, effects, onChange) {
  const button = h('button', { type: 'button', class: 'mx-effect' });
  function label() {
    button.textContent = effects.regions.length ? 'Размытие · ' + effects.regions.length : 'Размыть область';
  }
  label();
  button.onclick = () => {
    const isVideo = source instanceof HTMLVideoElement;
    if (isVideo) source.pause();
    const width = source.videoWidth || source.naturalWidth || source.width;
    const height = source.videoHeight || source.naturalHeight || source.height;
    const canvas = h('canvas', { width, height, 'aria-label': 'Выделите область для размытия' });
    const ctx = canvas.getContext('2d');
    const regions = effects.regions.slice();
    const undo = h(
      'button',
      {
        type: 'button',
        onclick: () => {
          regions.pop();
          paint();
        },
      },
      'Убрать область'
    );
    const dialog = h(
      'dialog',
      { class: 'mx-regions' },
      h('strong', null, 'Размытие'),
      h(
        'p',
        null,
        'Проведите по кадру, чтобы выделить прямоугольник.' +
          (isVideo ? ' Область останется на одном месте во всём видео.' : '')
      ),
      canvas,
      undo,
      h('button', { type: 'button', onclick: () => dialog.close() }, 'Отмена'),
      h('button', { type: 'button', onclick: () => dialog.close('apply') }, 'Применить')
    );
    function paint(extra) {
      ctx.drawImage(source, 0, 0, width, height);
      blurAreas(ctx, extra ? [...regions, extra] : regions);
      undo.disabled = !regions.length;
    }
    function position(event) {
      const box = canvas.getBoundingClientRect();
      const clamp = (n) => Math.min(1, Math.max(0, n));
      return [clamp((event.clientX - box.left) / box.width), clamp((event.clientY - box.top) / box.height)];
    }
    let anchor;
    canvas.onpointerdown = (event) => {
      if (!event.isPrimary) return;
      canvas.setPointerCapture(event.pointerId);
      anchor = position(event);
    };
    canvas.onpointermove = canvas.onpointerup = (event) => {
      if (!anchor || !event.isPrimary) return;
      const [x, y] = position(event),
        [a, b] = anchor;
      const rect = [Math.min(a, x), Math.min(b, y), Math.abs(x - a), Math.abs(y - b)];
      if (event.type === 'pointermove') return paint(rect);
      if (rect[2] * width >= 2 && rect[3] * height >= 2) regions.push(rect);
      anchor = null;
      paint();
    };
    canvas.onpointercancel = () => {
      anchor = null;
      paint();
    };
    paint();
    document.body.append(dialog);
    dialog.showModal();
    const release = window.__mxBackLayer?.(() => dialog.close());
    dialog.onclose = () => {
      release?.();
      dialog.remove();
      if (dialog.returnValue !== 'apply') return;
      effects.regions = regions;
      label();
      onChange?.();
    };
  };
  return button;
}

export function groupWords(words) {
  const cues = [];
  for (const { text, start, end } of words) {
    if (!text || !Number.isFinite(start) || !(end > start)) continue;
    const prev = cues.at(-1);
    if (
      !prev ||
      start - prev.end > 0.6 ||
      end - prev.start > 3.5 ||
      prev.text.length + text.length > 35 ||
      /[.!?]$/.test(prev.text)
    ) {
      cues.push({ start, end, text });
    } else {
      prev.text += ' ' + text;
      prev.end = end;
    }
  }
  cues.forEach((cue, i) => {
    cue.end = Math.min(cues[i + 1]?.start ?? Infinity, Math.max(cue.start + 1, cue.end + 0.25));
  });
  return cues;
}

export function subtitleButton(file, effects) {
  const button = h('button', { type: 'button', class: 'mx-subtitles' });
  function label() {
    button.textContent = effects.cues?.length ? 'Субтитры · ' + effects.cues.length : 'Автосубтитры';
  }
  label();
  button.onclick = async () => {
    const content = h('div', { role: 'status' }, 'Распознаём русскую речь на устройстве…');
    const apply = h('button', { type: 'button', disabled: true }, 'Применить');
    const dialog = h(
      'dialog',
      { class: 'mx-regions' },
      h('strong', null, 'Субтитры'),
      h('p', null, 'Текст станет частью видео. Исправьте фразы перед отправкой.'),
      content,
      h('button', { type: 'button', onclick: () => dialog.close() }, 'Отмена'),
      apply
    );
    document.body.append(dialog);
    dialog.showModal();
    const release = window.__mxBackLayer?.(() => dialog.close());
    dialog.onclose = () => {
      release?.();
      dialog.remove();
    };
    try {
      const cues = effects.cues?.length ? effects.cues : groupWords(await window.mxAsr.words(file));
      if (!dialog.open) return;
      if (!cues.length) {
        content.textContent = 'Не удалось распознать речь.';
        return;
      }
      const fields = cues.map((cue) => h('input', { value: cue.text, maxlength: 70 }));
      content.replaceChildren(
        ...fields.map((field, i) =>
          h('label', null, cues[i].start.toFixed(1).replace('.', ',') + ' с', field)
        )
      );
      apply.disabled = false;
      apply.onclick = () => {
        effects.cues = cues
          .map((cue, i) => ({ ...cue, text: fields[i].value.trim() }))
          .filter((cue) => cue.text);
        label();
        dialog.close();
      };
    } catch (error) {
      content.textContent =
        'Не удалось получить субтитры. Проверьте звуковую дорожку и доступность модели распознавания.';
    }
  };
  return button;
}

function caption(ctx, text) {
  const { width, height } = ctx.canvas;
  const size = Math.max(12, Math.round(Math.min(width, height) / 14));
  ctx.font = '600 ' + size + 'px sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const lines = [''];
  for (const word of text.split(/\s+/)) {
    const row = lines.at(-1);
    if (row && ctx.measureText(row + ' ' + word).width > width * 0.85) lines.push(word);
    else lines[lines.length - 1] = (row + ' ' + word).trim();
  }
  lines.reverse().forEach((line, i) => {
    const y = height - (1.3 + i * 1.25) * size;
    const w = Math.min(ctx.measureText(line).width, width * 0.85);
    ctx.fillStyle = '#000b';
    ctx.fillRect((width - w - size) / 2, y - size * 0.625, w + size, size * 1.25);
    ctx.fillStyle = 'white';
    ctx.fillText(line, width / 2, y, width * 0.85);
  });
}

export function frameProcessor(effects, start) {
  let index = 0;
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  return (frame) => {
    if (canvas.width !== frame.displayWidth) canvas.width = frame.displayWidth;
    if (canvas.height !== frame.displayHeight) canvas.height = frame.displayHeight;
    frame.draw(ctx, 0, 0);
    if (effects.regions.length) blurAreas(ctx, effects.regions);
    const time = frame.timestamp + start;
    const cues = effects.cues || [];
    while (index < cues.length && cues[index].end <= time) index++;
    if (index < cues.length && time >= cues[index].start) caption(ctx, cues[index].text);
    return canvas;
  };
}
