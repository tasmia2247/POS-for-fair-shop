// Clean start/stop helpers for the project-local PostgreSQL binaries.
// A forced kill can orphan PostgreSQL worker processes on Windows, so the server is
// always shut down through pg_ctl ("fast" mode: disconnect clients, flush, exit).
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

async function pgCtl() {
  const platform = { win32: 'windows', darwin: 'darwin', linux: 'linux' }[process.platform] ?? process.platform;
  const pkg = await import(`@embedded-postgres/${platform}-${process.arch}`);
  return pkg.pg_ctl;
}

/** True when a server is (or was last) running from this data directory. */
export const hasPidFile = (dataDir) => existsSync(join(dataDir, 'postmaster.pid'));

/** Stops the server that owns `dataDir`, waiting until it has fully exited. Safe if none is running. */
export async function stopCluster(dataDir) {
  if (!hasPidFile(dataDir)) return false;
  try {
    await run(await pgCtl(), ['stop', '-D', dataDir, '-m', 'fast', '-w', '-t', '30'], { windowsHide: true });
    return true;
  } catch {
    // Not running any more (stale pid file) — nothing to stop.
    return false;
  }
}
