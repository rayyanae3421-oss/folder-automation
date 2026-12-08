/**
 * watcher.js — Live folder watching and safe file actions.
 *
 * chokidar watches only enabled, user-approved folders. New files are held for
 * ~2 seconds of stable size, then matched against the ordered rules. Every
 * actual operation passes through scope.js and is written to the activity log.
 */
const chokidar = require('chokidar');
const fs = require('fs/promises');
const { constants } = require('fs');
const path = require('path');

const storage = require('./storage');
const rules = require('./rules');
const scope = require('./scope');

const watchers = new Map();
const pending = new Map();
const processing = new Set();
const suppressed = new Map();
let broadcast = () => {};
let refreshVersion = 0;

function setBroadcast(fn) {
  broadcast = typeof fn === 'function' ? fn : () => {};
}

function emit(event, payload) {
  try {
    broadcast(event, payload);
  } catch (error) {
    console.warn(`[watcher] broadcast failed: ${error.message}`);
  }
}

function shortError(error) {
  if (!error) return 'Unknown error';
  if (error.code === 'EACCES' || error.code === 'EPERM') {
    return 'Permission denied — the file may be open in another app.';
  }
  if (error.code === 'EBUSY') return 'The file is locked by another app.';
  if (error.code === 'ENOENT') return 'The file disappeared before it could be moved.';
  if (error.code === 'EEXIST') return 'A file with that name appeared at the destination.';
  if (error.code === 'EXDEV') return 'The folder is on a different drive.';
  return String(error.reason || error.message || 'Unknown error').slice(0, 240);
}

function makeEntry(folder, rule, filePath, status, extra = {}) {
  const category = rules.getCategory(path.basename(filePath));
  return {
    id: storage.id('log'),
    timestamp: new Date().toISOString(),
    status,
    action: rule ? rule.action : 'move',
    fileName: path.basename(filePath),
    category,
    ruleId: rule ? rule.id : null,
    ruleName: rule ? rule.name : 'Unknown rule',
    folderId: folder.id,
    folderName: path.basename(folder.path),
    rootPath: scope.getRoot(folder),
    fromRel: extra.fromRel || '',
    toRel: extra.toRel || '',
    fromPath: extra.fromPath || filePath,
    toPath: extra.toPath || '',
    size: extra.size || 0,
    reason: extra.reason || '',
    undone: false,
    ...extra
  };
}

function writeLog(entry) {
  const saved = storage.addLog(entry);
  emit('log', { entry: saved });
  return saved;
}

function clearPending() {
  for (const item of pending.values()) {
    if (item.timer) clearTimeout(item.timer);
  }
  pending.clear();
}

/** Prevent an undone file from being auto-organized again immediately. */
function suppressPath(filePath, durationMs = 5 * 60 * 1000) {
  suppressed.set(path.resolve(filePath).toLowerCase(), Date.now() + durationMs);
}

function isSuppressed(filePath) {
  const key = path.resolve(filePath).toLowerCase();
  const expires = suppressed.get(key);
  if (!expires) return false;
  if (Date.now() > expires) {
    suppressed.delete(key);
    return false;
  }
  return true;
}

function getFolder(folderId) {
  return storage.getFolders().find((folder) => folder.id === folderId && folder.enabled !== false) || null;
}

/** Wait until the file's size has not changed for roughly two seconds. */
function scheduleStability(folderId, filePath) {
  if (storage.getPaused()) return;
  const absolute = path.resolve(filePath);
  if (isSuppressed(absolute)) return;
  const key = absolute.toLowerCase();

  if (pending.has(key)) {
    const existing = pending.get(key);
    existing.folderId = folderId;
    return;
  }

  const item = {
    key,
    folderId,
    filePath: absolute,
    lastSize: null,
    stableSince: 0,
    timer: null,
    busy: false
  };
  pending.set(key, item);
  item.timer = setTimeout(() => checkStability(item), 450);
}

