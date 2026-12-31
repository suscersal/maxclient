import { THEMES } from './mx-ui-chat-theme.js';
import { card, h, hint, icon, lsGet, lsSet } from './mx-ui-components.js';
import { S, page } from './mx-ui-navigation.js';

/* темы MAX (те же, что в классическом интерфейсе) */
const TH_KEY = 'maxclient_tg_theme';
function rgbOf(hex) {
  var n = parseInt(hex.slice(1), 16);
  return ((n >> 16) & 255) + ',' + ((n >> 8) & 255) + ',' + (n & 255);
}
function selectedTheme() {
  const id = lsGet(TH_KEY, 'default');
  return THEMES.find((theme) => theme.id === id) || THEMES[0];
}

function applyTheme(theme) {
  document.getElementById('mxu-theme')?.remove();
  if (!theme.c) return;
  const [primary, background, surface, text, secondary, border, incoming, outgoing] = theme.c;
  const colors = {
    'primary-color': primary,
    'background-color': background,
    'surface-color': surface,
    'primary-text-color': text,
    'secondary-text-color': secondary,
    'border-color': border,
    'message-background-color': incoming,
    'message-out-background-color': outgoing,
    'chat-input-background': surface,
  };
  const scheme = ['dark', 'neon', 'space'].includes(theme.id) ? 'dark' : 'light';
  const rules = Object.entries(colors).map(
    ([name, value]) =>
      '--' + name + ':' + value + '!important;--' + name + '-rgb:' + rgbOf(value) + '!important;'
  );
  document.head.append(
    h(
      'style',
      { id: 'mxu-theme' },
      ':root,:root.night,:root:not(.night){' + 'color-scheme:' + scheme + ';' + rules.join('') + '}'
    )
  );
}
applyTheme(selectedTheme());

S.themes = function () {
  const pg = page({ title: 'Тема оформления' });
  const selected = selectedTheme();
  const options = THEMES.map((theme) => {
    const swatch = theme.c ? '--sample:' + theme.c[2] + ';--ink:' + theme.c[0] : '';
    return h(
      'label',
      { class: 'mxu-row click' },
      h('span', { class: 'mxu-swatch', style: swatch }, icon('chat', 20)),
      h(
        'span',
        { class: 'mxu-grow' },
        h('span', { class: 'mxu-t' }, theme.name),
        h('span', { class: 'mxu-s' }, theme.sub)
      ),
      h('input', {
        type: 'radio',
        name: 'theme',
        checked: theme === selected,
        onchange() {
          lsSet(TH_KEY, theme.id);
          applyTheme(theme);
        },
      })
    );
  });
  pg.body.append(card(options), hint('Тема сохраняется на этом устройстве.'));
};
