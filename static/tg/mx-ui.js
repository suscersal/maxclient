import { S, closeAll, open } from './mx-ui-navigation.js';
import { legacyOpen } from './mx-ui-legacy.js';
import { uploadPanel } from './mx-ui-transfer-panel.js';
import { bc, rpc } from './mx-ui-rpc.js';
import './mx-ui-badges.js';
import './mx-ui-files.js';
import './mx-ui-profile.js';
import './mx-ui-settings.js';
import './mx-ui-themes.js';

const ALIAS = { inviteFriends: 'invite', scamCheck: 'scam', gifPreview: 'gif', debugDump: 'debug' };
window.__mxOpen = function (id, title) {
  var k = ALIAS[id] || id;
  if (S[k]) {
    open(k);
    return;
  }
  legacyOpen(id, title);
};

window.__mxUi = { open, closeAll, rpc, screens: S };

if (bc) {
  const account = Number(new URLSearchParams(location.search).get('account')) || 1;
  const showUpload = uploadPanel((id, command) =>
    bc.postMessage({ t: 'uploadAction', account, id, command })
  );
  bc.addEventListener('message', ({ data }) => {
    if (data?.t === 'upload' && data.account === account) showUpload(data.job);
  });
}
