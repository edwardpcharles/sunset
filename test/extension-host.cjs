const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vscode = require('vscode');
const { createHash } = require('node:crypto');

async function run() {
  const extension = vscode.extensions.getExtension('edwardpcharles.sunset-skills');
  assert.ok(extension);
  assert.equal(extension.packageJSON.contributes.mcpServerDefinitionProviders, undefined);
  const api = await extension.activate();
  await api.library.initialize('');
  await api.library.createSkill('---\nname: host-test\ndescription: Verify UI installation in VS Code.\n---\n# Host test\n', { 'scripts/check.js': 'throw Error("Never execute");' });
  const folder = vscode.workspace.workspaceFolders[0];
  for (const [target, directory] of [['copilot', '.github'], ['claude', '.claude'], ['codex', '.agents'], ['agents', '.agents']]) {
    await api.dispatch({ action: 'select', target, workspace: folder.uri.toString() });
    const state = await api.state();
    assert.equal(state.target, target);
    assert.equal(state.skills[0].enabled, false);
    await api.dispatch({ action: 'install', id: state.skills[0].id });
    const installedState = await api.state();
    assert.equal(installedState.skills[0].enabled, true, 'Library cards must switch to removal after installation');
    assert.ok(installedState.enabled.some(skill => skill.id === state.skills[0].id), 'Installed must include the selected workspace copy');
    assert.ok(fs.existsSync(path.join(folder.uri.fsPath, directory, 'skills', 'host-test', 'scripts', 'check.js')));
    const detail = await api.dispatch({ action: 'inspect', id: 'host-test' });
    assert.ok(detail.files.includes('scripts/check.js'));
    await api.dispatch({ action: 'uninstall', id: 'host-test' });
    assert.equal((await api.state()).skills[0].enabled, false, 'Removing a copy must restore the Library add action');
    assert.equal((await api.state()).enabled.length, 0, 'Removing a copy must remove it from Installed');
  }
  api.library.fetchFile = async () => Buffer.from('---\nname: sidebar-import\ndescription: Check the real URL message flow.\n---\n# Sidebar import\n');
  const discovery = await api.dispatch({ action: 'discover', url: 'https://example.invalid/SKILL.md', ref: '' });
  assert.equal((await api.state()).skills.some(skill => skill.name === 'sidebar-import'), false);
  const imported = await api.dispatch({
    action: 'importSelected', url: discovery.url, libraryToken: discovery.libraryToken,
    paths: discovery.skills.map(skill => skill.path), sharedPaths: []
  });
  assert.match(imported.message, /Added 1 skill/);
  assert.equal((await api.state()).skills.some(skill => skill.name === 'sidebar-import'), true);
  assert.equal((await api.state()).enabled.length, 0);
  await assert.rejects(api.dispatch({ action: 'discover', url: 'not a URL' }), /HTTPS or SSH/);
  assert.equal((await api.state()).canConnect, true);
  await api.library.connectRemote('https://example.invalid/sunset-library.git');
  assert.equal((await api.state()).canConnect, false, 'Connection controls should disappear after a remote is configured');
  const damagedSkill = path.join(api.library.coreDirectory(), 'skills', 'host-test', 'SKILL.md');
  const original = fs.readFileSync(damagedSkill);
  fs.writeFileSync(damagedSkill, 'Interrupted incomplete instructions');
  fs.writeFileSync(api.library.journalFile, JSON.stringify({
    version: 2, roots: { library: api.library.coreDirectory() },
    changes: [{
      scope: 'library', file: 'skills/host-test/SKILL.md', before: original.toString('base64'),
      beforeMode: 0o600, afterHash: createHash('sha256').update('Interrupted incomplete instructions').digest('hex')
    }]
  }));
  assert.equal((await api.state()).recoveryRequired, true, 'Recovery controls must remain reachable even when a partial skill cannot be parsed');
  await api.dispatch({ action: 'recover' });
  assert.deepEqual(fs.readFileSync(damagedSkill), original);
  assert.equal((await api.state()).recoveryRequired, false);
  await assert.rejects(api.dispatch({ action: 'select', target: 'unsafe', workspace: folder.uri.toString() }), /supported|available/);
  await vscode.commands.executeCommand('sunset.browser.focus');
  for (let attempt = 0; attempt < 30 && !api.browser.view?.visible; attempt++) await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(api.browser.view?.visible, true);
  assert.match(api.browser.view.webview.html, /<title>Sunset<\/title>/);
  assert.doesNotMatch(api.browser.view.webview.html, /<h1>Sunset<\/h1>/);
  assert.match(api.browser.view.webview.html, /Content-Security-Policy/);
  assert.match(api.browser.view.webview.html, /From Git URL/);
  assert.match(api.browser.view.webview.html, /From local folder/);
  assert.doesNotMatch(api.browser.view.webview.html, /Create library skill|data-id="create"/);
  assert.doesNotMatch(api.browser.view.webview.html, /\{\{/);
  let receive;
  let dismiss;
  let reported;
  const notifications = [];
  const reportStarted = new Promise(resolve => { reported = resolve; });
  const browser = new api.browser.constructor(api.browser.context, api.state, async () => { throw new Error('Test failure'); }, () => {
    reported();
    return new Promise(resolve => { dismiss = resolve; });
  });
  browser.resolveWebviewView({ webview: {
    asWebviewUri: uri => uri,
    onDidReceiveMessage: callback => { receive = callback; return { dispose() {} }; },
    postMessage: async message => { notifications.push(message); }
  } });
  const request = receive({ action: 'invalid' });
  await reportStarted;
  assert.equal(browser.busy, false, 'An undismissed error notification must not lock the browser');
  assert.deepEqual(notifications.map(message => message.type), ['error', 'ready']);
  dismiss();
  await request;
  browser.dispose();
  let release;
  const resumedMessages = [];
  const pendingMessages = [];
  const resumedBrowser = new api.browser.constructor(api.browser.context, api.state, () => new Promise(resolve => { release = resolve; }), error => { throw error; });
  const view = messages => ({ webview: {
    asWebviewUri: uri => uri,
    onDidReceiveMessage: callback => { receive = callback; return { dispose() {} }; },
    postMessage: async message => { messages.push(message); }
  } });
  resumedBrowser.resolveWebviewView(view(pendingMessages));
  const pending = receive({ action: 'discover' });
  resumedBrowser.resolveWebviewView(view(resumedMessages));
  await receive({ action: 'refresh' });
  assert.deepEqual(resumedMessages.map(message => message.type), ['state', 'busy'], 'A reopened view must receive the running operation state, not be silently ignored');
  release(discovery);
  await pending;
  assert.deepEqual(resumedMessages.map(message => message.type), ['state', 'busy', 'discovery', 'ready'], 'The final discovery and ready messages must reach the current view');
  assert.equal(resumedBrowser.busy, false);
  resumedBrowser.dispose();
  console.log(`VS Code ${vscode.version}: Sunset sidebar URL discovery/import, view recreation, target selectors, complete-folder install/disable, details and no-MCP activation passed.`);
}

module.exports = { run };
