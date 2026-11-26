// The skill tells the agent how to write a Chinese map: SKILL.md, workflow.json's unattended job prompts, and
// the writing guide all name project.language and the Chinese-writing rules.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { SKILL } from './helpers.mjs';

const read = (rel) => fs.readFileSync(path.join(SKILL, rel), 'utf8');

test('SKILL.md names project.language and points at the Chinese writing section', () => {
  const skill = read('SKILL.md');
  assert.match(skill, /project\.language/);
  assert.match(skill, /Writing in Chinese/);
});

test('the unattended jobs name project.language too', () => {
  const wf = JSON.parse(read('workflow.json'));
  assert.match(JSON.stringify(wf.jobs.architecture), /project\.language/);
  assert.match(JSON.stringify(wf.jobs.descriptions), /project\.language/);
  assert.match(JSON.stringify(wf.jobs.update_architecture), /project\.language/);
});

test('the writing guide has a Chinese section with concrete rules', () => {
  const guide = read('references/writing-descriptions.md');
  assert.match(guide, /^## Writing in Chinese$/m);
  const section = guide.slice(guide.indexOf('## Writing in Chinese'));
  assert.ok((section.match(/^- /gm) || []).length >= 3, 'at least three rules');
  assert.match(section, /Simplified Chinese/);
});
