'use strict';
/*
 * fs-ipc.cjs — main-process IPC surface for the Minion local file
 * system connector (fs-connector.cjs).
 *
 * Channels (all ipcMain.handle, all replies {ok:true,value} or
 * {ok:false,error:{code,message}}):
 *   academy:fs:grant    ()                 -> root record (dialog)
 *   academy:fs:revoke   (rootId)           -> {revoked:boolean}
 *   academy:fs:roots    ()                 -> [root record]
 *   academy:fs:list     (rootId, relPath)  -> [entry]
 *   academy:fs:stat     (rootId, relPath)  -> entry
 *   academy:fs:read     (rootId, relPath)  -> {base64, size}
 *   academy:fs:write    (rootId, relPath, base64) -> entry
 *   academy:fs:append   (rootId, relPath, base64) -> entry
 *   academy:fs:mkdir    (rootId, relPath)  -> entry
 *   academy:fs:move     (fromRootId, fromRel, toRootId, toRel) -> entry
 *   academy:fs:delete   (rootId, relPath, recursive) -> {deleted}
 *   academy:fs:search   (rootId, query)    -> {results, truncated}
 *
 * Sender gate: Minion's hosted window loads remote content
 * (https://muse.ai/) with the Academy preload attached. The file
 * system surface must never be reachable from remote content, so
 * every handler requires the sender frame URL to be a local file://
 * page (the shell's own windows: terminal, welcome). Remote senders
 * get ERR_FS_FORBIDDEN_SENDER and nothing else.
 *
 * Grants: chosen only through the native open-directory dialog in
 * the main process; the renderer can request a grant but can never
 * name the path. Write access is a separate explicit confirmation
 * dialog; declining it grants read-only. Grants persist in
 * <userData>/fs-grants.json (atomic write), re-validated on load.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createConnector, FsConnectorError } = require('./fs-connector.cjs');

const GRANTS_FILE = 'fs-grants.json';

function senderIsLocal(event) {
  try {
    const url = (event.senderFrame && event.senderFrame.url) ||
      (event.sender && event.sender.getURL && event.sender.getURL()) || '';
    return typeof url === 'string' && url.startsWith('file://');
  } catch (e) {
    return false;
  }
}

function ok(value) { return { ok: true, value: value }; }
function errReply(code, message) { return { ok: false, error: { code: code, message: message } }; }

function install(ctx) {
  const app = ctx.app;
  const dialog = ctx.dialog;
  const ipcMain = ctx.ipcMain;
  const grantsPath = path.join(app.getPath('userData'), GRANTS_FILE);
  const connector = createConnector(ctx.connectorOptions || {});

  function persistGrants() {
    const tmp = grantsPath + '.' + crypto.randomBytes(6).toString('hex') + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, roots: connector.listRoots() }, null, 2));
    fs.renameSync(tmp, grantsPath);
  }

  function loadGrants() {
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(grantsPath, 'utf8'));
    } catch (e) {
      return; // no grants file yet: no roots, no ambient access
    }
    const roots = parsed && Array.isArray(parsed.roots) ? parsed.roots : [];
    roots.forEach(function (grant) {
      try {
        connector.grantRoot(grant);
      } catch (e) {
        // A root that no longer exists or is no longer a directory
        // is dropped, never widened.
        console.warn('Dropping stale file-system grant:', grant && grant.id);
      }
    });
  }
  loadGrants();

  function guard(event, fn) {
    if (!senderIsLocal(event)) {
      return errReply('ERR_FS_FORBIDDEN_SENDER',
        'File system access is available only to Minion local windows, not remote content.');
    }
    try {
      return ok(fn());
    } catch (e) {
      if (e instanceof FsConnectorError) return errReply(e.code, e.message);
      return errReply('ERR_FS_INTERNAL', String((e && e.message) || e));
    }
  }

  function decode(base64) {
    if (typeof base64 !== 'string') {
      throw new FsConnectorError('ERR_FS_INVALID', 'Data must be a base64 string.');
    }
    return Buffer.from(base64, 'base64');
  }

  ipcMain.handle('academy:fs:grant', async function (event) {
    if (!senderIsLocal(event)) {
      return errReply('ERR_FS_FORBIDDEN_SENDER',
        'File system access is available only to Minion local windows, not remote content.');
    }
    try {
      const picked = await dialog.showOpenDialog({
        title: 'Grant Minion access to a folder',
        properties: ['openDirectory', 'createDirectory'],
      });
      if (picked.canceled || !picked.filePaths || picked.filePaths.length !== 1) {
        return errReply('ERR_FS_CANCELLED', 'No folder was chosen; nothing was granted.');
      }
      const chosen = picked.filePaths[0];
      const confirm = await dialog.showMessageBox({
        type: 'question',
        title: 'Folder access',
        message: 'Allow Minion to write inside this folder?',
        detail: chosen + '\n\nChoose Read Only to grant viewing without changes. ' +
          'Access is confined to this folder and can be revoked at any time.',
        buttons: ['Read Only', 'Allow Writing', 'Cancel'],
        defaultId: 0,
        cancelId: 2,
      });
      if (confirm.response === 2) {
        return errReply('ERR_FS_CANCELLED', 'Grant cancelled; nothing was granted.');
      }
      const record = connector.grantRoot({
        id: 'root-' + crypto.randomBytes(6).toString('hex'),
        path: chosen,
        writable: confirm.response === 1,
      });
      persistGrants();
      return ok(record);
    } catch (e) {
      if (e instanceof FsConnectorError) return errReply(e.code, e.message);
      return errReply('ERR_FS_INTERNAL', String((e && e.message) || e));
    }
  });

  ipcMain.handle('academy:fs:revoke', function (event, rootId) {
    return guard(event, function () {
      const revoked = connector.revokeRoot(rootId);
      if (revoked) persistGrants();
      return { revoked: revoked };
    });
  });
  ipcMain.handle('academy:fs:roots', function (event) {
    return guard(event, function () { return connector.listRoots(); });
  });
  ipcMain.handle('academy:fs:list', function (event, rootId, relPath) {
    return guard(event, function () { return connector.list(rootId, relPath); });
  });
  ipcMain.handle('academy:fs:stat', function (event, rootId, relPath) {
    return guard(event, function () { return connector.stat(rootId, relPath); });
  });
  ipcMain.handle('academy:fs:read', function (event, rootId, relPath) {
    return guard(event, function () {
      const data = connector.read(rootId, relPath);
      return { base64: data.toString('base64'), size: data.length };
    });
  });
  ipcMain.handle('academy:fs:write', function (event, rootId, relPath, base64) {
    return guard(event, function () { return connector.write(rootId, relPath, decode(base64)); });
  });
  ipcMain.handle('academy:fs:append', function (event, rootId, relPath, base64) {
    return guard(event, function () { return connector.append(rootId, relPath, decode(base64)); });
  });
  ipcMain.handle('academy:fs:mkdir', function (event, rootId, relPath) {
    return guard(event, function () { return connector.mkdir(rootId, relPath); });
  });
  ipcMain.handle('academy:fs:move', function (event, fromRootId, fromRel, toRootId, toRel) {
    return guard(event, function () { return connector.move(fromRootId, fromRel, toRootId, toRel); });
  });
  ipcMain.handle('academy:fs:delete', function (event, rootId, relPath, recursive) {
    return guard(event, function () {
      return connector.delete(rootId, relPath, { recursive: recursive === true });
    });
  });
  ipcMain.handle('academy:fs:search', function (event, rootId, query) {
    return guard(event, function () { return connector.search(rootId, query); });
  });

  return { connector: connector };
}

module.exports = { install: install, senderIsLocal: senderIsLocal };
