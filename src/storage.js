/**
 * storage.js
 * Small, dependency-free JSON storage for folders, rules, the activity log
 * and a couple of app settings. Files are written atomically where possible.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = path.join(__dirname, '..', 'data');
const FILES = {
  folders: path.join(DATA_DIR, 'folders.json'),
  rules: path.join(DATA_DIR, 'rules.json'),
  log: path.join(DATA_DIR, 'log.json'),
  settings: path.join(DATA_DIR, 'settings.json')
};

const state = {
  folders: [],
  rules: [],
  log: [],
  settings: { paused: false }
};

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function readJSON(file, fallback) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    if (!raw.trim()) return clone(fallback);
    return JSON.parse(raw);
  } catch (error) {
    if (error.code !== 'ENOENT') {
      console.warn(`[storage] Could not read ${path.basename(file)}: ${error.message}`);
    }
    return clone(fallback);
  }
}

function writeJSONAtomic(file, value) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch (error) {
    // On unusual Windows file locks, fall back to a direct write.
    fs.writeFileSync(file, JSON.stringify(value, null, 2), 'utf8');
    try { fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
  }
}

function ensureFile(file) {
  if (!fs.existsSync(file)) {
    fs.writeFileSync(file, file.endsWith('settings.json') ? '{\n  "paused": false\n}\n' : '[]\n', 'utf8');
  }
}

function init() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  ensureFile(FILES.folders);
  ensureFile(FILES.rules);
  ensureFile(FILES.log);
  ensureFile(FILES.settings);

  const folders = readJSON(FILES.folders, []);
  const rules = readJSON(FILES.rules, []);
  const log = readJSON(FILES.log, []);
  const settings = readJSON(FILES.settings, { paused: false });

  state.folders = Array.isArray(folders) ? folders : [];
  state.rules = Array.isArray(rules) ? rules : [];
  state.log = Array.isArray(log) ? log : [];
  state.settings = settings && typeof settings === 'object' ? { paused: Boolean(settings.paused) } : { paused: false };
}

function id(prefix) {
  return `${prefix}_${crypto.randomUUID()}`;
}

function getFolders() { return clone(state.folders); }
function getRules() { return clone(state.rules); }
function getLog() { return clone(state.log); }

function saveFolders(folders) {
  state.folders = clone(folders);
  writeJSONAtomic(FILES.folders, state.folders);
}

function saveRules(rules) {
  state.rules = clone(rules);
  writeJSONAtomic(FILES.rules, state.rules);
}

function saveLog(log) {
  state.log = clone(log);
  writeJSONAtomic(FILES.log, state.log);
}

function addLog(entry) {
  state.log.unshift(entry);
  writeJSONAtomic(FILES.log, state.log);
  return clone(entry);
}

function updateLogEntry(entryId, patch) {
  const index = state.log.findIndex((entry) => entry.id === entryId);
  if (index === -1) return null;
  state.log[index] = { ...state.log[index], ...patch };
  writeJSONAtomic(FILES.log, state.log);
  return clone(state.log[index]);
}

function clearLog() {
  state.log = [];
  writeJSONAtomic(FILES.log, state.log);
}

function getPaused() {
  return Boolean(state.settings.paused);
}

function setPaused(paused) {
  state.settings.paused = Boolean(paused);
  writeJSONAtomic(FILES.settings, state.settings);
  return state.settings.paused;
}

module.exports = {
  DATA_DIR,
  init,
  id,
  getFolders,
  saveFolders,
  getRules,
  saveRules,
  getLog,
  saveLog,
  addLog,
  updateLogEntry,
  clearLog,
  getPaused,
  setPaused
};
