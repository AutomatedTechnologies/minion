'use strict';
/*
 * terminal-preload.cjs — Minion 0.4.1.
 * The whole bridge for the shell's Terminal window (terminal.html):
 * send a message to the hosted session, read back the shared
 * history, ask for the build identity, jump back to the hosted
 * view, and receive stream events (state / delta / done) from the
 * main process. Nothing else is exposed to the terminal page.
 */
try {
  const { contextBridge, ipcRenderer } = require('electron');
  contextBridge.exposeInMainWorld('academyTerminal', {
    send: function (text) {
      return ipcRenderer.invoke('academy:terminal:send', text);
    },
    history: function () {
      return ipcRenderer.invoke('academy:terminal:history');
    },
    info: function () {
      return ipcRenderer.invoke('academy:terminal:info');
    },
    showHosted: function () {
      ipcRenderer.send('academy:terminal:show-hosted');
    },
    onEvent: function (callback) {
      ipcRenderer.on('academy:terminal:event', function (_event, payload) {
        try {
          callback(payload);
        } catch (error) { /* the page guards itself too */ }
      });
    },
  });
} catch (error) {
  // terminal.html prints a bridge-missing line when the API is
  // absent; the window itself still opens and /view still works
  // from the View menu's side (the hosted window is separate).
}

// ---- Local file system connector bridge (fs-preload.cjs, inlined:
// sandboxed preloads cannot require relative files) ----
try {
'use strict';
/*
 * fs-preload.cjs — renderer bridge for the Minion local file system
 * connector. Exposes exactly one narrow surface, window.minionFs,
 * under contextIsolation. The renderer can never name a grant path
 * (the main-process dialog does that) and never receives raw Node
 * or Electron objects. Binary data crosses as base64.
 *
 * Placement: inline this block in terminal-preload.cjs (the shell's
 * own local window). It must NOT go in preload.cjs, which runs on
 * Minion's hosted remote page; and a sandboxed preload cannot
 * require() relative files, so the block is inlined, not required.
 * Defense in depth: every main-process handler also rejects
 * non-file:// senders with ERR_FS_FORBIDDEN_SENDER (fs-ipc.cjs).
 */
const { contextBridge, ipcRenderer } = require('electron');

function invoke(channel) {
  const args = Array.prototype.slice.call(arguments, 1);
  return ipcRenderer.invoke.apply(ipcRenderer, [channel].concat(args)).then(function (reply) {
    if (reply && reply.ok) return reply.value;
    const error = new Error((reply && reply.error && reply.error.message) || 'File system error');
    error.code = (reply && reply.error && reply.error.code) || 'ERR_FS_INTERNAL';
    throw error;
  });
}

// No Buffer in a sandboxed preload: base64 via btoa/atob on binary
// strings, UTF-8 via TextEncoder/TextDecoder (Chromium 108 floor).
function encode(data) {
  var bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  if (!(bytes instanceof Uint8Array)) throw new Error('Data must be a string or Uint8Array.');
  var binary = '';
  for (var i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}
function decode(base64) {
  var binary = atob(base64);
  var bytes = new Uint8Array(binary.length);
  for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

contextBridge.exposeInMainWorld('minionFs', {
  grant: function () { return invoke('academy:fs:grant'); },
  revoke: function (rootId) { return invoke('academy:fs:revoke', rootId); },
  roots: function () { return invoke('academy:fs:roots'); },
  list: function (rootId, relPath) { return invoke('academy:fs:list', rootId, relPath); },
  stat: function (rootId, relPath) { return invoke('academy:fs:stat', rootId, relPath); },
  read: function (rootId, relPath) {
    return invoke('academy:fs:read', rootId, relPath).then(function (value) {
      return decode(value.base64);
    });
  },
  write: function (rootId, relPath, data) {
    return invoke('academy:fs:write', rootId, relPath, encode(data));
  },
  append: function (rootId, relPath, data) {
    return invoke('academy:fs:append', rootId, relPath, encode(data));
  },
  mkdir: function (rootId, relPath) { return invoke('academy:fs:mkdir', rootId, relPath); },
  move: function (fromRootId, fromRel, toRootId, toRel) {
    return invoke('academy:fs:move', fromRootId, fromRel, toRootId, toRel);
  },
  delete: function (rootId, relPath, recursive) {
    return invoke('academy:fs:delete', rootId, relPath, recursive === true);
  },
  search: function (rootId, query) { return invoke('academy:fs:search', rootId, query); },
});
} catch (e) { /* bridge absent; window still opens */ }
