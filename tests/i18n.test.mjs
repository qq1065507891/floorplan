// The map's chrome: an English map inlines nothing, a Chinese map inlines the dictionary before the map script,
// and the dictionary covers the visible labels the viewer and its panels print.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { shopApp, run, readJson, writeJson, cleanup, SKILL } from './helpers.mjs';

const dictFile = path.join(SKILL, 'assets', 'i18n', 'zh.json');
const dictionary = () => JSON.parse(fs.readFileSync(dictFile, 'utf8'));

function builtMap(language) {
  const root = shopApp();
  const file = path.join(root, 'floorplan', 'architecture.json');
  const arch = readJson(file);
  arch.project.language = language;
  writeJson(file, arch);
  run('scan.mjs', root);
  run('build.mjs', root, '--no-claude-md', '--agent', 'claude');
  return root;
}

const html = (root) => fs.readFileSync(path.join(root, 'floorplan', 'index.html'), 'utf8');

test('an English map inlines no dictionary', () => {
  const root = builtMap('en');
  try {
    const page = html(root);
    assert.match(page, /window\.FLOORPLAN_I18N = null;/);
    assert.doesNotMatch(page, /__I18N__/);
  } finally { cleanup(root); }
});

test('a Chinese map inlines the dictionary before the map script', () => {
  const root = builtMap('zh');
  try {
    const page = html(root);
    assert.match(page, /window\.FLOORPLAN_I18N = \{/);
    assert.ok(page.indexOf('window.FLOORPLAN_I18N') < page.indexOf('const G = window.FLOORPLAN;'), 'dictionary comes before the map script');
    assert.match(page, /data-i18n-title="Zoom in \(\+\)"/);
    assert.match(page, /放大/);
    assert.doesNotMatch(page, /__I18N__/);
  } finally { cleanup(root); }
});

test('the dictionary covers the chrome and is all non-empty Chinese', () => {
  const dict = dictionary();
  const entries = Object.entries(dict);
  assert.ok(entries.length >= 80, `expected at least 80 entries, got ${entries.length}`);
  for (const [key, value] of entries) {
    assert.equal(typeof value, 'string', `value for ${JSON.stringify(key)}`);
    assert.ok(value.trim().length > 0, `empty translation for ${JSON.stringify(key)}`);
  }
  // the chrome the viewer prints itself
  for (const key of ['Zoom in (+)', 'Ask anything about this codebase…', 'Laying out…', 'Search files, routes, modules', 'Flows']) {
    assert.ok(dictionary()[key], `missing ${JSON.stringify(key)}`);
  }
  // the panels the map ships
  for (const key of ['Recent work', 'Health check', 'Start here', 'Export a copy', 'Show technical detail']) {
    assert.ok(dictionary()[key], `missing ${JSON.stringify(key)}`);
  }
});

test('a Chinese map translates text the panels add later, not only the static markup', () => {
  const root = builtMap('zh');
  try {
    const page = html(root);
    assert.match(page, /function translateInto\(/, 'the page has the in-place translator');
    assert.match(page, /new MutationObserver\(/, 'new nodes are translated as they appear');
    assert.match(page, /startTranslation\(\);/, 'translation starts with the page');
  } finally { cleanup(root); }
});