async function checkStability(item) {
  if (pending.get(item.key) !== item) return;
  if (storage.getPaused()) {
    pending.delete(item.key);
    return;
  }
  if (isSuppressed(item.filePath)) {
    pending.delete(item.key);
    return;
  }

  const folder = getFolder(item.folderId);
  if (!folder) {
    pending.delete(item.key);
    return;
  }

  let info;
  try {
    info = await fs.lstat(item.filePath);
  } catch (_) {
    pending.delete(item.key);
    return;
  }

  if (info.isDirectory() || rules.isIgnoredName(path.basename(item.filePath))) {
    pending.delete(item.key);
    return;
  }

  const now = Date.now();
  if (item.lastSize === null || info.size !== item.lastSize) {
    item.lastSize = info.size;
    item.stableSince = now;
    item.timer = setTimeout(() => checkStability(item), 500);
    return;
  }

  if (now - item.stableSince < 1900) {
    item.timer = setTimeout(() => checkStability(item), 300);
    return;
  }

  pending.delete(item.key);
  if (processing.has(item.key)) return;
  processing.add(item.key);
  try {
    await processNewFile(folder, item.filePath);
  } catch (error) {
    console.error(`[watcher] Unexpected processing error: ${error.message}`);
  } finally {
    processing.delete(item.key);
  }
}

async function processNewFile(folder, filePath) {
  if (storage.getPaused()) return;
  if (isSuppressed(filePath)) return;

  const currentFolder = getFolder(folder.id);
  if (!currentFolder) return;
  const root = scope.getRoot(currentFolder);

  let initialInfo;
  try {
    initialInfo = await fs.lstat(filePath);
  } catch (_) {
    return;
  }
  if (initialInfo.isDirectory() || rules.isIgnoredName(path.basename(filePath))) return;

  const relative = path.relative(root, filePath);
  const segments = relative.split(path.sep).filter(Boolean);
  if (!currentFolder.includeSubfolders && segments.length > 1) return;

  const allRules = storage.getRules();
  const logEntries = storage.getLog();

  // Never process files already sitting in a folder created by our own rules.
  if (rules.isInManagedDestination(currentFolder.id, relative, allRules, logEntries)) return;

  const facts = rules.makeFacts(filePath, initialInfo);
  const rule = rules.findMatchingRule(allRules, currentFolder.id, facts);
  if (!rule) return;

  await runRuleOnFile(currentFolder, rule, filePath, { fromRel: relative });
}

async function moveFileNoOverwrite(source, destination) {
  try {
    // A hard link makes a new name atomically and refuses to overwrite.
    await fs.link(source, destination);
    try {
      await fs.unlink(source);
    } catch (error) {
      try { await fs.unlink(destination); } catch (_) { /* ignore cleanup */ }
      throw error;
    }
  } catch (error) {
    if (error.code === 'EEXIST') throw error;
    const fallbackCodes = ['EPERM', 'EACCES', 'EXDEV', 'ENOTSUP', 'EINVAL', 'EMLINK'];
    if (!fallbackCodes.includes(error.code)) throw error;

    // FAT/exFAT or permissions: copy with exclusive-create, then remove source.
    await fs.copyFile(source, destination, constants.COPYFILE_EXCL);
    try {
      await fs.unlink(source);
    } catch (unlinkError) {
      try { await fs.unlink(destination); } catch (_) { /* ignore cleanup */ }
      throw unlinkError;
    }
  }
}

/**
 * Execute one rule against one file. Used by the watcher, "Run now" and demo.
 * Returns the saved log entry (success, blocked or failed). Never throws for
 * normal file-system errors.
 */
