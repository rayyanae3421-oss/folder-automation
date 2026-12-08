/**
 * server.js — FolderPilot local control room.
 * Express binds only to 127.0.0.1:3000 and rejects non-localhost requests.
 */
const express = require('express');
const path = require('path');
const fs = require('fs/promises');
const { spawn } = require('child_process');

const storage = require('./src/storage');
const scope = require('./src/scope');
const rules = require('./src/rules');
const watcher = require('./src/watcher');
const demo = require('./src/demo');

const HOST = '127.0.0.1';
const DEFAULT_PORT = 3000;
const MAX_PORT = 3010;
const MAX_SCAN_FILES = 2500;
let activePort = DEFAULT_PORT;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function wrap(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

function pad(number) { return String(number).padStart(2, '0'); }

function localDateKey(value) {
  const date = value instanceof Date ? value : new Date(value);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function buildStats() {
  const log = storage.getLog();
  const folders = storage.getFolders();
  const ruleList = storage.getRules();
  const today = localDateKey(new Date());
  const categories = {
    Documents: 0,
    Images: 0,
    Videos: 0,
    Archives: 0,
    Installers: 0,
    Other: 0
  };

  let total = 0;
  let filesToday = 0;
  for (const entry of log) {
    if (entry.status !== 'success' || entry.undone) continue;
    total += 1;
    if (localDateKey(entry.timestamp) === today) filesToday += 1;
    const category = categories[entry.category] != null ? entry.category : 'Other';
    categories[category] += 1;
  }

  return {
    filesToday,
    totalOrganized: total,
    activeRules: ruleList.filter((rule) => rule.enabled !== false).length,
    foldersWatched: folders.filter((folder) => folder.enabled !== false).length,
    categories
  };
}

function publicFolder(folder) {
  return {
    id: folder.id,
    path: folder.path,
    name: path.basename(folder.path) || folder.path,
    enabled: folder.enabled !== false,
    includeSubfolders: Boolean(folder.includeSubfolders),
    isDemo: Boolean(folder.isDemo),
    addedAt: folder.addedAt
  };
}

function publicRule(rule) {
  return {
    id: rule.id,
    name: rule.name,
    description: rule.description || '',
    folderId: rule.folderId,
    enabled: rule.enabled !== false,
    conditions: rule.conditions,
    action: rule.action,
    destination: rule.destination,
    renamePattern: rule.renamePattern || '',
    demo: Boolean(rule.demo),
    preset: Boolean(rule.preset),
    createdAt: rule.createdAt
  };
}

function publicEntry(entry) {
  return {
    id: entry.id,
    timestamp: entry.timestamp,
    status: entry.status,
    action: entry.action,
    fileName: entry.fileName,
    category: entry.category,
    ruleId: entry.ruleId,
    ruleName: entry.ruleName,
    folderId: entry.folderId,
    folderName: entry.folderName,
    fromRel: entry.fromRel,
    toRel: entry.toRel,
    size: entry.size,
    reason: entry.reason || '',
    undone: Boolean(entry.undone),
    undoAt: entry.undoAt || null
  };
}

function statusPayload() {
  return {
    paused: storage.getPaused(),
    watching: watcher.watcherCount(),
    stats: buildStats()
  };
}

let sseClients = new Set();

function sseSend(res, event, data) {
  try {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  } catch (_) { /* client disconnected */ }
}

function broadcast(event, payload) {
  for (const client of sseClients) {
    sseSend(client, event, payload);
  }
}

function configureWatcherBroadcast() {
  watcher.setBroadcast((event, payload) => {
    if (event === 'log') {
      broadcast('log', { entry: publicEntry(payload.entry), stats: buildStats() });
    } else if (event === 'status') {
      broadcast('status', statusPayload());
    } else if (event === 'watcher-error') {
      broadcast('watcher-error', payload);
    }
  });
}

function checkFolderReference(folderId) {
  if (folderId === 'all') return;
  const exists = storage.getFolders().some((folder) => folder.id === folderId);
  if (!exists) throw new HttpError(400, 'That watched folder no longer exists. Choose another.');
}

function findFolder(folderId) {
  return storage.getFolders().find((folder) => folder.id === folderId) || null;
}

function findRule(ruleId) {
  return storage.getRules().find((rule) => rule.id === ruleId) || null;
}

function csvCell(value) {
  const text = String(value == null ? '' : value);
  return `"${text.replace(/"/g, '""')}"`;
}

/** Collect files from the user's approved folder. Never follows symlinks. */
async function collectRunnable(targetType, targetId) {
  const folders = storage.getFolders();
  const allRules = storage.getRules();
  const logEntries = storage.getLog();
  let selectedFolders;
  let fixedRule = null;

  if (targetType === 'folder') {
    const folder = folders.find((item) => item.id === targetId);
    if (!folder) throw new HttpError(404, 'Watched folder not found.');
    if (!folder.enabled) throw new HttpError(400, 'Turn that folder on before running rules.');
    selectedFolders = [folder];
  } else if (targetType === 'rule') {
    fixedRule = allRules.find((item) => item.id === targetId);
    if (!fixedRule) throw new HttpError(404, 'Rule not found.');
    if (fixedRule.enabled === false) throw new HttpError(400, 'Enable the rule before running it.');
    selectedFolders = folders.filter((folder) => {
      return folder.enabled !== false && rules.appliesToFolder(fixedRule, folder.id);
    });
  } else {
    throw new HttpError(400, 'Choose a folder or a rule to run.');
  }

  const targets = [];
  let skipped = 0;
  let blocked = 0;
  let errors = 0;
  let truncated = false;

  for (const folder of selectedFolders) {
    if (truncated) break;
    const root = scope.getRoot(folder);
    const destinationTops = rules.destinationTopLevels(folder.id, allRules, logEntries);

    async function walk(directory, depth) {
      if (truncated) return;
      let entries;
      try {
        entries = await fs.readdir(directory, { withFileTypes: true });
      } catch (_) {
        errors += 1;
        return;
      }

      for (const entry of entries) {
        if (targets.length >= MAX_SCAN_FILES) {
          truncated = true;
          return;
        }
        const absolute = path.join(directory, entry.name);
        const relative = path.relative(root, absolute);

        if (entry.isSymbolicLink()) {
          skipped += 1;
          continue;
        }

        if (entry.isDirectory()) {
          if (!folder.includeSubfolders) continue;
          if (rules.isIgnoredName(entry.name)) continue;
          if (depth === 0 && destinationTops.has(entry.name.toLowerCase())) continue;
          await walk(absolute, depth + 1);
          continue;
        }

        if (!entry.isFile()) continue;
        if (rules.isIgnoredName(entry.name)) continue;
        if (rules.isInManagedDestination(folder.id, relative, allRules, logEntries)) continue;

        try {
          const source = await scope.assertSourceFile(root, absolute);
          const facts = rules.makeFacts(absolute, source.stat);
          let rule = null;
          if (fixedRule) {
            if (rules.appliesToFolder(fixedRule, folder.id) && rules.matchesConditions(fixedRule.conditions, facts)) {
              rule = fixedRule;
            }
          } else {
            rule = rules.findMatchingRule(allRules, folder.id, facts);
          }
          if (!rule) continue;
          targets.push({
            folder,
            rule,
            absolute,
            relative,
            size: source.stat.size
          });
        } catch (error) {
          if (error.code === 'SCOPE_BLOCKED') blocked += 1;
          else errors += 1;
        }
      }
    }

    await walk(root, 0);
  }

  return {
    targets,
    summary: {
      folders: selectedFolders.length,
      files: targets.length,
      skipped,
      blocked,
      errors,
      truncated,
      targetType
    }
  };
}

async function buildPreview(targetType, targetId) {
  const { targets, summary } = await collectRunnable(targetType, targetId);
  const reserved = new Set();
  const rows = [];
  let destinationBlocked = 0;

  for (const target of targets) {
    try {
      const root = scope.getRoot(target.folder);
      const source = await scope.assertSourceFile(root, target.absolute);
      const facts = rules.makeFacts(target.absolute, source.stat);
      const plan = await rules.planDestination(root, target.rule, facts, target.absolute, reserved);
      rows.push({
        file: target.relative,
        fileName: path.basename(target.absolute),
        folderId: target.folder.id,
        folderName: path.basename(target.folder.path),
        ruleId: target.rule.id,
        ruleName: target.rule.name,
        action: target.rule.action,
        destination: plan.targetRelative,
        destinationFolder: path.relative(root, plan.folderAbsolute) || '.',
        category: rules.getCategory(target.absolute),
        size: source.stat.size
      });
    } catch (error) {
      destinationBlocked += 1;
    }
  }

  return {
    rows,
    summary: {
      ...summary,
      matched: rows.length,
      blocked: summary.blocked + destinationBlocked
    }
  };
}

function validateIdParam(value) {
  if (!/^[a-zA-Z0-9_-]{3,120}$/.test(String(value || ''))) {
    throw new HttpError(400, 'Invalid identifier.');
  }
  return String(value);
}

function createApp() {
  const app = express();
  app.disable('x-powered-by');

  // Only this computer, only through localhost on the active port.
  app.use((req, res, next) => {
    const host = String(req.headers.host || '').toLowerCase();
    const allowedHost = `localhost:${activePort}`;
    const allowedOrigin = `http://localhost:${activePort}`;
    const origin = String(req.headers.origin || '').toLowerCase().replace(/\/$/, '');
    if (host !== allowedHost) {
      return res.status(403).json({ error: `FolderPilot only accepts requests for ${allowedHost}.` });
    }
    if (origin && origin !== allowedOrigin) {
      return res.status(403).json({ error: 'Cross-origin requests are not allowed.' });
    }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    return next();
  });

  app.use(express.json({ limit: '256kb' }));
  app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));

  // ---------- Dashboard ----------
  app.get('/api/status', wrap(async (req, res) => {
    res.json(statusPayload());
  }));

  // Small helper: suggest the user's Downloads path (fills the input only; never auto-adds).
  app.get('/api/system/default-folder', wrap(async (req, res) => {
    const home = require('os').homedir();
    res.json({ downloads: path.join(home, 'Downloads'), home });
  }));

  app.get('/api/dashboard', wrap(async (req, res) => {
    res.json({
      stats: buildStats(),
      feed: storage.getLog().slice(0, 30).map(publicEntry),
      folders: storage.getFolders().map(publicFolder),
      rules: storage.getRules().map(publicRule)
    });
  }));

  app.post('/api/pause', wrap(async (req, res) => {
    if (typeof req.body.paused !== 'boolean') throw new HttpError(400, 'Expected paused: true or false.');
    storage.setPaused(req.body.paused);
    await watcher.refreshWatchers();
    broadcast('status', statusPayload());
    broadcast('toast', {
      status: req.body.paused ? 'warning' : 'success',
      message: req.body.paused ? 'Autopilot paused. The watcher is off.' : 'Autopilot resumed. Watching your folders.'
    });
    res.json(statusPayload());
  }));

  // ---------- Watched folders ----------
  app.get('/api/folders', wrap(async (req, res) => {
    res.json({ folders: storage.getFolders().map(publicFolder) });
  }));

  app.post('/api/folders', wrap(async (req, res) => {
    const validation = await scope.validateWatchedFolder(req.body.path);
    if (!validation.ok) throw new HttpError(400, validation.error);

    const folders = storage.getFolders();
    const duplicate = folders.some((folder) => {
      return scope.normForCompare(folder.path) === scope.normForCompare(validation.path)
        || scope.normForCompare(folder.realPath || folder.path) === scope.normForCompare(validation.realPath);
    });
    if (duplicate) throw new HttpError(409, 'That folder is already being watched.');

    const folder = {
      id: storage.id('f'),
      path: validation.path,
      realPath: validation.realPath,
      enabled: true,
      includeSubfolders: false,
      addedAt: new Date().toISOString()
    };
    folders.push(folder);
    storage.saveFolders(folders);
    await watcher.refreshWatchers();
    broadcast('folders', { folders: storage.getFolders().map(publicFolder) });
    broadcast('status', statusPayload());
    broadcast('toast', { status: 'success', message: `Watching only ${folder.path}` });
    res.status(201).json({ folder: publicFolder(folder) });
  }));

  app.patch('/api/folders/:id', wrap(async (req, res) => {
    const id = validateIdParam(req.params.id);
    const folders = storage.getFolders();
    const folder = folders.find((item) => item.id === id);
    if (!folder) throw new HttpError(404, 'Watched folder not found.');

    if (req.body.enabled != null) {
      if (typeof req.body.enabled !== 'boolean') throw new HttpError(400, 'enabled must be true or false.');
      folder.enabled = req.body.enabled;
    }
    if (req.body.includeSubfolders != null) {
      if (typeof req.body.includeSubfolders !== 'boolean') throw new HttpError(400, 'includeSubfolders must be true or false.');
      folder.includeSubfolders = req.body.includeSubfolders;
    }
    storage.saveFolders(folders);
    await watcher.refreshWatchers();
    broadcast('folders', { folders: storage.getFolders().map(publicFolder) });
    broadcast('status', statusPayload());
    res.json({ folder: publicFolder(folder) });
  }));

  app.delete('/api/folders/:id', wrap(async (req, res) => {
    const id = validateIdParam(req.params.id);
    const folders = storage.getFolders();
    const folder = folders.find((item) => item.id === id);
    if (!folder) throw new HttpError(404, 'Watched folder not found.');
    storage.saveFolders(folders.filter((item) => item.id !== id));
    await watcher.refreshWatchers();
    broadcast('folders', { folders: storage.getFolders().map(publicFolder) });
    broadcast('status', statusPayload());
    broadcast('toast', { status: 'info', message: 'Folder removed from the watch list. No files were touched.' });
    res.json({ removed: id });
  }));

  // ---------- Rules ----------
  app.get('/api/rules', wrap(async (req, res) => {
    res.json({ rules: storage.getRules().map(publicRule) });
  }));

  app.post('/api/rules', wrap(async (req, res) => {
    const normalized = rules.validateRuleInput(req.body);
    checkFolderReference(normalized.folderId);
    const ruleList = storage.getRules();
    const rule = {
      ...normalized,
      id: storage.id('r'),
      createdAt: new Date().toISOString()
    };
    ruleList.push(rule);
    storage.saveRules(ruleList);
    broadcast('rules', { rules: storage.getRules().map(publicRule) });
    broadcast('status', statusPayload());
    res.status(201).json({ rule: publicRule(rule) });
  }));

  app.put('/api/rules/:id', wrap(async (req, res) => {
    const id = validateIdParam(req.params.id);
    const normalized = rules.validateRuleInput(req.body);
    checkFolderReference(normalized.folderId);
    const ruleList = storage.getRules();
    const index = ruleList.findIndex((item) => item.id === id);
    if (index === -1) throw new HttpError(404, 'Rule not found.');
    const existing = ruleList[index];
    ruleList[index] = {
      ...existing,
      ...normalized,
      id: existing.id,
      createdAt: existing.createdAt,
      demo: existing.demo,
      preset: existing.preset
    };
    storage.saveRules(ruleList);
    broadcast('rules', { rules: storage.getRules().map(publicRule) });
    broadcast('status', statusPayload());
    res.json({ rule: publicRule(ruleList[index]) });
  }));

  app.delete('/api/rules/:id', wrap(async (req, res) => {
    const id = validateIdParam(req.params.id);
    const ruleList = storage.getRules();
    if (!ruleList.some((item) => item.id === id)) throw new HttpError(404, 'Rule not found.');
    storage.saveRules(ruleList.filter((item) => item.id !== id));
    broadcast('rules', { rules: storage.getRules().map(publicRule) });
    broadcast('status', statusPayload());
    res.json({ removed: id });
  }));

  app.post('/api/rules/reorder', wrap(async (req, res) => {
    const ids = Array.isArray(req.body.ids) ? req.body.ids : null;
    if (!ids) throw new HttpError(400, 'Expected an ids array.');
    const ruleList = storage.getRules();
    if (ids.length !== ruleList.length || new Set(ids).size !== ruleList.length) {
      throw new HttpError(400, 'The reorder list must contain every rule exactly once.');
    }
    const byId = new Map(ruleList.map((rule) => [rule.id, rule]));
    if (!ids.every((id) => byId.has(id))) throw new HttpError(400, 'One or more rules were not found.');
    storage.saveRules(ids.map((id) => byId.get(id)));
    broadcast('rules', { rules: storage.getRules().map(publicRule) });
    res.json({ rules: storage.getRules().map(publicRule) });
  }));

  app.post('/api/rules/presets', wrap(async (req, res) => {
    const folderId = String(req.body.folderId || 'all');
    checkFolderReference(folderId);
    const ruleList = storage.getRules();
    const presets = rules.makePresetRules(folderId);
    const added = [];

    for (const preset of presets) {
      const duplicate = ruleList.some((rule) => rule.name === preset.name && rule.folderId === folderId);
      if (duplicate) continue;
      const rule = {
        ...preset,
        id: storage.id('r'),
        createdAt: new Date().toISOString()
      };
      ruleList.push(rule);
      added.push(rule);
    }

    if (added.length) {
      storage.saveRules(ruleList);
      broadcast('rules', { rules: storage.getRules().map(publicRule) });
      broadcast('status', statusPayload());
    }
    res.json({ added: added.length, skipped: presets.length - added.length, rules: added.map(publicRule) });
  }));

  app.post('/api/rules/test', wrap(async (req, res) => {
    const normalized = rules.validateRuleInput(req.body.rule || req.body);
    if (normalized.folderId !== 'all') checkFolderReference(normalized.folderId);

    const sampleName = path.basename(String(req.body.sampleName || '').trim());
    if (!sampleName) throw new HttpError(400, 'Enter a sample file name.');
    const sizeMB = Math.max(0, Math.min(Number(req.body.sizeMB) || 0, 1024 * 100));
    const facts = rules.makeFacts(sampleName, { size: Math.round(sizeMB * 1024 * 1024) });
    const matches = rules.matchesConditions(normalized.conditions, facts);

    if (!matches) {
      return res.json({
        matches: false,
        message: `"${sampleName}" does not match this rule.`
      });
    }

    let folder = null;
    if (normalized.folderId !== 'all') {
      folder = findFolder(normalized.folderId);
    } else {
      const requested = req.body.folderId ? findFolder(String(req.body.folderId)) : null;
      folder = requested || storage.getFolders().find((item) => item.enabled !== false) || null;
    }

    if (!folder) {
      const relativeDir = rules.renderDestination(normalized, facts);
      const fileName = normalized.action === 'rename'
        ? rules.renderRename(normalized, facts, 1)
        : rules.sanitizeFileName(sampleName);
      return res.json({
        matches: true,
        folder: null,
        relativeDestination: path.join(relativeDir, fileName),
        message: 'Matches. Add a watched folder to see the final location.'
      });
    }

    const root = scope.getRoot(folder);
    const plan = await rules.planDestination(root, normalized, facts, path.join(root, '__sample_preview__'));
    return res.json({
      matches: true,
      folder: { id: folder.id, path: folder.path, name: path.basename(folder.path) },
      relativeDestination: plan.targetRelative,
      absoluteDestination: plan.targetAbsolute,
      message: 'Matches. A test file would go here.'
    });
  }));

  // ---------- Run now / dry run ----------
  app.post('/api/run/preview', wrap(async (req, res) => {
    const targetType = req.body.targetType === 'folder' ? 'folder' : req.body.targetType === 'rule' ? 'rule' : '';
    const targetId = validateIdParam(req.body.targetId);
    const preview = await buildPreview(targetType, targetId);
    res.json(preview);
  }));

  app.post('/api/run/execute', wrap(async (req, res) => {
    const targetType = req.body.targetType === 'folder' ? 'folder' : req.body.targetType === 'rule' ? 'rule' : '';
    const targetId = validateIdParam(req.body.targetId);
    const { targets, summary } = await collectRunnable(targetType, targetId);
    const results = [];
    const counts = { success: 0, failed: 0, blocked: 0 };
    const reserved = new Set();

    for (const target of targets) {
      const entry = await watcher.runRuleOnFile(target.folder, target.rule, target.absolute, {
        manual: true,
        fromRel: target.relative,
        reserved
      });
      if (!entry) continue;
      const pub = publicEntry(entry);
      results.push(pub);
      if (entry.status === 'success') counts.success += 1;
      else if (entry.status === 'blocked') counts.blocked += 1;
      else counts.failed += 1;
    }

    res.json({
      summary: { ...summary, ...counts, processed: results.length },
      results
    });
  }));

  // ---------- Activity log & undo ----------
  app.get('/api/log', wrap(async (req, res) => {
    res.json({ entries: storage.getLog().map(publicEntry) });
  }));

  app.get('/api/log.csv', wrap(async (req, res) => {
    const rows = [
      ['Time', 'File', 'Rule', 'From (relative)', 'To (relative)', 'Status', 'Action', 'Folder', 'Reason', 'Undone']
    ];
    for (const entry of storage.getLog()) {
      rows.push([
        entry.timestamp,
        entry.fileName,
        entry.ruleName,
        entry.fromRel,
        entry.toRel,
        entry.status,
        entry.action,
        entry.folderName,
        entry.reason || '',
        entry.undone ? 'yes' : 'no'
      ]);
    }
    const csv = '\uFEFF' + rows.map((row) => row.map(csvCell).join(',')).join('\r\n');
    const stamp = localDateKey(new Date());
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="folderpilot-log-${stamp}.csv"`);
    res.send(csv);
  }));

  app.delete('/api/log', wrap(async (req, res) => {
    storage.clearLog();
    broadcast('log-cleared', { stats: buildStats() });
    res.json({ cleared: true });
  }));

  app.post('/api/log/:id/undo', wrap(async (req, res) => {
    const id = validateIdParam(req.params.id);
    const entry = storage.getLog().find((item) => item.id === id);
    if (!entry) throw new HttpError(404, 'Log entry not found.');
    if (entry.status !== 'success') throw new HttpError(409, 'Only successful actions can be undone.');
    if (entry.undone) throw new HttpError(409, 'That action has already been undone.');
    if (entry.action === 'copy') {
      throw new HttpError(409, 'Copies cannot be undone because FolderPilot never deletes files. The original is still in place.');
    }

    const folder = findFolder(entry.folderId);
    if (!folder) {
      throw new HttpError(409, 'That folder is no longer watched. Add it again, then undo for extra safety.');
    }

    const root = scope.getRoot(folder);
    try {
      await scope.assertSourceFile(root, entry.toPath);
      await scope.assertSafeTargetPath(root, entry.fromPath);
    } catch (error) {
      if (error.code === 'SCOPE_BLOCKED') throw new HttpError(409, error.message);
      throw error;
    }

    const parent = path.dirname(entry.fromPath);
    try {
      const parentInfo = await fs.stat(parent);
      if (!parentInfo.isDirectory()) throw new Error('parent is not a directory');
    } catch (_) {
      throw new HttpError(409, 'The original folder no longer exists, so this file cannot be put back safely.');
    }

    try {
      await fs.access(entry.fromPath);
      throw new HttpError(409, 'The original location is already occupied. Nothing was changed.');
    } catch (error) {
      if (error instanceof HttpError) throw error;
      if (error.code !== 'ENOENT') {
        throw new HttpError(409, 'FolderPilot could not confirm that the original location is free.');
      }
    }

    try {
      await watcher.moveFileNoOverwrite(entry.toPath, entry.fromPath);
    } catch (error) {
      if (error.code === 'EEXIST') throw new HttpError(409, 'The original location is already occupied. Nothing was changed.');
      if (error.code === 'EACCES' || error.code === 'EPERM') {
        throw new HttpError(409, 'Windows would not allow the file to move back. It may be open in another app.');
      }
      throw new HttpError(409, watcher.shortError(error));
    }

    watcher.suppressPath(entry.fromPath);
    const updated = storage.updateLogEntry(entry.id, {
      undone: true,
      undoAt: new Date().toISOString()
    });
    const pub = publicEntry(updated);
    broadcast('undo', { entry: pub, stats: buildStats() });
    broadcast('toast', { status: 'success', message: `Undone: ${entry.fileName} is back in its original folder.` });
    res.json({ entry: pub, stats: buildStats() });
  }));

  // ---------- Demo Lab ----------
  app.post('/api/demo/create', wrap(async (req, res) => {
    const folder = await demo.ensureDemoFolder();
    await watcher.refreshWatchers();
    broadcast('folders', { folders: storage.getFolders().map(publicFolder) });
    broadcast('rules', { rules: storage.getRules().map(publicRule) });
    broadcast('status', statusPayload());
    res.json({
      folder: publicFolder(folder),
      path: demo.DEMO_PATH,
      rules: storage.getRules().filter((rule) => rule.folderId === folder.id).map(publicRule)
    });
  }));

  app.post('/api/demo/drop', wrap(async (req, res) => {
    await demo.ensureDemoFolder();
    await watcher.refreshWatchers();
    broadcast('folders', { folders: storage.getFolders().map(publicFolder) });
    broadcast('rules', { rules: storage.getRules().map(publicRule) });
    broadcast('status', statusPayload());

    const result = await demo.startDemoDrop((event) => {
      broadcast('demo-file', event);
    });
    broadcast('toast', { status: 'info', message: 'Demo files are appearing one by one. Watch the Live Feed.' });
    res.json({ scheduled: result.scheduled, path: demo.DEMO_PATH });
  }));

  app.post('/api/demo/clean', wrap(async (req, res) => {
    const result = await demo.cleanDemo();
    broadcast('demo-cleaned', { path: result.path });
    broadcast('toast', { status: 'info', message: 'Demo folder contents cleaned. Only demo-watch was touched.' });
    res.json({ cleaned: true, path: result.path });
  }));

  // ---------- Server-Sent Events ----------
  app.get('/api/events', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    res.write('retry: 2500\n\n');
    sseClients.add(res);
    sseSend(res, 'hello', statusPayload());

    const heartbeat = setInterval(() => {
      try { res.write(': keep-alive\n\n'); } catch (_) { /* ignore */ }
    }, 25000);

    req.on('close', () => {
      clearInterval(heartbeat);
      sseClients.delete(res);
    });
  });

  // ---------- Errors ----------
  app.use('/api', (req, res) => {
    res.status(404).json({ error: 'API route not found.' });
  });

  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    let status = error.status || 500;
    if (error.code === 'SCOPE_BLOCKED') status = 409;
    if (status === 500) console.error(error);
    const message = status === 500 ? 'Something went wrong on the server.' : error.message;
    res.status(status).json({ error: message });
  });

  return app;
}

function openBrowser(url) {
  // Auto-open is best-effort. A failure must never stop the server.
  if (process.env.FOLDERPILOT_NO_OPEN === '1') return;
  try {
    if (process.platform === 'win32') {
      const child = spawn(process.env.ComSpec || 'cmd.exe', ['/c', 'start', '', url], {
        detached: true,
        windowsHide: true,
        stdio: 'ignore'
      });
      child.on('error', (error) => {
        console.log(`[info] Could not open the browser automatically: ${error.message}`);
        console.log(`[info] Open this link yourself: ${url}`);
      });
      child.unref();
    } else if (process.platform === 'darwin') {
      const child = spawn('open', [url], { detached: true, stdio: 'ignore' });
      child.on('error', () => console.log(`[info] Open this link yourself: ${url}`));
      child.unref();
    } else {
      const child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
      child.on('error', () => console.log(`[info] Open this link yourself: ${url}`));
      child.unref();
    }
  } catch (error) {
    console.log(`[info] Could not open the browser automatically: ${error.message}`);
    console.log(`[info] Open this link yourself: ${url}`);
  }
}

function printBanner(url) {
  // Printed only after listen() succeeds, with the real port.
  console.log('');
  console.log('============================================');
  console.log('  FolderPilot is running!');
  console.log('  Open this link in Chrome:');
  console.log(`  ${url}`);
  console.log('  Press Ctrl + C to stop.');
  console.log('============================================');
  console.log('');
}

function listenOnPort(app, port) {
  return new Promise((resolve, reject) => {
    const server = app.listen(port, HOST);
    const onListening = () => { server.off('error', onError); resolve(server); };
    const onError = (error) => { server.off('listening', onListening); reject(error); };
    server.once('listening', onListening);
    server.once('error', onError);
  });
}

async function startServer(app) {
  // Try the default port, then fall back to the next free one.
  for (let port = DEFAULT_PORT; port <= MAX_PORT; port += 1) {
    try {
      const server = await listenOnPort(app, port);
      return { server, port };
    } catch (error) {
      if (error.code === 'EADDRINUSE') {
        const next = port + 1;
        if (next <= MAX_PORT) {
          console.log(`Port ${port} is busy. Trying ${next}...`);
          console.log('  (Tip: close the old FolderPilot terminal window, or press Ctrl + C there.)');
        }
        continue;
      }
      throw error;
    }
  }
  throw new Error(`Ports ${DEFAULT_PORT}-${MAX_PORT} are all busy. Close the old FolderPilot terminal window and try again.`);
}

async function start() {
  // Catch crashes so we never leave a half-working process behind.
  process.on('uncaughtException', (error) => {
    console.error('[error] Unexpected problem: ' + (error && error.message ? error.message : error));
    console.error('[hint]  Try stopping FolderPilot (Ctrl + C) and running "node server.js" again.');
  });
  process.on('unhandledRejection', (reason) => {
    const message = reason && reason.message ? reason.message : String(reason);
    console.error('[error] Unexpected problem: ' + message);
    console.error('[hint]  Try stopping FolderPilot (Ctrl + C) and running "node server.js" again.');
  });

  storage.init();
  configureWatcherBroadcast();
  const app = createApp();

  console.log('Starting FolderPilot...');
  const started = await startServer(app);
  const server = started.server;
  activePort = started.port;
  const url = 'http://localhost:' + activePort;

  console.log('Server started.');

  // Print the banner immediately after listen() succeeds (real port).
  printBanner(url);

  // Start the watcher without blocking startup. Empty folder list = nothing to do.
  Promise.resolve()
    .then(() => watcher.refreshWatchers())
    .then(() => {
      const count = storage.getFolders().filter((f) => f.enabled !== false).length;
      console.log('Watcher ready (' + count + ' folder' + (count === 1 ? '' : 's') + ').');
      console.log('Dashboard: ' + url);
    })
    .catch((error) => {
      console.error('[error] Watcher could not start: ' + error.message);
      console.error('[hint]  The dashboard is still running. Check your watched folders.');
    });

  // Open the browser after a short delay; failure is safe.
  setTimeout(() => openBrowser(url), 500);

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log('');
    console.log('Stopping FolderPilot' + (signal ? ' (' + signal + ')' : '') + '...');

    // Close live SSE connections so the server can exit cleanly.
    for (const client of sseClients) {
      try { client.end(); } catch (_) { /* ignore */ }
    }
    sseClients.clear();

    // Stop file watchers.
    try { await watcher.stopAll(); } catch (_) { /* ignore */ }

    // Close the HTTP server to free the port immediately.
    server.close(() => {
      console.log('FolderPilot stopped. Goodbye!');
      process.exit(0);
    });

    // Safety net: force exit if something keeps the process alive.
    setTimeout(() => {
      console.log('FolderPilot stopped. Goodbye!');
      process.exit(0);
    }, 1500).unref();
  };

  process.on('SIGINT', () => { void shutdown('Ctrl+C'); });
  process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
}

if (require.main === module) {
  start().catch((error) => {
    const message = error && error.message ? error.message : String(error);
    console.error('[error] FolderPilot could not start: ' + message);
    if (error && error.code === 'EADDRINUSE') {
      console.error('[hint]  Close the old FolderPilot terminal window, then run "node server.js" again.');
    } else {
      console.error('[hint]  Check the message above, then run "node server.js" again.');
    }
    process.exit(1);
  });
}

module.exports = { createApp, start, buildStats, publicEntry };
