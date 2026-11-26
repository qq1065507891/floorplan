// The map's language: English unless architecture.json asks for Chinese. The page's <html lang>, its title,
// and the plain-language check all follow project.language; anything else fails the build by name.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { shopApp, run, readJson, writeJson, readGraph, cleanup } from './helpers.mjs';

/** A sample project whose map is built with `language` in project.language (undefined leaves it out). */
function builtMap(language) {
  const root = shopApp();
  const file = path.join(root, 'floorplan', 'architecture.json');
  const arch = readJson(file);
  if (language !== undefined) arch.project.language = language;
  writeJson(file, arch);
  run('scan.mjs', root);
  run('build.mjs', root, '--no-claude-md', '--agent', 'claude');
  return root;
}

const html = (root) => fs.readFileSync(path.join(root, 'floorplan', 'index.html'), 'utf8');

test('a map is English unless it says otherwise', () => {
  const root = builtMap(undefined);
  try {
    const graph = readGraph(root);
    assert.equal(graph.meta.language, 'en');
    assert.match(html(root), /<html lang="en">/);
    assert.match(html(root), /<title>Shop map<\/title>/);
  } finally { cleanup(root); }
});

test('a Chinese map says so: html lang, the title, and the graph', () => {
  const root = builtMap('zh');
  try {
    const graph = readGraph(root);
    assert.equal(graph.meta.language, 'zh');
    assert.match(html(root), /<html lang="zh">/);
    assert.match(html(root), /<title>Shop 地图<\/title>/);
  } finally { cleanup(root); }
});

test('a language the map does not have fails the build, naming the field', () => {
  const root = shopApp();
  try {
    const file = path.join(root, 'floorplan', 'architecture.json');
    const arch = readJson(file);
    arch.project.language = 'fr';
    writeJson(file, arch);
    run('scan.mjs', root);
    assert.throws(() => run('build.mjs', root, '--no-claude-md', '--agent', 'claude'), (e) => {
      const text = `${e.stdout || ''}${e.stderr || ''}${e.message || ''}`;
      assert.match(text, /project\.language/);
      assert.match(text, /en/);
      assert.match(text, /zh/);
      return true;
    });
  } finally { cleanup(root); }
});

test('a Chinese map also sets the browser tab title in Chinese once the page runs', () => {
  const root = builtMap('zh');
  try {
    const page = html(root);
    assert.ok(page.includes("document.title = revealHidden(G.meta?.language === 'zh' ? `${G.project.name} 地图` : `${G.project.name} map`);"),
      'the runtime title follows the map language');
  } finally { cleanup(root); }
});
