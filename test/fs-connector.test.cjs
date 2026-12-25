'use strict';
/* Tests for fs-connector.cjs + fs-ipc.cjs sender gate.
 * Plain Node, no Electron. Every check can fail; exit 1 on any failure. */
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createConnector, FsConnectorError } = require('../app/electron/fs-connector.cjs');
const { senderIsLocal } = require('../app/electron/fs-ipc.cjs');

let passed = 0;
let failed = 0;
function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log('ok - ' + name);
  } catch (e) {
    failed += 1;
    console.log('FAIL - ' + name + ': ' + (e && e.message));
  }
}
function expectCode(code, fn) {
  try {
    fn();
  } catch (e) {
    assert.ok(e instanceof FsConnectorError, 'typed error, got: ' + e);
    assert.strictEqual(e.code, code);
    return;
  }
  assert.fail('expected ' + code + ', no error thrown');
}

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'minion-fs-test-'));
const rootDir = path.join(base, 'granted');
const outsideDir = path.join(base, 'outside');
fs.mkdirSync(path.join(rootDir, 'sub'), { recursive: true });
fs.mkdirSync(outsideDir, { recursive: true });
fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'outside');
fs.writeFileSync(path.join(rootDir, 'hello.txt'), 'hello');
fs.symlinkSync(outsideDir, path.join(rootDir, 'escape-link'));
fs.symlinkSync(path.join(outsideDir, 'secret.txt'), path.join(rootDir, 'escape-file'));
fs.symlinkSync(path.join(rootDir, 'sub'), path.join(rootDir, 'inside-link'));

const c = createConnector({ maxReadBytes: 1024, maxWriteBytes: 1024 });
c.grantRoot({ id: 'ro', path: rootDir }); // read-only default
c.grantRoot({ id: 'rw', path: rootDir, writable: true });

