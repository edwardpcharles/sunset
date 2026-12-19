const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sunset-recovery-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const disposable = { dispose() {} };
  const vscode = {
    window: {
      createOutputChannel: () => ({ ...disposable, appendLine() {} }),
      registerWebviewViewProvider: () => disposable,
      createStatusBarItem: () => ({ ...disposable, show() {} })
    },
    workspace: {
      isTrusted: true, workspaceFolders: [],
      onDidChangeWorkspaceFolders: () => disposable, onDidGrantWorkspaceTrust: () => disposable
    },
    commands: { registerCommand: () => disposable },
    StatusBarAlignment: { Left: 1 }
  };
  const load = Module._load;
  delete require.cache[require.resolve('../extension/extension')];
  delete require.cache[require.resolve('../extension/ui')];
  Module._load = function(request, ...args) {
    return request === 'vscode' ? vscode : load.call(this, request, ...args);
  };
  let activate;
  try { ({ activate } = require('../extension/extension')); }
  finally { Module._load = load; }
  const context = {
    globalStorageUri: { fsPath: path.join(directory, 'storage') },
    workspaceState: { get: (_, fallback) => fallback }, subscriptions: []
  };
  const api = activate(context);
  return { api, vscode, reload: () => activate(context) };
}

test('library recovery is reachable without an open workspace', async t => {
  const { api } = fixture(t);
  await api.library.initialize('');
  fs.writeFileSync(api.library.journalFile, JSON.stringify({
    version: 2, roots: { library: api.library.coreDirectory() }, changes: []
  }));
  assert.equal((await api.state()).recoveryRequired, true);
  await api.dispatch({ action: 'recover' });
  assert.equal((await api.state()).recoveryRequired, false);
});

test('clicking sync applies directly without opening files or asking for confirmation', async t => {
  const { api, vscode } = fixture(t);
  const opened = [];
  let applied = 0;
  vscode.Uri = { file: file => file };
  vscode.ProgressLocation = { Notification: 1 };
  vscode.window.withProgress = (_, action) => action();
  vscode.workspace.openTextDocument = async file => { opened.push(file); return file; };
  vscode.window.showTextDocument = async () => {};
  vscode.window.showInformationMessage = async () => {};
  vscode.window.showWarningMessage = async () => { assert.fail('Sync must not ask for confirmation'); };
  api.library.syncNow = async () => { applied++; return { ok: true, pushed: true }; };
  await api.dispatch({ action: 'sync' });
  assert.deepEqual(opened, []);
  assert.equal(applied, 1);
  api.library.syncNow = async () => ({ ok: false, error: 'Push failed' });
  await assert.rejects(api.dispatch({ action: 'sync' }), /Push failed/);
});

test('disconnect clears the UI connection and does not restore a legacy library on reload', async t => {
  const { api, vscode, reload } = fixture(t);
  await api.library.initialize('');
  const previous = path.join(path.dirname(api.library.storage), 'local-preview.workspace-skills');
  fs.mkdirSync(previous);
  fs.copyFileSync(api.library.file, path.join(previous, 'library.json'));
  const notices = [];
  vscode.window.showInformationMessage = async message => { notices.push(message); };
  vscode.window.showWarningMessage = async () => assert.fail('Disconnect must not ask to sync');
  api.library.git = async () => assert.fail('Disconnect must not run Git');
  await api.dispatch({ action: 'disconnect' });
  assert.equal((await api.state()).configured, false);
  assert.equal((await api.state()).libraryName, 'Not connected');
  assert.equal((await reload().state()).configured, false);
  assert.match(notices[0], /files, Git history, remotes and installed skills are unchanged/);
});

test('sync offers Merge, Force push or cancellation only for history conflicts', async t => {
  const { api, vscode } = fixture(t);
  vscode.ProgressLocation = { Notification: 1 };
  vscode.window.withProgress = (_, action) => action();
  vscode.window.showInformationMessage = async () => {};
  vscode.workspace.openTextDocument = async () => assert.fail('Sync must not open documents');
  let choice;
  const calls = [];
  vscode.window.showWarningMessage = async (_, options, ...buttons) => {
    assert.deepEqual(buttons, ['Merge', 'Force push']);
    assert.match(options.detail, /discard remote-only commits/);
    return choice;
  };
  api.library.syncNow = async options => {
    calls.push(options);
    if (options) return { ok: true, pushed: true };
    throw Object.assign(new Error('Histories diverged'), { code: 'SYNC_CONFLICT', remoteHead: 'a'.repeat(40) });
  };
  for (choice of ['Merge', 'Force push', undefined]) {
    calls.length = 0;
    await api.dispatch({ action: 'sync' });
    assert.equal(calls.length, choice ? 2 : 1);
    if (choice) assert.deepEqual(calls[1], { resolution: choice === 'Merge' ? 'merge' : 'force-push', expectedRemote: 'a'.repeat(40) });
  }
  vscode.window.showWarningMessage = async () => assert.fail('Ordinary errors must not offer force push');
  api.library.syncNow = async () => { throw new Error('Authentication failed'); };
  await assert.rejects(api.dispatch({ action: 'sync' }), /Authentication failed/);
});

