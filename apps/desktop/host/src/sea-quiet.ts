// A single executable warns once that its require() only loads built-in modules. Bundled
// libraries probe optional dependencies with require() inside try/catch, which trips that
// warning although nothing is wrong. Node prints warnings from its own 'warning' listener,
// so replace that listener with one that prints everything except this one warning.
const SEA_REQUIRE = 'single-executable applications only supports loading built-in modules';
process.removeAllListeners('warning');
process.on('warning', (w) => {
  if (w.message.includes(SEA_REQUIRE)) return;
  process.stderr.write(`${w.name}: ${w.message}\n`);
});
