import { startDaemon } from './server.ts';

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
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
