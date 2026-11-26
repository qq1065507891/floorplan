// The docs say how a DSH answer travels: through DSH's current model, and where that model runs. A statement
// like "nothing leaves the machine" would be false, so these tests keep the three paths described honestly.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { REPO } from './helpers.mjs';

const read = (p) => fs.readFileSync(path.join(REPO, p), 'utf8');

test('the skill, the README and the two privacy pages describe the DSH answer path', () => {
  const skill = read('skills/floorplan/SKILL.md');
  assert.match(skill, /floorplan-ask/);
  assert.match(skill, /whichever model provider your DSH setup uses/);
  const readme = read('README.md');
  assert.match(readme, /DSH Desktop/);
  assert.match(readme, /DSH's current model/);
  const privacy = read('docs/privacy-and-security.md');
  assert.match(privacy, /Asking questions \(DSH\)/);
  assert.match(privacy, /no source files/);
  const safe = read('docs/is-it-safe.md');
  assert.match(safe, /DSH's current model/);
});
