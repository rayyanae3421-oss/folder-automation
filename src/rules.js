/**
 * rules.js — Rule validation, matching, token replacement and conflict-safe
 * destination planning. No file contents are ever read here.
 */
const fs = require('fs/promises');
const path = require('path');
const scope = require('./scope');

class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ValidationError';
    this.status = 400;
  }
}

const TEMP_EXTENSIONS = new Set(['.crdownload', '.tmp', '.part', '.partial', '.download']);
const SYSTEM_NAMES = new Set(['desktop.ini', 'thumbs.db']);

const CATEGORY_EXTENSIONS = {
  Documents: ['pdf', 'doc', 'docx', 'txt', 'rtf', 'odt', 'xls', 'xlsx', 'csv', 'ppt', 'pptx', 'md', 'epub'],
  Images: ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'heic', 'heif', 'svg', 'tif', 'tiff'],
  Videos: ['mp4', 'mkv', 'mov', 'avi', 'wmv', 'webm', 'm4v', 'mpeg', 'mpg'],
  Archives: ['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz'],
  Installers: ['exe', 'msi', 'msix', 'appx']
};

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'
];

function extensionOf(name) {
  return path.extname(String(name || '')).replace(/^\./, '').toLowerCase();
}

function getCategory(fileName) {
  const ext = extensionOf(fileName);
  for (const [category, list] of Object.entries(CATEGORY_EXTENSIONS)) {
    if (list.includes(ext)) return category;
  }
  return 'Other';
}

function isIgnoredName(name) {
  const text = String(name || '');
  const lower = text.toLowerCase();
  if (!text) return true;
  if (text.startsWith('.')) return true;
  if (text.startsWith('~$')) return true;
  if (SYSTEM_NAMES.has(lower)) return true;
  if (TEMP_EXTENSIONS.has(path.extname(lower))) return true;
  return false;
}

function normalizeExtensions(value) {
  const raw = Array.isArray(value) ? value : String(value || '').split(/[,\s]+/);
  const cleaned = [];
  for (const entry of raw) {
    const ext = String(entry || '').trim().replace(/^\./, '').toLowerCase();
    if (!ext) continue;
    if (!/^[a-z0-9]+$/.test(ext)) {
      throw new ValidationError(`"${entry}" is not a valid extension. Use letters and numbers only.`);
    }
    if (!cleaned.includes(ext)) cleaned.push(ext);
  }
  return cleaned;
}

function normalizeConditions(input) {
  const conditions = input && typeof input === 'object' ? input : {};
  const extensions = normalizeExtensions(conditions.extensions);
  const nameMode = ['none', 'contains', 'startsWith', 'endsWith'].includes(conditions.nameMode)
    ? conditions.nameMode
    : 'none';
  const nameValue = String(conditions.nameValue || '').trim().slice(0, 120);
  if (nameMode !== 'none' && !nameValue) {
    throw new ValidationError('Enter the file-name text for the condition.');
  }

  const sizeMode = ['none', 'bigger', 'smaller'].includes(conditions.sizeMode)
    ? conditions.sizeMode
    : 'none';
  let sizeMb = null;
  if (sizeMode !== 'none') {
    sizeMb = Number(conditions.sizeMb);
    if (!Number.isFinite(sizeMb) || sizeMb <= 0) {
      throw new ValidationError('Enter a file size greater than zero.');
    }
    if (sizeMb > 1024 * 100) throw new ValidationError('That file size is too large.');
  }

  return { extensions, nameMode, nameValue, sizeMode, sizeMb };
}