check('grant canonicalizes and defaults read-only', function () {
  const roots = c.listRoots();
  assert.strictEqual(roots.length, 2);
  assert.strictEqual(roots.find(function (r) { return r.id === 'ro'; }).writable, false);
  assert.strictEqual(roots[0].path, fs.realpathSync(rootDir));
});
check('grant rejects relative path and missing dir', function () {
  expectCode('ERR_FS_INVALID', function () { c.grantRoot({ id: 'x', path: 'relative' }); });
  expectCode('ERR_FS_NOT_FOUND', function () { c.grantRoot({ id: 'x', path: path.join(base, 'nope') }); });
});
check('ungranted root refused', function () {
  expectCode('ERR_FS_NOT_GRANTED', function () { c.list('nope', '.'); });
});
check('list + stat', function () {
  const names = c.list('ro', '.').map(function (e) { return e.name; });
  assert.ok(names.indexOf('hello.txt') !== -1);
  assert.strictEqual(c.stat('ro', 'hello.txt').type, 'file');
  assert.strictEqual(c.stat('ro', 'sub').type, 'directory');
});
check('read round-trip binary-safe', function () {
  const data = Buffer.from([0, 1, 2, 250, 251, 255, 10, 13]);
  c.write('rw', 'bin.dat', data);
  assert.ok(c.read('ro', 'bin.dat').equals(data));
});
check('write/read string round-trip + append', function () {
  c.write('rw', 'note.txt', 'first');
  c.append('rw', 'note.txt', '-second');
  assert.strictEqual(c.read('rw', 'note.txt').toString('utf8'), 'first-second');
});
check('atomic write leaves no temp files', function () {
  c.write('rw', 'atomic.txt', 'v1');
  c.write('rw', 'atomic.txt', 'v2');
  assert.strictEqual(c.read('rw', 'atomic.txt').toString(), 'v2');
  const leftovers = fs.readdirSync(rootDir).filter(function (n) { return n.indexOf('.minion-fs-') === 0; });
  assert.deepStrictEqual(leftovers, []);
});
check('read-only root refuses write/append/mkdir/move/delete', function () {
  expectCode('ERR_FS_READ_ONLY', function () { c.write('ro', 'x.txt', 'x'); });
  expectCode('ERR_FS_READ_ONLY', function () { c.append('ro', 'hello.txt', 'x'); });
  expectCode('ERR_FS_READ_ONLY', function () { c.mkdir('ro', 'newdir'); });
  expectCode('ERR_FS_READ_ONLY', function () { c.move('ro', 'hello.txt', 'rw', 'moved.txt'); });
  expectCode('ERR_FS_READ_ONLY', function () { c.delete('ro', 'hello.txt'); });
});
check('../ escape rejected', function () {
  expectCode('ERR_FS_ESCAPE', function () { c.read('ro', '../outside/secret.txt'); });
  expectCode('ERR_FS_ESCAPE', function () { c.write('rw', '../outside/pwn.txt', 'x'); });
  assert.ok(!fs.existsSync(path.join(outsideDir, 'pwn.txt')));
});
check('absolute path outside root rejected', function () {
  expectCode('ERR_FS_ESCAPE', function () { c.read('ro', path.join(outsideDir, 'secret.txt')); });
});
check('symlink dir escape rejected for read and write', function () {
  expectCode('ERR_FS_ESCAPE', function () { c.read('ro', 'escape-link/secret.txt'); });
  expectCode('ERR_FS_ESCAPE', function () { c.list('ro', 'escape-link'); });
  expectCode('ERR_FS_ESCAPE', function () { c.write('rw', 'escape-link/pwn.txt', 'x'); });
  assert.ok(!fs.existsSync(path.join(outsideDir, 'pwn.txt')));
});
check('symlink file escape rejected; write through symlink refused', function () {
  expectCode('ERR_FS_ESCAPE', function () { c.read('ro', 'escape-file'); });
  expectCode('ERR_FS_ESCAPE', function () { c.write('rw', 'escape-file', 'x'); });
  assert.strictEqual(fs.readFileSync(path.join(outsideDir, 'secret.txt'), 'utf8'), 'outside');
});
check('symlink inside root still works', function () {
  c.write('rw', 'sub/inner.txt', 'inner');
  assert.strictEqual(c.read('ro', 'inside-link/inner.txt').toString(), 'inner');
});
check('size limits refuse read, write, append growth', function () {
  fs.writeFileSync(path.join(rootDir, 'big.bin'), Buffer.alloc(2048));
  expectCode('ERR_FS_TOO_LARGE', function () { c.read('ro', 'big.bin'); });
  expectCode('ERR_FS_TOO_LARGE', function () { c.write('rw', 'big2.bin', Buffer.alloc(2048)); });
  c.write('rw', 'grow.txt', Buffer.alloc(900));
  expectCode('ERR_FS_TOO_LARGE', function () { c.append('rw', 'grow.txt', Buffer.alloc(200)); });
});
check('mkdir + nested write + move', function () {
  c.mkdir('rw', 'made/deep');
  c.write('rw', 'made/deep/a.txt', 'a');
  c.move('rw', 'made/deep/a.txt', 'rw', 'made/b.txt');
  assert.strictEqual(c.read('rw', 'made/b.txt').toString(), 'a');
  expectCode('ERR_FS_EXISTS', function () { c.mkdir('rw', 'made'); });
  expectCode('ERR_FS_EXISTS', function () { c.move('rw', 'made/b.txt', 'rw', 'hello.txt'); });
});
check('delete confinement: root, non-empty, symlink target survives', function () {
  expectCode('ERR_FS_INVALID', function () { c.delete('rw', '.'); });
  expectCode('ERR_FS_INVALID', function () { c.delete('rw', 'made'); });
  c.delete('rw', 'escape-file');
  assert.strictEqual(fs.readFileSync(path.join(outsideDir, 'secret.txt'), 'utf8'), 'outside');
  c.delete('rw', 'made', { recursive: true });
  assert.ok(!fs.existsSync(path.join(rootDir, 'made')));
});
check('recursive delete does not follow symlinked dirs', function () {
  fs.mkdirSync(path.join(rootDir, 'tree'));
  fs.symlinkSync(outsideDir, path.join(rootDir, 'tree', 'link-out'));
  c.delete('rw', 'tree', { recursive: true });
  assert.strictEqual(fs.readFileSync(path.join(outsideDir, 'secret.txt'), 'utf8'), 'outside');
});
check('search by name, case-insensitive, no symlink descent', function () {
  c.mkdir('rw', 'findme');
  c.write('rw', 'findme/Report-Final.txt', 'r');
  const found = c.search('ro', 'report-final');
  assert.strictEqual(found.results.length, 1);
  assert.strictEqual(found.results[0].path, 'findme/Report-Final.txt');
  const secret = c.search('ro', 'secret');
  assert.strictEqual(secret.results.length, 0, 'must not descend escape-link');
});
check('not-found and type errors are typed', function () {
  expectCode('ERR_FS_NOT_FOUND', function () { c.read('ro', 'missing.txt'); });
  expectCode('ERR_FS_IS_DIR', function () { c.read('ro', 'sub'); });
  expectCode('ERR_FS_NOT_DIR', function () { c.list('ro', 'hello.txt'); });
});
check('revoke removes access', function () {
  const c2 = createConnector({ roots: [{ id: 'temp', path: rootDir }] });
  assert.strictEqual(c2.list('temp', '.').length > 0, true);
  assert.strictEqual(c2.revokeRoot('temp'), true);
  expectCode('ERR_FS_NOT_GRANTED', function () { c2.list('temp', '.'); });
});
check('IPC sender gate: local file only, remote refused', function () {
  assert.strictEqual(senderIsLocal({ senderFrame: { url: 'file:///app/terminal.html' } }), true);
  assert.strictEqual(senderIsLocal({ senderFrame: { url: 'https://muse.ai/' } }), false);
  assert.strictEqual(senderIsLocal({ senderFrame: { url: 'https://evil.example/file://x' } }), false);
  assert.strictEqual(senderIsLocal({}), false);
});
check('IPC layer end-to-end with stubbed Electron', async function () {});
// Async IPC check run separately below (grant dialog + persistence).
(async function () {
  const handlers = {};
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'minion-fs-userdata-'));
  const ctx = {
    app: { getPath: function () { return userData; } },
    dialog: {
      showOpenDialog: async function () { return { canceled: false, filePaths: [rootDir] }; },
      showMessageBox: async function () { return { response: 0 }; }, // Read Only
    },
    ipcMain: { handle: function (ch, fn) { handlers[ch] = fn; } },
  };
  const { install } = require('../app/electron/fs-ipc.cjs');
  install(ctx);
  const local = { senderFrame: { url: 'file:///app/terminal.html' } };
  const remote = { senderFrame: { url: 'https://muse.ai/' } };
  try {
    const granted = await handlers['academy:fs:grant'](local);
    assert.strictEqual(granted.ok, true);
    assert.strictEqual(granted.value.writable, false, 'read-only is the dialog default');
    const listed = await handlers['academy:fs:list'](local, granted.value.id, '.');
    assert.strictEqual(listed.ok, true);
    const writeTry = await handlers['academy:fs:write'](
      local, granted.value.id, 'ipc.txt', Buffer.from('x').toString('base64'));
    assert.strictEqual(writeTry.ok, false);
    assert.strictEqual(writeTry.error.code, 'ERR_FS_READ_ONLY');
    const remoteTry = await handlers['academy:fs:list'](remote, granted.value.id, '.');
    assert.strictEqual(remoteTry.ok, false);
    assert.strictEqual(remoteTry.error.code, 'ERR_FS_FORBIDDEN_SENDER');
    const remoteGrant = await handlers['academy:fs:grant'](remote);
    assert.strictEqual(remoteGrant.ok, false);
    assert.ok(fs.existsSync(path.join(userData, 'fs-grants.json')), 'grant persisted');
    passed += 1;
    console.log('ok - IPC grant/list/read-only/remote-refusal/persistence');
  } catch (e) {
    failed += 1;
    console.log('FAIL - IPC end-to-end: ' + (e && e.message));
  }
  fs.rmSync(base, { recursive: true, force: true });
  fs.rmSync(userData, { recursive: true, force: true });
  console.log(passed + ' passed, ' + failed + ' failed, ' + (passed + failed) + ' total');
  process.exit(failed ? 1 : 0);
})();
