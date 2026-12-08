/**
 * scope.js — FolderPilot's safety layer.
 *
 * Every add-folder request, automation action and undo goes through this file.
 * The guard checks both the written path and its *real* path (after following
 * junctions/symlinks), so a path can never sneak outside the chosen folder.
 */
const fs = require('fs/promises');
const { constants } = require('fs');
const path = require('path');
const os = require('os');

class ScopeError extends Error {
  constructor(reason) {
    super(`blocked by scope guard: ${reason}`);
    this.name = 'ScopeError';
    this.code = 'SCOPE_BLOCKED';
    this.reason = reason;
  }
}

function blocked(reason) {
  throw new ScopeError(reason);
}

function stripQuotes(value) {
  let text = String(value || '').trim();
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    text = text.slice(1, -1).trim();
  }
  return text;
}

function normForCompare(value) {
  let text = path.resolve(String(value || '')).toLowerCase();
  // Keep a drive root's trailing separator, but drop it elsewhere.
  if (text.length > 3 && /[\\/]$/.test(text)) text = text.replace(/[\\/]+$/, '');
  return text;
}

function isInside(root, candidate) {
  if (!root || !candidate) return false;
  const rootNorm = normForCompare(root);
  const candidateNorm = normForCompare(candidate);
  if (rootNorm === candidateNorm) return true;
  const prefix = rootNorm.endsWith(path.sep) ? rootNorm : rootNorm + path.sep;
  return candidateNorm.startsWith(prefix);
}

/** Returns true for drive roots and the exact Windows locations we protect. */
function isProtectedPath(candidate) {
  if (!candidate) return false;
  const resolved = path.resolve(candidate);
  const normalized = normForCompare(resolved);

  // Any drive root, e.g. C:\, D:\.
  if (path.parse(resolved).root.toLowerCase() === normalized) return true;

  const home = os.homedir();
  const systemRoot = process.env.SystemRoot || process.env.WINDIR || (process.platform === 'win32' ? 'C:\\Windows' : '/etc');
  const programFiles = process.env.ProgramFiles || (process.platform === 'win32' ? 'C:\\Program Files' : '/usr');
  const programFilesX86 = process.env['ProgramFiles(x86)'] || (process.platform === 'win32' ? 'C:\\Program Files (x86)' : '/usr');
  const programData = process.env.ProgramData || (process.platform === 'win32' ? 'C:\\ProgramData' : '/var');

  const exactProtected = [
    systemRoot,
    programFiles,
    programFilesX86,
    programData,
    home,
    path.join(home, 'Desktop'),
    path.join(home, 'Documents'),
    path.join(home, 'AppData')
  ];

  return exactProtected.some((entry) => entry && normForCompare(entry) === normalized);
}

/** Reject relative/drive-relative/UNC destination strings before touching disk. */
function assertRelativeDestination(relativeDestination) {
  let rel = String(relativeDestination == null ? '' : relativeDestination).trim();
  if (!rel) blocked('destination is required');
  if (rel.includes('\0')) blocked('destination contains a null byte');

  // Absolute paths, drive paths and network shares.
  if (rel.startsWith('\\\\') || rel.startsWith('//')) blocked('network (UNC) destinations are not allowed');
  if (/^[a-zA-Z]:/.test(rel)) blocked('absolute or drive destinations are not allowed');
  if (path.isAbsolute(rel) || path.win32.isAbsolute(rel)) blocked('absolute destinations are not allowed');

  const segments = rel.split(/[\\/]+/);
  if (segments.some((segment) => segment === '..')) {
    blocked('destination may not contain ".."');
  }
  if (rel.includes(':')) blocked('destinations may not contain a drive or stream colon');

  const cleanSegments = segments.filter((segment) => segment && segment !== '.');
  if (cleanSegments.length === 0) blocked('destination must be a folder inside the watched folder');
  return cleanSegments.join(path.sep);
}

/** Lexical containment check. Callers still need the async realpath check. */
function resolveInside(root, relativeOrAbsolute) {
  const target = path.resolve(root, relativeOrAbsolute);
  if (!isInside(root, target)) blocked('the path resolves outside the watched folder');
  return target;
}

async function nearestExisting(candidate) {
  let current = path.resolve(candidate);
  for (let i = 0; i < 100; i += 1) {
    try {
      const real = await fs.realpath(current);
      return { path: current, real };
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const parent = path.dirname(current);
      if (parent === current) throw error;
      current = parent;
    }
  }
  blocked('could not verify the destination path');
  return null;
}

/**
 * Checks a destination directory that may not exist yet.
 * The nearest existing ancestor is resolved with fs.realpath; if that ancestor
 * is outside the watched folder, the whole destination is refused.
 */