/** Validate and normalize data coming from the rule editor. */
function validateRuleInput(input) {
  if (!input || typeof input !== 'object') throw new ValidationError('Rule details are missing.');
  const name = String(input.name || '').trim();
  if (!name) throw new ValidationError('Give the rule a name.');
  if (name.length > 80) throw new ValidationError('Rule names must be 80 characters or fewer.');

  const folderId = String(input.folderId || 'all');
  if (!folderId) throw new ValidationError('Choose a watched folder.');
  if (folderId !== 'all' && !/^f_[a-z0-9-]+$/i.test(folderId)) {
    throw new ValidationError('That watched folder is not valid.');
  }

  const action = ['move', 'copy', 'rename'].includes(input.action) ? input.action : 'move';
  let destination;
  try {
    destination = scope.assertRelativeDestination(input.destination);
  } catch (error) {
    throw new ValidationError(error.reason || error.message);
  }

  let renamePattern = String(input.renamePattern || '').trim();
  if (action === 'rename') {
    if (!renamePattern) throw new ValidationError('Enter a rename pattern, for example {name}-{date}.');
    if (renamePattern.length > 140) throw new ValidationError('The rename pattern is too long.');
    if (/[\\/:*?"<>|]/.test(renamePattern.replace(/\{[a-zA-Z]+\}/g, ''))) {
      throw new ValidationError('The rename pattern contains characters Windows does not allow in file names.');
    }
  } else {
    renamePattern = '';
  }

  return {
    name,
    folderId,
    enabled: input.enabled !== false,
    conditions: normalizeConditions(input.conditions),
    action,
    destination,
    renamePattern
  };
}

function makeFacts(filePath, stat, now = new Date()) {
  const name = path.basename(filePath);
  const ext = extensionOf(name);
  return {
    name,
    base: path.basename(name, path.extname(name)),
    ext,
    size: stat ? Number(stat.size) : 0,
    now
  };
}

/** All active conditions are combined with AND. */
function matchesConditions(conditions, facts) {
  const c = conditions || {};

  if (Array.isArray(c.extensions) && c.extensions.length > 0) {
    if (!c.extensions.includes(facts.ext)) return false;
  }

  if (c.nameMode && c.nameMode !== 'none' && c.nameValue) {
    const haystack = facts.name.toLowerCase();
    const needle = String(c.nameValue).toLowerCase();
    if (c.nameMode === 'contains' && !haystack.includes(needle)) return false;
    if (c.nameMode === 'startsWith' && !haystack.startsWith(needle)) return false;
    if (c.nameMode === 'endsWith' && !haystack.endsWith(needle)) return false;
  }

  if (c.sizeMode && c.sizeMode !== 'none' && Number.isFinite(Number(c.sizeMb))) {
    const threshold = Number(c.sizeMb) * 1024 * 1024;
    if (c.sizeMode === 'bigger' && !(facts.size > threshold)) return false;
    if (c.sizeMode === 'smaller' && !(facts.size < threshold)) return false;
  }

  return true;
}

function pad(number) {
  return String(number).padStart(2, '0');
}

function tokenValues(facts, counter) {
  const date = facts.now || new Date();
  return {
    year: String(date.getFullYear()),
    month: pad(date.getMonth() + 1),
    monthname: MONTH_NAMES[date.getMonth()],
    day: pad(date.getDate()),
    date: `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`,
    ext: facts.ext,
    name: facts.base,
    counter: counter == null ? '' : String(counter)
  };
}

/** Replace the supported tokens; unknown tokens stay untouched. */
function replaceTokens(template, facts, counter) {
  const values = tokenValues(facts, counter);
  return String(template || '').replace(/\{(year|month|monthname|day|date|ext|name|counter)\}/gi, (match, key) => {
    return values[key.toLowerCase()] ?? match;
  });
}

function sanitizeFileName(name) {
  let clean = String(name || '').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '-').replace(/\s+/g, ' ').trim();
  clean = clean.replace(/[. ]+$/g, '');
  if (!clean) clean = 'untitled';
  if (clean.length > 180) {
    const ext = path.extname(clean);
    clean = clean.slice(0, Math.max(1, 180 - ext.length)) + ext;
  }
  return clean;
}

function renderRename(rule, facts, counter) {
  let rendered = replaceTokens(rule.renamePattern || '{name}', facts, counter);
  rendered = sanitizeFileName(rendered);
  if (facts.ext && !path.extname(rendered)) rendered += `.${facts.ext}`;
  return rendered;
}

function renderDestination(rule, facts) {
  const raw = replaceTokens(rule.destination, facts);
  try {
    return scope.assertRelativeDestination(raw);
  } catch (error) {
    throw new ValidationError(error.reason || error.message);
  }
}

function addConflictSuffix(fileName, number) {
  const ext = path.extname(fileName);
  const base = ext ? fileName.slice(0, -ext.length) : fileName;
  return `${base} (${number})${ext}`;
}

async function isTaken(absolutePath, sourcePath, reserved) {
  const key = absolutePath.toLowerCase();
  if (reserved && reserved.has(key)) return true;
  if (sourcePath && key === path.resolve(sourcePath).toLowerCase()) return true;
  try {
    await fs.lstat(absolutePath);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    return true; // If we cannot prove it is free, do not target it.
  }
}

/**
 * Work out the exact destination file without creating anything.
 * Returns absolute and folder-relative paths. The scope guard runs again here.
 */
async function planDestination(rootReal, rule, facts, sourcePath, reserved = new Set()) {
  const relativeDir = renderDestination(rule, facts);
  const guardedDir = await scope.assertSafeDestinationDir(rootReal, relativeDir);

  const wantsCounter = rule.action === 'rename' && /\{counter\}/i.test(rule.renamePattern || '');
  const initialName = rule.action === 'rename' ? renderRename(rule, facts, 1) : sanitizeFileName(facts.name);

  let chosenName = null;
  for (let attempt = 0; attempt < 500; attempt += 1) {
    let candidateName;
    if (wantsCounter) {
      candidateName = renderRename(rule, facts, attempt + 1);
    } else if (attempt === 0) {
      candidateName = initialName;
    } else {
      candidateName = addConflictSuffix(initialName, attempt);
    }

    const candidate = path.join(guardedDir.absolute, candidateName);
    if (!scope.isInside(rootReal, candidate)) {
      throw new scope.ScopeError('the destination file resolves outside the watched folder');
    }
    if (!(await isTaken(candidate, sourcePath, reserved))) {
      chosenName = candidateName;
      break;
    }
  }

  if (!chosenName) throw new ValidationError('Could not find a free file name after 500 attempts.');

  const target = path.join(guardedDir.absolute, chosenName);
  const key = target.toLowerCase();
  if (reserved) reserved.add(key);

  return {
    relativeDir,
    folderAbsolute: guardedDir.absolute,
    fileName: chosenName,
    targetAbsolute: target,
    targetRelative: path.relative(rootReal, target)
  };
}