async function runRuleOnFile(folder, rule, filePath, options = {}) {
  const root = scope.getRoot(folder);
  const objectPath = path.resolve(filePath);
  let fromRel = options.fromRel || path.relative(root, objectPath);
  let planned = null;
  let source = null;
  let facts = null;

  try {
    if (storage.getPaused() && !options.manual) {
      return null;
    }

    source = await scope.assertSourceFile(root, objectPath);
    facts = rules.makeFacts(objectPath, source.stat);

    // If a destination scope check fails, log it as blocked (never retry).
    planned = await rules.planDestination(root, rule, facts, objectPath, options.reserved || new Set());

    if (storage.getPaused() && !options.manual) return null;

    await fs.mkdir(planned.folderAbsolute, { recursive: true });

    // Re-check after creating folders in case a junction appeared.
    await scope.assertSafeDestinationDir(root, planned.relativeDir);
    await scope.assertDestinationFile(root, planned.targetAbsolute);

    // Re-check the source immediately before the operation.
    source = await scope.assertSourceFile(root, objectPath);

    if (rule.action === 'copy') {
      await fs.copyFile(objectPath, planned.targetAbsolute, constants.COPYFILE_EXCL);
    } else {
      await moveFileNoOverwrite(objectPath, planned.targetAbsolute);
    }

    const entry = makeEntry(folder, rule, objectPath, 'success', {
      fromRel,
      toRel: path.relative(root, planned.targetAbsolute),
      fromPath: objectPath,
      toPath: planned.targetAbsolute,
      size: source.stat.size || facts.size,
      action: rule.action,
      reason: ''
    });
    return writeLog(entry);
  } catch (error) {
    const status = error.code === 'SCOPE_BLOCKED' ? 'blocked' : 'failed';
    const fallbackTo = planned
      ? path.relative(root, planned.targetAbsolute)
      : (rule.destination || '');
    const entry = makeEntry(folder, rule, objectPath, status, {
      fromRel,
      toRel: fallbackTo,
      fromPath: objectPath,
      toPath: planned ? planned.targetAbsolute : '',
      size: source ? source.stat.size : 0,
      reason: shortError(error),
      action: rule.action
    });
    return writeLog(entry);
  }
}

/** Remove old chokidar watchers and start fresh ones for current settings. */
async function refreshWatchers() {
  refreshVersion += 1;
  const version = refreshVersion;
  clearPending();

  for (const watcher of watchers.values()) {
    try { await watcher.close(); } catch (_) { /* ignore */ }
  }
  watchers.clear();

  if (storage.getPaused()) {
    emit('status', { paused: true, watching: 0 });
    return [];
  }

  const folders = storage.getFolders().filter((folder) => folder.enabled !== false);
  for (const folder of folders) {
    if (version !== refreshVersion) return [];
    const root = scope.getRoot(folder);

    let watcher;
    try {
      watcher = chokidar.watch(root, {
        ignoreInitial: true,
        persistent: true,
        followSymlinks: false,
        depth: folder.includeSubfolders ? undefined : 0
      });
    } catch (error) {
      emit('watcher-error', { message: `Could not watch ${root}: ${shortError(error)}` });
      continue;
    }

    watcher.on('add', (filePath) => {
      if (version !== refreshVersion) return;
      scheduleStability(folder.id, filePath);
    });

    watcher.on('error', (error) => {
      console.error(`[watcher] ${root}: ${error.message}`);
      emit('watcher-error', { message: `Watcher error in ${path.basename(root)}: ${shortError(error)}` });
    });

    watchers.set(folder.id, watcher);
  }

  emit('status', { paused: false, watching: watchers.size });
  return Array.from(watchers.keys());
}

function watcherCount() {
  return watchers.size;
}

function stopWatchers() {
  return refreshWatchers();
}

/** Stop all watchers and timers (used for clean shutdown). */
async function stopAll() {
  refreshVersion += 1;
  clearPending();
  for (const watcher of watchers.values()) {
    try { await watcher.close(); } catch (_) { /* ignore */ }
  }
  watchers.clear();
}

module.exports = {
  setBroadcast,
  refreshWatchers,
  stopWatchers,
  stopAll,
  scheduleStability,
  runRuleOnFile,
  moveFileNoOverwrite,
  suppressPath,
  watcherCount,
  shortError
};
