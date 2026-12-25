'use strict';
/*
 * fs-connector.cjs — local file system connector for the Minion app.
 *
 * Main-process module. Pure Node (Electron 22 / Node 16 semantics,
 * macOS 10.13 floor): no Electron import, no network, no credentials.
 *
 * Model: the user explicitly grants root directories. Every operation
 * names a granted root id plus a relative path. Paths are canonicalized
 * and confined to the granted root: absolute paths, `..` escapes, and
 * symlinks pointing outside the root are rejected with typed errors.
 * Roots are read-only by default; writes require the grant's writable
 * flag. Reads/writes are size-limited and binary-safe; writes are
 * atomic (temp file in the same directory, fsync, rename).
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const DEFAULT_MAX_READ_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_WRITE_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_LIST_ENTRIES = 5000;
const DEFAULT_MAX_SEARCH_RESULTS = 500;
const MAX_SEARCH_DEPTH = 32;

class FsConnectorError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'FsConnectorError';
    this.code = code;
  }
}

function fail(code, message) {
  throw new FsConnectorError(code, message);
}

function isInside(parent, child) {
  if (child === parent) return true;
  const rel = path.relative(parent, child);
  return rel !== '' && !rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel);
}

function typeOf(stat) {
  if (stat.isDirectory()) return 'directory';
  if (stat.isFile()) return 'file';
  if (stat.isSymbolicLink()) return 'symlink';
  return 'other';
}

function createConnector(options) {
  const opts = options || {};
  const maxReadBytes = opts.maxReadBytes || DEFAULT_MAX_READ_BYTES;
  const maxWriteBytes = opts.maxWriteBytes || DEFAULT_MAX_WRITE_BYTES;
  const maxListEntries = opts.maxListEntries || DEFAULT_MAX_LIST_ENTRIES;
  const maxSearchResults = opts.maxSearchResults || DEFAULT_MAX_SEARCH_RESULTS;
  const roots = new Map();

  function grantRoot(grant) {
    if (!grant || typeof grant.id !== 'string' || grant.id.length === 0 || grant.id.length > 128) {
      fail('ERR_FS_INVALID', 'Grant requires a non-empty string id (max 128 chars).');
    }
    if (typeof grant.path !== 'string' || !path.isAbsolute(grant.path)) {
      fail('ERR_FS_INVALID', 'Grant path must be an absolute path chosen by the user.');
    }
    let real;
    try {
      real = fs.realpathSync(grant.path);
    } catch (e) {
      fail('ERR_FS_NOT_FOUND', 'Granted root does not exist: ' + grant.path);
    }
    const stat = fs.statSync(real);
    if (!stat.isDirectory()) fail('ERR_FS_NOT_DIR', 'Granted root is not a directory: ' + grant.path);
    const record = { id: grant.id, path: real, writable: grant.writable === true };
    roots.set(record.id, record);
    return { id: record.id, path: record.path, writable: record.writable };
  }

  function revokeRoot(id) {
    return roots.delete(id);
  }

  function listRoots() {
    return Array.from(roots.values()).map(function (r) {
      return { id: r.id, path: r.path, writable: r.writable };
    });
  }

  function getRoot(rootId) {
    const root = roots.get(rootId);
    if (!root) fail('ERR_FS_NOT_GRANTED', 'No granted root with id: ' + String(rootId));
    return root;
  }

  function requireWritable(root) {
    if (!root.writable) {
      fail('ERR_FS_READ_ONLY', 'Root "' + root.id + '" is read-only; write access was not granted.');
    }
  }

  /*
   * Resolve rootId + relPath to an absolute path confined to the root.
   * Lexical confinement first, then realpath confinement on the target
   * (or its nearest existing ancestor, for not-yet-created write
   * targets) so a symlinked component cannot escape the root.
   * opts.followFinalSymlink: when false (writes/deletes), a symlink as
   * the final component is not followed — the link itself is the target
   * and its parent must be confined.
   */
  function resolve(rootId, relPath, resolveOpts) {
    const root = getRoot(rootId);
    const o = resolveOpts || {};
    if (typeof relPath !== 'string' || relPath.indexOf('\0') !== -1) {
      fail('ERR_FS_INVALID', 'Path must be a string without NUL bytes.');
    }
    if (path.isAbsolute(relPath)) {
      fail('ERR_FS_ESCAPE', 'Absolute paths are not accepted; paths are relative to a granted root.');
    }
    const joined = path.resolve(root.path, relPath);
    if (!isInside(root.path, joined)) {
      fail('ERR_FS_ESCAPE', 'Path escapes granted root "' + root.id + '": ' + relPath);
    }
    // Realpath-check the deepest existing ancestor (or the target).
    let probe = joined;
    let suffix = [];
    for (;;) {
      let lst;
      try {
        lst = fs.lstatSync(probe);
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
        const parent = path.dirname(probe);
        if (parent === probe) fail('ERR_FS_NOT_FOUND', 'Path does not exist: ' + relPath);
        suffix.unshift(path.basename(probe));
        probe = parent;
        continue;
      }
      const isFinal = suffix.length === 0;
      if (lst.isSymbolicLink() && isFinal && o.followFinalSymlink === false) {
        // Operating on the link itself: its parent was already
        // realpath-checked on the previous iteration path; verify now.
        const realParent = fs.realpathSync(path.dirname(probe));
        if (!isInside(root.path, realParent)) {
          fail('ERR_FS_ESCAPE', 'Path escapes granted root "' + root.id + '" through a symlink: ' + relPath);
        }
        return { root: root, abs: joined, exists: true, lstat: lst };
      }
      let real;
      try {
        real = fs.realpathSync(probe);
      } catch (e) {
        if (e.code === 'ENOENT') fail('ERR_FS_NOT_FOUND', 'Path does not exist: ' + relPath);
        throw e;
      }
      if (!isInside(root.path, real)) {
        fail('ERR_FS_ESCAPE', 'Path escapes granted root "' + root.id + '" through a symlink: ' + relPath);
      }
      const abs = suffix.length ? path.join(real, suffix.join(path.sep)) : real;
      if (!isInside(root.path, abs)) {
        fail('ERR_FS_ESCAPE', 'Path escapes granted root "' + root.id + '": ' + relPath);
      }
      return { root: root, abs: abs, exists: suffix.length === 0, lstat: isFinal ? lst : null };
    }
  }

  function statEntry(abs, lst) {
    const st = lst || fs.lstatSync(abs);
    return {
      type: typeOf(st),
      size: st.isFile() ? st.size : 0,
      mtimeMs: Math.round(st.mtimeMs),
      ctimeMs: Math.round(st.ctimeMs),
    };
  }

  function list(rootId, relPath) {
    const r = resolve(rootId, relPath || '.');
    const st = fs.statSync(r.abs);
    if (!st.isDirectory()) fail('ERR_FS_NOT_DIR', 'Not a directory: ' + (relPath || '.'));
    const names = fs.readdirSync(r.abs).sort();
    if (names.length > maxListEntries) {
      fail('ERR_FS_TOO_LARGE', 'Directory has ' + names.length + ' entries; limit is ' + maxListEntries + '.');
    }
    return names.map(function (name) {
      const entry = statEntry(path.join(r.abs, name));
      entry.name = name;
      return entry;
    });
  }

  function stat(rootId, relPath) {
    const r = resolve(rootId, relPath);
    if (!r.exists) fail('ERR_FS_NOT_FOUND', 'Path does not exist: ' + relPath);
    return statEntry(r.abs);
  }

  function read(rootId, relPath) {
    const r = resolve(rootId, relPath);
    if (!r.exists) fail('ERR_FS_NOT_FOUND', 'Path does not exist: ' + relPath);
    const st = fs.statSync(r.abs);
    if (st.isDirectory()) fail('ERR_FS_IS_DIR', 'Path is a directory: ' + relPath);
    if (!st.isFile()) fail('ERR_FS_INVALID', 'Path is not a regular file: ' + relPath);
    if (st.size > maxReadBytes) {
      fail('ERR_FS_TOO_LARGE', 'File is ' + st.size + ' bytes; read limit is ' + maxReadBytes + '.');
    }
    const data = fs.readFileSync(r.abs);
    if (data.length > maxReadBytes) {
      fail('ERR_FS_TOO_LARGE', 'File grew past the read limit of ' + maxReadBytes + ' bytes.');
    }
    return data;
  }

  function toBuffer(data) {
    if (Buffer.isBuffer(data)) return data;
    if (typeof data === 'string') return Buffer.from(data, 'utf8');
    if (data instanceof Uint8Array) return Buffer.from(data);
    fail('ERR_FS_INVALID', 'Data must be a Buffer, Uint8Array, or string.');
  }

  function write(rootId, relPath, data) {
    const r = resolve(rootId, relPath, { followFinalSymlink: false });
    requireWritable(r.root);
    if (r.abs === r.root.path) fail('ERR_FS_IS_DIR', 'Cannot write over the granted root itself.');
    const buf = toBuffer(data);
    if (buf.length > maxWriteBytes) {
      fail('ERR_FS_TOO_LARGE', 'Data is ' + buf.length + ' bytes; write limit is ' + maxWriteBytes + '.');
    }
    if (r.exists && r.lstat && r.lstat.isSymbolicLink()) {
      fail('ERR_FS_ESCAPE', 'Refusing to write through a symlink: ' + relPath);
    }
    if (r.exists && fs.statSync(r.abs).isDirectory()) {
      fail('ERR_FS_IS_DIR', 'Path is a directory: ' + relPath);
    }
    const dir = path.dirname(r.abs);
    if (!fs.existsSync(dir)) fail('ERR_FS_NOT_FOUND', 'Parent directory does not exist: ' + relPath);
    const tmp = path.join(dir, '.minion-fs-' + crypto.randomBytes(8).toString('hex') + '.tmp');
    let fd;
    try {
      fd = fs.openSync(tmp, 'wx', 0o600);
      fs.writeFileSync(fd, buf);
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = null;
      fs.renameSync(tmp, r.abs);
    } catch (e) {
      if (fd !== null && fd !== undefined) { try { fs.closeSync(fd); } catch (_) {} }
      try { fs.unlinkSync(tmp); } catch (_) {}
      throw e;
    }
    return statEntry(r.abs);
  }

  function append(rootId, relPath, data) {
    const r = resolve(rootId, relPath, { followFinalSymlink: false });
    requireWritable(r.root);
    const buf = toBuffer(data);
    if (buf.length > maxWriteBytes) {
      fail('ERR_FS_TOO_LARGE', 'Data is ' + buf.length + ' bytes; write limit is ' + maxWriteBytes + '.');
    }
    if (r.exists && r.lstat && r.lstat.isSymbolicLink()) {
      fail('ERR_FS_ESCAPE', 'Refusing to append through a symlink: ' + relPath);
    }
    if (r.exists) {
      const st = fs.statSync(r.abs);
      if (st.isDirectory()) fail('ERR_FS_IS_DIR', 'Path is a directory: ' + relPath);
      if (st.size + buf.length > maxWriteBytes) {
        fail('ERR_FS_TOO_LARGE', 'Append would make the file ' + (st.size + buf.length) +
          ' bytes; write limit is ' + maxWriteBytes + '.');
      }
    }
    fs.appendFileSync(r.abs, buf);
    return statEntry(r.abs);
  }

  function mkdir(rootId, relPath) {
    const r = resolve(rootId, relPath, { followFinalSymlink: false });
    requireWritable(r.root);
    if (r.exists) fail('ERR_FS_EXISTS', 'Path already exists: ' + relPath);
    fs.mkdirSync(r.abs, { recursive: true });
    // Re-verify confinement after creation (a racing symlink swap
    // between resolve and mkdir must not leave us outside the root).
    const real = fs.realpathSync(r.abs);
    if (!isInside(r.root.path, real)) {
      fail('ERR_FS_ESCAPE', 'Created directory escaped granted root "' + r.root.id + '": ' + relPath);
    }
    return statEntry(r.abs);
  }

  function move(fromRootId, fromRel, toRootId, toRel) {
    const from = resolve(fromRootId, fromRel, { followFinalSymlink: false });
    const to = resolve(toRootId, toRel, { followFinalSymlink: false });
    requireWritable(from.root);
    requireWritable(to.root);
    if (!from.exists) fail('ERR_FS_NOT_FOUND', 'Path does not exist: ' + fromRel);
    if (from.abs === from.root.path) fail('ERR_FS_INVALID', 'Cannot move the granted root itself.');
    if (to.exists) fail('ERR_FS_EXISTS', 'Destination already exists: ' + toRel);
    if (from.lstat && from.lstat.isDirectory() && isInside(from.abs, to.abs) && to.abs !== from.abs) {
      fail('ERR_FS_INVALID', 'Cannot move a directory into itself.');
    }
    const destDir = path.dirname(to.abs);
    if (!fs.existsSync(destDir)) fail('ERR_FS_NOT_FOUND', 'Destination directory does not exist: ' + toRel);
    fs.renameSync(from.abs, to.abs);
    return statEntry(to.abs);
  }

  function remove(rootId, relPath, removeOpts) {
    const recursive = !!(removeOpts && removeOpts.recursive);
    const r = resolve(rootId, relPath, { followFinalSymlink: false });
    requireWritable(r.root);
    if (!r.exists) fail('ERR_FS_NOT_FOUND', 'Path does not exist: ' + relPath);
    if (r.abs === r.root.path) fail('ERR_FS_INVALID', 'Cannot delete the granted root itself.');
    const lst = fs.lstatSync(r.abs);
    if (lst.isDirectory()) {
      if (!recursive) {
        try {
          fs.rmdirSync(r.abs);
        } catch (e) {
          if (e.code === 'ENOTEMPTY' || e.code === 'EEXIST') {
            fail('ERR_FS_INVALID', 'Directory is not empty; pass {recursive:true} to delete it: ' + relPath);
          }
          throw e;
        }
      } else {
        removeTree(r.abs);
      }
    } else {
      // Files and symlinks: unlink removes the link itself, never
      // the link target.
      fs.unlinkSync(r.abs);
    }
    return { deleted: relPath };
  }

  function removeTree(dir) {
    const names = fs.readdirSync(dir);
    for (const name of names) {
      const child = path.join(dir, name);
      const lst = fs.lstatSync(child);
      if (lst.isDirectory()) removeTree(child);
      else fs.unlinkSync(child);
    }
    fs.rmdirSync(dir);
  }

  function search(rootId, query, searchOpts) {
    const root = getRoot(rootId);
    if (typeof query !== 'string' || query.length === 0 || query.length > 256) {
      fail('ERR_FS_INVALID', 'Search query must be a non-empty string (max 256 chars).');
    }
    const limit = Math.min(
      (searchOpts && searchOpts.maxResults) || maxSearchResults, maxSearchResults);
    const needle = query.toLowerCase();
    const results = [];
    let truncated = false;
    function walk(dir, rel, depth) {
      if (truncated || depth > MAX_SEARCH_DEPTH) return;
      let names;
      try {
        names = fs.readdirSync(dir).sort();
      } catch (e) {
        return; // unreadable directory: skip, do not fail the search
      }
      for (const name of names) {
        if (results.length >= limit) { truncated = true; return; }
        const abs = path.join(dir, name);
        const childRel = rel ? rel + '/' + name : name;
        let lst;
        try { lst = fs.lstatSync(abs); } catch (e) { continue; }
        if (name.toLowerCase().indexOf(needle) !== -1) {
          const entry = statEntry(abs, lst);
          entry.path = childRel;
          entry.name = name;
          results.push(entry);
          if (results.length >= limit) { truncated = true; return; }
        }
        // Never descend through a symlinked directory.
        if (lst.isDirectory()) walk(abs, childRel, depth + 1);
      }
    }
    walk(root.path, '', 0);
    return { results: results, truncated: truncated };
  }

  (opts.roots || []).forEach(grantRoot);

  return {
    grantRoot: grantRoot,
    revokeRoot: revokeRoot,
    listRoots: listRoots,
    list: list,
    stat: stat,
    read: read,
    write: write,
    append: append,
    mkdir: mkdir,
    move: move,
    delete: remove,
    search: search,
    limits: {
      maxReadBytes: maxReadBytes,
      maxWriteBytes: maxWriteBytes,
      maxListEntries: maxListEntries,
      maxSearchResults: maxSearchResults,
    },
  };
}

module.exports = { createConnector: createConnector, FsConnectorError: FsConnectorError };
