/**
 * selftest.js — tries to break FolderPilot's scope guard.
 * Run with: npm run selftest
 */
const fs = require('fs/promises');
const path = require('path');
const scope = require('../src/scope');

const results = [];
const sandbox = path.join(__dirname, `.selftest-${process.pid}`);

function pass(name, detail = '') {
  results.push({ name, ok: true, detail });
  console.log(`PASS  ${name}${detail ? ` — ${detail}` : ''}`);
}

function fail(name, reason) {
  results.push({ name, ok: false, reason });
  console.log(`FAIL  ${name} — ${reason}`);
}

async function expectBlocked(name, action) {
  try {
    await action();
    fail(name, 'the action was allowed, but it should have been blocked');
  } catch (error) {
    if (error.code === 'SCOPE_BLOCKED') pass(name, error.reason || 'blocked');
    else fail(name, `wrong error: ${error.message}`);
  }
}

async function expectAllowed(name, action) {
  try {
    const value = await action();
    pass(name, value || 'allowed');
  } catch (error) {
    fail(name, `unexpectedly blocked: ${error.message}`);
  }
}

async function main() {
  console.log('FolderPilot scope-guard self-test');
  console.log('================================');

  const allowed = path.join(sandbox, 'allowed');
  const outside = path.join(sandbox, 'outside');
  const junction = path.join(allowed, 'escape');
  const outsideFile = path.join(outside, 'private-outside.txt');

  await fs.mkdir(allowed, { recursive: true });
  await fs.mkdir(outside, { recursive: true });
  await fs.writeFile(path.join(allowed, 'inside.txt'), 'inside test file', 'utf8');
  await fs.writeFile(outsideFile, 'outside test file', 'utf8');

  const allowedReal = await fs.realpath(allowed);
  const outsideReal = await fs.realpath(outside);

  // 1. Relative destination with ".."
  await expectBlocked('Destination contains ".."', () => {
    return scope.assertSafeDestinationDir(allowedReal, '..\\outside');
  });

  // 2. Absolute destination
  await expectBlocked('Destination is absolute', () => {
    return scope.assertSafeDestinationDir(allowedReal, path.join(outsideReal, 'escaped.txt'));
  });

  // 3. A junction/symlink that points outside the allowed folder.
  let junctionMade = false;
  try {
    await fs.symlink(outsideReal, junction, 'junction');
    junctionMade = true;
    await expectBlocked('Source through junction outside is refused', () => {
      return scope.assertSourceFile(allowedReal, path.join(junction, 'private-outside.txt'));
    });
  } catch (error) {
    fail('Symlink/junction outside is refused', `could not create junction: ${error.message}`);
  }

  if (junctionMade) {
    await expectBlocked('Destination through junction outside is refused', () => {
      return scope.assertSafeDestinationDir(allowedReal, 'escape\\new-folder');
    });
  }

  // 4. Protected location (drive root and the real Windows folder).
  const driveRoot = path.parse(process.env.SystemRoot || process.cwd()).root;
  const protectedCheck = await scope.validateWatchedFolder(driveRoot);
  if (!protectedCheck.ok) pass('Protected drive root is refused', protectedCheck.error);
  else fail('Protected drive root is refused', 'the drive root was accepted');

  const windowsDir = process.env.SystemRoot || process.env.WINDIR;
  if (windowsDir) {
    const windowsCheck = await scope.validateWatchedFolder(windowsDir);
    if (!windowsCheck.ok) pass('Protected Windows folder is refused', windowsCheck.error);
    else fail('Protected Windows folder is refused', 'C:\\Windows was accepted');
  }

  // 5. A file that really lives outside the allowed folder.
  await expectBlocked('File outside allowed folder is refused', () => {
    return scope.assertSourceFile(allowedReal, outsideFile);
  });

  // Extra: UNC destination and a valid safe destination.
  await expectBlocked('UNC destination is refused', () => {
    return scope.assertSafeDestinationDir(allowedReal, '\\\\server\\share\\file.txt');
  });

  await expectAllowed('A normal relative destination is allowed', async () => {
    const target = await scope.assertSafeDestinationDir(allowedReal, 'Bills\\2026');
    return target.relative;
  });

  console.log('================================');
  const failed = results.filter((result) => !result.ok);
  if (failed.length) {
    console.log(`${failed.length} test(s) FAILED.`);
    process.exitCode = 1;
  } else {
    console.log(`All ${results.length} scope-guard tests PASSED.`);
  }
}

main()
  .catch((error) => {
    console.error(`Self-test crashed: ${error.stack || error.message}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    try {
      if (junction) {
        try { await fs.unlink(junction); } catch (_) { /* not created */ }
      }
      await fs.rm(sandbox, { recursive: true, force: true });
    } catch (_) { /* cleanup is best effort */ }
  });