async function assertSafeDestinationDir(rootReal, relativeDestination) {
  const rel = assertRelativeDestination(relativeDestination);
  const target = resolveInside(rootReal, rel);
  const nearest = await nearestExisting(target);
  if (!isInside(rootReal, nearest.real)) {
    blocked('a junction or symlink points outside the watched folder');
  }
  return { relative: rel, absolute: target };
}

/**
 * Guard a target path whose parent folder should already exist (used by Undo).
 * It allows the watched-folder root itself as the original location.
 */
async function assertSafeTargetPath(rootReal, absolutePath) {
  const target = path.resolve(absolutePath);
  if (!isInside(rootReal, target)) blocked('the undo target is outside the watched folder');
  const parent = path.dirname(target);
  const nearest = await nearestExisting(parent);
  if (!isInside(rootReal, nearest.real)) {
    blocked('a junction or symlink points outside the watched folder');
  }
  return target;
}

/** Check an existing source file. Symlinks are refused for extra safety. */async function assertSourceFile(rootReal, filePath) {
  const target = path.resolve(filePath);
  if (!isInside(rootReal, target)) blocked('the source file is outside the watched folder');

  let info;
  try {
    info = await fs.lstat(target);
  } catch (error) {
    if (error.code === 'ENOENT') blocked('the source file no longer exists');
    throw error;
  }
  if (info.isSymbolicLink()) blocked('symlinks and junctions are not processed');
  if (!info.isFile()) blocked('the source is not a regular file');

  const real = await fs.realpath(target);
  if (!isInside(rootReal, real)) blocked('the source resolves outside the watched folder');
  return { absolute: target, real, stat: info };
}

/**
 * Checks a destination file path. If it already exists, its real path must also
 * stay inside the watched folder. Normally callers choose a conflict-free name.
 */
async function assertDestinationFile(rootReal, filePath) {
  const target = path.resolve(filePath);
  if (!isInside(rootReal, target)) blocked('the destination file is outside the watched folder');
  try {
    const info = await fs.lstat(target);
    if (info.isSymbolicLink()) blocked('destination is an existing symlink');
    const real = await fs.realpath(target);
    if (!isInside(rootReal, real)) blocked('the destination resolves outside the watched folder');
  } catch (error) {
    if (error.code === 'SCOPE_BLOCKED') throw error;
    if (error.code !== 'ENOENT') throw error;
  }
  return target;
}

/** Validate a watched-folder request. Returns the canonical real path. */
async function validateWatchedFolder(input) {
  const text = stripQuotes(input);
  if (!text) return { ok: false, error: 'Please type the full path of a folder.' };
  if (text.includes('\0')) return { ok: false, error: 'That path is not valid.' };
  if (text.startsWith('\\\\') || text.startsWith('//')) {
    return { ok: false, error: 'Network (UNC) folders cannot be watched.' };
  }
  if (/^[a-zA-Z]:(?![\\/])/.test(text) || !path.isAbsolute(text)) {
    return { ok: false, error: 'Please type a full absolute path, for example C:\\Users\\You\\Downloads.' };
  }

  const resolved = path.resolve(text);
  if (isProtectedPath(resolved)) {
    return { ok: false, error: 'That protected location cannot be watched. Choose a normal sub-folder instead.' };
  }

  let info;
  try {
    info = await fs.stat(resolved);
  } catch (error) {
    if (error.code === 'ENOENT') return { ok: false, error: 'That folder does not exist.' };
    if (error.code === 'EACCES' || error.code === 'EPERM') return { ok: false, error: 'Windows would not let FolderPilot open that folder.' };
    return { ok: false, error: `Could not open that folder: ${error.message}` };
  }
  if (!info.isDirectory()) return { ok: false, error: 'That path is a file, not a folder.' };

  let real;
  try {
    real = await fs.realpath(resolved);
    await fs.access(real, constants.R_OK);
  } catch (error) {
    return { ok: false, error: 'Windows would not let FolderPilot read that folder.' };
  }

  if (isProtectedPath(real)) {
    return { ok: false, error: 'That protected location cannot be watched. Choose a normal sub-folder instead.' };
  }

  return { ok: true, path: resolved, realPath: real };
}

function relativeToRoot(root, absolutePath) {
  const rel = path.relative(root, absolutePath);
  return rel || '.';
}

function getRoot(folder) {
  return folder.realPath || path.resolve(folder.path);
}

module.exports = {
  ScopeError,
  blocked,
  isInside,
  isProtectedPath,
  assertRelativeDestination,
  resolveInside,
  assertSafeDestinationDir,
  assertSourceFile,
  assertDestinationFile,
  assertSafeTargetPath,
  validateWatchedFolder,
  relativeToRoot,
  getRoot,
  normForCompare,
  stripQuotes
};
