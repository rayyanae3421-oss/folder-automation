/**
 * demo.js — A safe, self-contained presentation playground.
 * The demo folder lives inside the project and is the only place where
 * FolderPilot's demo cleanup removes generated test files.
 */
const fs = require('fs/promises');
const path = require('path');

const storage = require('./storage');
const rules = require('./rules');
const scope = require('./scope');

const PROJECT_ROOT = path.join(__dirname, '..');
const DEMO_PATH = path.join(PROJECT_ROOT, 'demo-watch');

const DEMO_FILES = [
  'invoice_001.pdf',
  'Screenshot_2026-12-05.png',
  'setup_installer.exe',
  'holiday_photo.jpg',
  'notes.zip',
  'movie_clip.mp4'
];

async function ensureDemoFolder() {
  await fs.mkdir(DEMO_PATH, { recursive: true });
  const validation = await scope.validateWatchedFolder(DEMO_PATH);
  if (!validation.ok) throw new Error(validation.error);

  const folders = storage.getFolders();
  let folder = folders.find((item) => {
    return scope.normForCompare(item.path) === scope.normForCompare(DEMO_PATH)
      || scope.normForCompare(item.realPath || item.path) === scope.normForCompare(validation.realPath);
  });

  if (!folder) {
    folder = {
      id: storage.id('f'),
      path: validation.path,
      realPath: validation.realPath,
      enabled: true,
      includeSubfolders: false,
      isDemo: true,
      addedAt: new Date().toISOString()
    };
    folders.push(folder);
  } else {
    folder.enabled = true;
    folder.realPath = validation.realPath;
    folder.isDemo = true;
  }
  storage.saveFolders(folders);

  // Add the six presentation rules once. Existing demo rules are left alone.
  const allRules = storage.getRules();
  const hasDemoRules = allRules.some((rule) => rule.demo === true && rule.folderId === folder.id);
  if (!hasDemoRules) {
    const presets = rules.makePresetRules(folder.id).map((rule) => ({
      ...rule,
      id: storage.id('r'),
      demo: true,
      name: `Demo: ${rule.name}`,
      createdAt: new Date().toISOString()
    }));
    storage.saveRules([...allRules, ...presets]);
  }

  return folder;
}

async function uniqueDemoPath(fileName) {
  const ext = path.extname(fileName);
  const base = path.basename(fileName, ext);
  for (let counter = 0; counter < 100; counter += 1) {
    const name = counter === 0 ? fileName : `${base} (${counter})${ext}`;
    const target = path.join(DEMO_PATH, name);
    try {
      await fs.lstat(target);
    } catch (error) {
      if (error.code === 'ENOENT') return target;
      throw error;
    }
  }
  throw new Error('Could not find a free demo file name.');
}

/**
 * Create the demo files one at a time, one second apart, so the audience can
 * watch each chokidar trigger arrive. The API returns before the sequence ends.
 */
async function startDemoDrop(onEvent = () => {}) {
  const folder = await ensureDemoFolder();
  const created = [];
  let index = 0;

  const tick = async () => {
    if (index >= DEMO_FILES.length) {
      onEvent({ type: 'done', created });
      return;
    }
    const originalName = DEMO_FILES[index];
    index += 1;
    try {
      const target = await uniqueDemoPath(originalName);
      await fs.writeFile(
        target,
        `FolderPilot safe demo file\nCreated: ${new Date().toISOString()}\nNo real documents are used.\n`,
        { flag: 'wx', encoding: 'utf8' }
      );
      const rel = path.relative(DEMO_PATH, target);
      created.push(rel);
      onEvent({ type: 'created', name: path.basename(target), relativePath: rel, number: created.length, total: DEMO_FILES.length });
    } catch (error) {
      onEvent({ type: 'error', message: error.message });
    }

    setTimeout(() => {
      tick().catch((error) => onEvent({ type: 'error', message: error.message }));
    }, 1000);
  };

  // A short delay lets the watcher finish its initial scan first.
  setTimeout(() => {
    tick().catch((error) => onEvent({ type: 'error', message: error.message }));
  }, 700);
  return { scheduled: DEMO_FILES.length, folder };
}

async function removeContents(directory) {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    const target = path.join(directory, entry.name);
    if (!scope.isInside(DEMO_PATH, target)) continue; // defensive; should always hold

    let info;
    try {
      info = await fs.lstat(target);
    } catch (_) {
      continue;
    }

    if (info.isSymbolicLink()) {
      // Remove the link itself; never follow it outside the demo folder.
      await fs.unlink(target);
    } else if (info.isDirectory()) {
      await removeContents(target);
      try { await fs.rmdir(target); } catch (_) { /* leave if not empty */ }
    } else {
      await fs.unlink(target);
    }
  }
}

/** Empty demo-watch only. The folder itself stays watched and ready. */
async function cleanDemo() {
  await fs.mkdir(DEMO_PATH, { recursive: true });
  const demoReal = await fs.realpath(DEMO_PATH);
  if (!scope.isInside(PROJECT_ROOT, demoReal)) {
    throw new Error('Demo cleanup refused: demo-watch resolves outside the project.');
  }
  await removeContents(DEMO_PATH);
  return { path: DEMO_PATH };
}

function demoPath() {
  return DEMO_PATH;
}

module.exports = {
  DEMO_PATH,
  DEMO_FILES,
  PROJECT_ROOT,
  ensureDemoFolder,
  startDemoDrop,
  cleanDemo,
  demoPath
};
