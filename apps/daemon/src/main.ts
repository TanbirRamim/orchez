// The Node check comes before the server is loaded: on an older Node, loading it fails on
// node:sqlite with a stack trace instead of a reason. (`orchez serve` checks the same way.)
const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 13)) {
  process.stderr.write(`error: Orchez needs Node 22.13 or newer (you have ${process.versions.node})\nhint: install the current LTS from https://nodejs.org\n`);
  process.exit(1);
}
const { startDaemon } = await import('./server.ts');

const allowShell = process.argv.includes('--allow-shell');
const daemon = await startDaemon({ allowShell }).catch((err: NodeJS.ErrnoException) => {
  if (err.code === 'EADDRINUSE') {
    process.stderr.write('Port is busy: Orchez (or something else) is already running. Set ORCHEZ_PORT to use another port.\n');
  } else {
    process.stderr.write(`${err.message}\n`);
  }
  process.exit(1);
});

let closing = false;
const shutdown = async () => {
  if (closing) process.exit(1);
  closing = true;
  process.stdout.write('Shutting down. Running teams will resume next time Orchez starts.\n');
  await daemon.close();
  process.exit(0);
};
// SIGINT/SIGTERM, SIGBREAK on Windows (which never sends SIGTERM), or a `shutdown` IPC message.
const { onShutdown } = await import('@orchez/core');
onShutdown(shutdown);
