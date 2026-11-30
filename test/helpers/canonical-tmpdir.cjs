'use strict';

// Preloaded by `npm test` (node --require). macOS only.
//
// os.tmpdir() on macOS is /var/folders/..., and /var is a symlink to
// /private/var. RelayBridge's security checks deliberately reject symlinked
// launch-path ancestors and compare canonical paths, so fixtures built under
// the symlinked spelling fail for reasons unrelated to the behavior under test.
// Point the test runner — and every test process it spawns, which inherit this
// environment — at the real location. Linux and Windows are left untouched.
if (process.platform === 'darwin') {
  const fs = require('node:fs');
  const os = require('node:os');
  try {
    const real = fs.realpathSync(os.tmpdir());
    if (real !== os.tmpdir()) process.env.TMPDIR = real;
  } catch { /* leave TMPDIR as it is */ }
}