function appliesToFolder(rule, folderId) {
  return rule.folderId === 'all' || rule.folderId === folderId;
}

/** Find the first enabled matching rule (array order is precedence). */
function findMatchingRule(rules, folderId, facts) {
  return rules.find((rule) => {
    return rule.enabled !== false
      && appliesToFolder(rule, folderId)
      && matchesConditions(rule.conditions, facts);
  }) || null;
}

/** Rule destinations whose first folder name is literal (useful to avoid loops). */
function destinationTopLevels(folderId, ruleList, logEntries) {
  const tops = new Set();
  for (const rule of ruleList) {
    if (!appliesToFolder(rule, folderId)) continue;
    const raw = String(rule.destination || '').trim();
    const first = raw.split(/[\\/]+/).filter(Boolean)[0];
    if (first && !first.includes('{')) tops.add(first.toLowerCase());
  }
  for (const entry of logEntries) {
    if (entry.folderId !== folderId || !entry.toRel) continue;
    const first = String(entry.toRel).split(/[\\/]+/).filter(Boolean)[0];
    if (first) tops.add(first.toLowerCase());
  }
  return tops;
}

/**
 * A file is in a managed destination when it is at least one folder deep and
 * its top-level folder is one of our destination folders. Those files are
 * ignored so a rule can never keep moving its own output.
 */
function isInManagedDestination(folderId, relativePath, ruleList, logEntries) {
  const segments = String(relativePath || '').split(/[\\/]+/).filter(Boolean);
  if (segments.length < 2) return false;
  return destinationTopLevels(folderId, ruleList, logEntries).has(segments[0].toLowerCase());
}

function makePresetRules(folderId = 'all') {
  const base = {
    folderId,
    enabled: true,
    action: 'move',
    renamePattern: '',
    destination: '',
    preset: true
  };
  const pointer = { nameMode: 'none', nameValue: '', sizeMode: 'none', sizeMb: null };
  return [
    {
      ...base,
      name: 'Screenshots',
      description: 'Screenshot images by month',
      conditions: { extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'heic'], ...pointer, nameMode: 'startsWith', nameValue: 'Screenshot' },
      destination: 'Screenshots/{year}-{month}'
    },
    {
      ...base,
      name: 'Invoices (PDF)',
      description: 'PDFs with invoice in the name',
      conditions: { extensions: ['pdf'], ...pointer, nameMode: 'contains', nameValue: 'invoice' },
      destination: 'Bills/{year}'
    },
    {
      ...base,
      name: 'Bills (PDF)',
      description: 'PDFs with bill in the name',
      conditions: { extensions: ['pdf'], ...pointer, nameMode: 'contains', nameValue: 'bill' },
      destination: 'Bills/{year}'
    },
    {
      ...base,
      name: 'Installers',
      description: 'EXE and MSI installers',
      conditions: { extensions: ['exe', 'msi'], ...pointer },
      destination: 'Installers'
    },
    {
      ...base,
      name: 'Archives',
      description: 'Zip, RAR and 7z archives',
      conditions: { extensions: ['zip', 'rar', '7z'], ...pointer },
      destination: 'Archives'
    },
    {
      ...base,
      name: 'Photos',
      description: 'Photos by year and month',
      conditions: { extensions: ['jpg', 'jpeg', 'png', 'heic'], ...pointer },
      destination: 'Photos/{year}/{monthname}'
    },
    {
      ...base,
      name: 'Videos',
      description: 'Videos by year',
      conditions: { extensions: ['mp4', 'mkv', 'mov'], ...pointer },
      destination: 'Videos/{year}'
    }
  ];
}

module.exports = {
  ValidationError,
  MONTH_NAMES,
  getCategory,
  extensionOf,
  isIgnoredName,
  normalizeExtensions,
  normalizeConditions,
  validateRuleInput,
  makeFacts,
  matchesConditions,
  replaceTokens,
  renderDestination,
  renderRename,
  sanitizeFileName,
  planDestination,
  appliesToFolder,
  findMatchingRule,
  destinationTopLevels,
  isInManagedDestination,
  makePresetRules,
  addConflictSuffix
};
