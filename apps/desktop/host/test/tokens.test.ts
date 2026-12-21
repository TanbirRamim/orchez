import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// The app's own pages (starting, setup check, settings) use a copy of the web app's tokens,
// so they look like the same product. A token changed in one place only fails here.
const body = (url: URL) => readFileSync(url, 'utf8').replace(/^\/\*[\s\S]*?\*\/\s*/, '');

test("the desktop pages' design tokens are the web app's", () => {
  const desktop = body(new URL('../../ui/src/tokens.css', import.meta.url));
  const web = body(new URL('../../../web/src/styles/tokens.css', import.meta.url));
  assert.ok(web.includes('--font:'), 'the web tokens were read');
  assert.equal(desktop, web, 'copy apps/web/src/styles/tokens.css to apps/desktop/ui/src/tokens.css (keep its header)');
});