test('sync asks for a repository-local commit identity and retries, or cancels without saving', async t => {
  const { api, vscode } = fixture(t);
  vscode.ProgressLocation = { Notification: 1 };
  vscode.window.withProgress = (_, action) => action();
  vscode.window.showInformationMessage = async () => {};
  const saved = [];
  let calls = 0;
  api.library.syncNow = async () => {
    calls++;
    if (calls === 1) throw Object.assign(new Error('Missing identity'), { code: 'GIT_IDENTITY_REQUIRED', configHash: 'expected' });
    return { ok: true };
  };
  api.library.setSyncIdentity = async (...args) => saved.push(args);
  let answers = ['Library Author', 'author@example.invalid'];
  vscode.window.showInputBox = async () => answers.shift();
  await api.dispatch({ action: 'sync' });
  assert.deepEqual(saved, [['Library Author', 'author@example.invalid', 'expected']]);
  assert.equal(calls, 2);
  calls = 0;
  answers = ['Library Author', undefined];
  await api.dispatch({ action: 'sync' });
  assert.equal(calls, 1);
  assert.equal(saved.length, 1);
});

test('workspace instruction conflicts offer Overwrite, Append or cancellation', async t => {
  const { api, vscode } = fixture(t);
  await api.library.initialize('');
  const workspace = path.join(path.dirname(api.library.storage), 'project');
  fs.mkdirSync(workspace);
  vscode.workspace.workspaceFolders = [{ name: 'project', uri: { scheme: 'file', fsPath: workspace, toString: () => 'project' } }];
  const instruction = path.join(api.library.coreDirectory(), '.github', 'copilot-instructions.md');
  fs.mkdirSync(path.dirname(instruction));
  fs.writeFileSync(instruction, 'Library text\n');
  const id = `${api.library.config().core.id}:.github/copilot-instructions.md`;
  const destination = path.join(workspace, '.github', 'copilot-instructions.md');
  fs.mkdirSync(path.dirname(destination));
  let choice;
  vscode.window.showInformationMessage = async () => {};
  vscode.window.showWarningMessage = async (_, options, ...buttons) => {
    assert.deepEqual(buttons, ['Overwrite', 'Append']);
    assert.ok(options.detail.includes(destination));
    return choice;
  };
  for (choice of [undefined, 'Append', 'Overwrite']) {
    fs.writeFileSync(destination, 'Project text\n');
    await api.dispatch({ action: 'installInstruction', id });
    assert.equal(fs.readFileSync(destination, 'utf8'), choice === 'Overwrite' ? 'Library text\n' : choice === 'Append' ? 'Project text\n\nLibrary text\n' : 'Project text\n');
  }
  const detail = await api.dispatch({ action: 'inspectInstruction', id });
  assert.equal(detail.kind, 'instruction');
  assert.equal(detail.instructions, 'Library text\n');
});

test('invalid library instructions remain visible without blocking sidebar state', async t => {
  const { api } = fixture(t);
  await api.library.initialize('');
  const root = api.library.coreDirectory();
  fs.writeFileSync(path.join(root, 'AGENTS.md'), Buffer.from([255]));
  fs.writeFileSync(path.join(root, 'CLAUDE.md'), 'Valid\n');
  const state = await api.state();
  assert.equal(state.configured, true);
  assert.match(state.instructions.find(item => item.name === 'AGENTS.md').error, /UTF-8/);
  assert.equal(state.instructions.find(item => item.name === 'CLAUDE.md').error, undefined);
});

test('only the Sunset library is excluded from workspace Source Control', async t => {
  const { api, vscode } = fixture(t);
  await api.library.initialize('');
  const folder = { name: 'project', uri: { scheme: 'file', fsPath: path.dirname(api.library.storage), toString: () => 'project' } };
  vscode.workspace.workspaceFolders = [folder];
  vscode.ConfigurationTarget = { Workspace: 2 };
  let ignored = ['another-ignored-repository'];
  let updates = 0;
  vscode.workspace.getConfiguration = name => {
    assert.equal(name, 'git');
    return {
      get: key => { assert.equal(key, 'ignoredRepositories'); return ignored; },
      update: async (key, value, target) => {
        assert.equal(key, 'ignoredRepositories');
        assert.equal(target, vscode.ConfigurationTarget.Workspace);
        ignored = value;
        updates++;
      }
    };
  };
  await api.state();
  await api.state();
  assert.deepEqual(ignored, ['another-ignored-repository', api.library.coreDirectory()]);
  assert.equal(updates, 1);
  assert.equal(await api.library.git(['-C', api.library.coreDirectory(), 'rev-parse', '--show-toplevel']), api.library.coreDirectory().split(path.sep).join('/'));
});
