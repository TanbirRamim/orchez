import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tildify } from '../src/ui.ts';

test('tildify shortens Windows paths under the home folder too', () => {
  assert.equal(tildify('C:\\Users\\t\\.orchez\\runs', 'C:\\Users\\t', '\\'), '~\\.orchez\\runs');
  assert.equal(tildify('C:\\Users\\t', 'C:\\Users\\t', '\\'), '~');
  assert.equal(tildify('C:\\Users\\tom\\x', 'C:\\Users\\t', '\\'), 'C:\\Users\\tom\\x');
  assert.equal(tildify('/home/u/.orchez', '/home/u', '/'), '~/.orchez');
  assert.equal(tildify('/home/user2/x', '/home/u', '/'), '/home/user2/x');
});
