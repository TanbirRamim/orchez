#!/usr/bin/env node
// Check the Node version before loading anything: the bundle needs node:sqlite (22.13+),
// and an older Node should get a sentence, not a stack trace.
const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 13)) {
  process.stderr.write(
    `error: Orchez needs Node.js 22.13 or newer, and this is ${process.version}\n` +
      'hint: Install a current Node.js from https://nodejs.org, then run the same command again\n',
  );
  process.exit(1);
}
await import('../dist/orchez.js');
