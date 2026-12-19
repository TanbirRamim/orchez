#!/usr/bin/env node
// Thin launcher: check the Node version, then run the TypeScript entry through tsx so there
// is no build step yet. The check comes first and imports nothing: on an older Node the
// entry fails while loading (node:sqlite is missing) with a stack trace instead of a reason.
const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 13)) {
  process.stderr.write(
    `error: Orchez needs Node 22.13 or newer (you have ${process.versions.node})\n` +
      'hint: install the current LTS from https://nodejs.org, or with a version manager: `nvm install 24`, `mise use node@24`\n',
  );
  process.exit(1);
}
const { register } = await import('tsx/esm/api');
register();
await import('../src/main.ts');
