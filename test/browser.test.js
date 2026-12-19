const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

test('settings place repository controls above the library sections', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'assets', 'browser.html'), 'utf8');
  const settings = html.slice(html.indexOf('<section id="settings"'));
  assert.match(settings, /<h3>Repository<\/h3>[\s\S]*id="syncLibrary"[\s\S]*id="libraryEdits"[\s\S]*<summary>Skills<\/summary>[\s\S]*<summary>Workspace instructions<\/summary>/);
});

test('opening Git import starts with empty fields and no previous discovery', () => {
  const elements = new Map();
  function makeElement() {
    return {
      value: '', hidden: false, dataset: {}, textContent: '', listeners: {}, children: [],
      classList: { contains: () => false },
      addEventListener(type, handler) { this.listeners[type] = handler; },
      setAttribute() {}, focus() {},
      replaceChildren(...children) { this.children = children; },
      append(...children) { this.children.push(...children); }
    };
  }
  function element(id) {
    if (!elements.has(id)) elements.set(id, makeElement());
    return elements.get(id);
  }
  element('remoteImport').hidden = true;
  const listeners = {};
  const document = {
    getElementById: element,
    querySelectorAll: () => [],
    querySelector: selector => selector === '.toolbar' ? element('toolbar') : null,
    createElement: makeElement,
    addEventListener() {}
  };
  const window = { addEventListener: (type, handler) => { listeners[type] = handler; } };
  const messages = [];
  const vscode = { getState: () => ({ url: 'https://old.example/repo', ref: 'old' }), postMessage: message => messages.push(message) };
  const script = fs.readFileSync(path.join(__dirname, '..', 'assets', 'browser.js'), 'utf8');
  vm.runInNewContext(script, { document, window, acquireVsCodeApi: () => vscode, clearTimeout, setTimeout });

  assert.equal(element('sourceUrl').value, '');
  element('showUrlImport').listeners.click();
  element('sourceUrl').value = 'https://example.com/previous';
  element('sourceRef').value = 'old-branch';
  element('discovery').hidden = false;
  element('showUrlImport').listeners.click();
  element('showUrlImport').listeners.click();
  assert.equal(element('sourceUrl').value, '');
  assert.equal(element('sourceRef').value, '');
  assert.equal(element('discovery').hidden, true);

  element('sourceUrl').value = 'https://example.com/another';
  element('sourceRef').value = 'another-branch';
  element('discovery').hidden = false;
  listeners.message({ data: { type: 'state', state: {
    importRequest: 1, trusted: true, configured: true, workspace: 'workspace',
    workspaces: [], targets: [], skills: [], enabled: [], directory: 'skills', library: 'library'
  } } });
  assert.equal(Boolean(element('disconnectLibrary').hidden), false);
  assert.equal(element('sourceUrl').value, '');
  assert.equal(element('sourceRef').value, '');
  assert.equal(element('discovery').hidden, true);

  listeners.message({ data: { type: 'state', state: {
    importRequest: 1, trusted: true, configured: true, workspace: 'workspace',
    workspaces: [], targets: [], enabled: [], directory: 'skills', library: 'library',
    skills: [{ id: 'example', name: 'example', enabled: true, missingFiles: true, files: ['SKILL.md'] }],
    instructions: [{ id: 'instruction', name: '.github/copilot-instructions.md', destination: '.github/copilot-instructions.md', applicable: true }]
  } } });
  const row = element('skills').children[0];
  assert.equal(row.children[1].textContent, 'Installed · files missing');
  assert.ok(row.children[3].children.some(button => button.textContent === 'Repair installation'));
  const instruction = element('workspaceInstructions').children[0];
  assert.equal(instruction.children[0].textContent, '.github/copilot-instructions.md');
  assert.equal(instruction.children[2].children[0].textContent, 'Add to workspace');
  listeners.message({ data: { type: 'ready' } });
  instruction.children[2].children[0].listeners.click();
  assert.equal(messages.at(-1).action, 'installInstruction');
  assert.equal(messages.at(-1).id, 'instruction');

  listeners.message({ data: { type: 'state', state: {
    trusted: true, configured: true, workspace: 'workspace',
    workspaces: [], targets: [], skills: [], enabled: [], directory: 'skills', library: 'library',
    instructions: [{ id: 'bad', name: 'AGENTS.md', destination: 'AGENTS.md', applicable: true, error: 'Instruction file must contain UTF-8 text.' }]
  } } });
  const bad = element('workspaceInstructions').children[0];
  assert.match(bad.children[1].textContent, /UTF-8/);
  assert.deepEqual(bad.children[2].children.map(button => button.textContent), ['Edit library file', 'Delete from library']);

  listeners.message({ data: { type: 'state', state: {
    trusted: true, configured: false, workspace: 'workspace',
    workspaces: [], targets: [], skills: [], enabled: [], directory: 'skills', library: ''
  } } });
  assert.equal(element('disconnectLibrary').hidden, true);
  assert.equal(element('syncLibrary').hidden, true);
  assert.equal(element('openLibrary').textContent, 'Connect library');
});
