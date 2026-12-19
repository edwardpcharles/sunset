const vscode = require('vscode');
const path = require('node:path');
const fs = require('node:fs');
const { Library, WorkspaceSkills, TARGETS } = require('./core');
const { inside, hash } = require('../src/files');
const { SkillBrowser } = require('./ui');
const { listInstructions, resolveInstruction, importInstruction, removeInstruction, WorkspaceInstructions } = require('./instructions');

function activate(context) {
  const output = vscode.window.createOutputChannel('Sunset');
  const storage = context.globalStorageUri.fsPath;
  const previousStorage = path.join(path.dirname(storage), 'local-preview.workspace-skills');
  const library = new Library(!fs.existsSync(path.join(storage, 'library.json')) && fs.existsSync(path.join(previousStorage, 'library.json')) ? previousStorage : storage);
  const folders = () => (vscode.workspace.workspaceFolders || []).filter(folder => folder.uri.scheme === 'file');
  let selectedWorkspace = context.workspaceState.get('sunset.workspace');
  let target = context.workspaceState.get('sunset.target', 'copilot');
  let importRequest = 0;
  if (!Object.hasOwn(TARGETS, target)) target = 'copilot';
  const trusted = () => {
    if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace before managing skills.');
  };
  const report = async error => {
    output.appendLine(error.stack || error.message);
    if (await vscode.window.showErrorMessage(`Sunset: ${error.message}`, 'Show output')) output.show();
  };
  function manager() {
    const available = folders();
    const folder = available.find(item => item.uri.toString() === selectedWorkspace) || available[0];
    if (!folder) throw new Error('Open a local project folder to install or manage skills.');
    return new WorkspaceSkills(library, folder.uri.fsPath, target);
  }
  const instructionManager = () => new WorkspaceInstructions(library, manager().workspace, target);
  async function hideLibraryRepository() {
    if (!folders().length) return;
    const directory = library.coreDirectory();
    const settings = vscode.workspace.getConfiguration('git');
    const ignored = settings.get('ignoredRepositories', []);
    const identity = value => process.platform === 'win32' ? path.normalize(value).toLowerCase() : path.normalize(value);
    if (!ignored.some(value => identity(value) === identity(directory))) {
      await settings.update('ignoredRepositories', [...ignored, directory], vscode.ConfigurationTarget.Workspace);
    }
  }
  async function state() {
    const available = folders();
    const folder = available.find(item => item.uri.toString() === selectedWorkspace) || available[0];
    const config = vscode.workspace.isTrusted ? library.config() : null;
    if (config) await hideLibraryRepository();
    const recoveryRequired = fs.existsSync(library.journalFile) || Boolean(folder && fs.existsSync(manager().legacyJournalFile));
    const status = config && folder && !recoveryRequired ? await manager().list() : null;
    const instructions = config && folder && !recoveryRequired ? await instructionManager().list() : null;
    const remotes = config && !recoveryRequired ? await library.git(['-C', library.coreDirectory(), 'remote']) : '';
    return {
      trusted: vscode.workspace.isTrusted, configured: Boolean(config), migrationRequired: config?.migrationRequired || false,
      workspace: folder?.uri.toString() || '', workspaces: available.map(item => ({ id: item.uri.toString(), name: item.name })),
      target, targets: Object.entries(TARGETS).map(([id, value]) => ({ id, ...value })),
      directory: TARGETS[target].directory, library: config ? library.coreDirectory() : '',
      libraryName: config ? path.basename(library.coreDirectory()) : 'Not connected',
      importRequest,
      skills: status?.skills || (config && !recoveryRequired ? library.listSkills() : []), enabled: status?.enabled || [],
      instructions: instructions?.instructions || (config && !recoveryRequired ? listInstructions(library, target) : []),
      installedInstructions: instructions?.installedInstructions || [],
      canConnect: Boolean(config && !recoveryRequired && !remotes.trim()), recoveryRequired
    };
  }
  async function setup() {
    if (library.config()?.migrationRequired) return migrate();
    if (library.config()) return openLibrary();
    return changeRepository();
  }
  async function changeRepository() {
    let review = await library.connectionState();
    let allowUnsynced = false;
    if (review.directory) {
      const choice = await vscode.window.showWarningMessage('Change the library repository?', {
        modal: true, detail: `${review.directory}\n${review.dirty ? 'There are uncommitted changes. ' : ''}${review.unsynced ? 'Some work is unsynced or its remote state is unknown. ' : ''}${!review.remote ? 'No remote is configured; history is local only. ' : ''}You can sync first. Changing the connection preserves this folder and every workspace installation.\n${review.warning}`
      }, 'Sync first', 'Change without syncing');
      if (!choice) return;
      if (choice === 'Sync first') {
        if (!await sync()) return;
        review = await library.connectionState();
        if (review.unsynced) throw new Error('The library still has unsynced changes. Review again before switching.');
      } else allowUnsynced = true;
    }
    const choice = await vscode.window.showQuickPick([
      { label: 'Use an existing local Git folder', kind: 'local' },
      { label: 'Create a new local Git library', kind: 'create' },
      { label: 'Connect a remote Git repository', kind: 'remote' }
    ], { title: 'Choose your library repository', placeHolder: 'This replaces the current connection; it does not move or delete workspace files.' });
    if (!choice) return;
    let input;
    if (choice.kind === 'remote') {
      const url = await vscode.window.showInputBox({ title: 'Your library repository URL', prompt: 'A Git repository you own/control. HTTPS or SSH; existing credentials only. No tokens in URLs.' });
      if (!url?.trim()) return;
      input = { kind: 'remote', url: url.trim() };
    } else {
      const selected = await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false, canSelectMany: false, openLabel: choice.kind === 'local' ? 'Use Git folder' : 'Choose parent folder' });
      if (!selected?.length) return;
      let directory = selected[0].fsPath;
      if (choice.kind === 'create') {
        await library.validateNewLibraryParent(directory);
        const name = await vscode.window.showInputBox({ title: 'New library folder name', value: 'sunset-library', validateInput: value => /^[a-zA-Z0-9][a-zA-Z0-9 _-]{0,63}$/.test(value) ? undefined : 'Use letters, digits, spaces, hyphens or underscores; start with a letter or digit.' });
        if (!name) return;
        directory = path.join(directory, name);
      }
      input = { kind: choice.kind, directory };
    }
    const result = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Connecting library' }, () => library.replaceConnection(input, { expectedToken: review.token, allowUnsynced }));
    await hideLibraryRepository();
    vscode.window.showInformationMessage(`Library connected: ${result.directory}. Existing workspace copies and the previous repository are unchanged.`).then(undefined, report);
  }
  async function openLibrary(id) {
    const directory = id ? library.resolveSkill(id).directory : library.coreDirectory();
    await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(directory), { forceNewWindow: true });
  }
  async function disconnect() {
    await library.disconnect();
    vscode.window.showInformationMessage('Library disconnected. All library files, Git history, remotes and installed skills are unchanged.').then(undefined, report);
  }
  async function addInstruction() {
    if (!library.config()) { await setup(); if (!library.config()) return; }
    const selected = await vscode.window.showOpenDialog({ canSelectFolders: false, canSelectFiles: true, canSelectMany: false, filters: { 'Instruction files': ['md'] }, openLabel: 'Add instruction to library' });
    if (selected?.length) await importInstruction(library, selected[0].fsPath);
  }
  async function installInstruction(id) {
    let result = await instructionManager().change(id, true);
    if (result.conflict) {
      const choice = await vscode.window.showWarningMessage('This workspace instruction file already exists.', {
        modal: true, detail: `${result.file}\nOverwrite replaces its contents. Append adds instruction text and keeps the existing file's scope. Edited managed files must be reconciled before appending an update. Cancel leaves it unchanged.`
      }, 'Overwrite', 'Append');
      if (!choice) return;
      result = await instructionManager().change(id, true, { mode: choice === 'Overwrite' ? 'overwrite' : 'append', expectedToken: result.token });
    }
    vscode.window.showInformationMessage(result.upToDate ? 'Workspace instruction is up to date.' : 'Workspace instruction added.').then(undefined, report);
  }
  async function deleteInstruction(id) {
    const entry = resolveInstruction(library, id);
    if (await vscode.window.showWarningMessage(`Delete "${entry.name}" from the library?`, { modal: true, detail: 'Installed workspace copies are unchanged.' }, 'Delete instruction')) await removeInstruction(library, id);
  }
  async function add(mode) {
    if (!library.config()) { await setup(); if (!library.config()) return; }
    const choice = mode === 'folder' ? { id: mode } : await vscode.window.showQuickPick([
      { label: 'Repository or SKILL.md URL', id: 'url' },
      { label: 'Local skill folder (with scripts and resources)', id: 'folder' }
    ], { title: 'Add to your Sunset library' });
    if (!choice) return;
    if (choice.id === 'folder') {
      const selected = await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false, canSelectMany: false, openLabel: 'Copy skill folder' });
      if (selected?.length) await library.importFolder(selected[0].fsPath);
    } else {
      importRequest++;
      await vscode.commands.executeCommand('sunset.browser.focus');
    }
  }
  async function choose(enabled) {
    const status = await manager().list();
    const items = (enabled ? status.skills : status.enabled).map(skill => ({ label: skill.name, description: skill.description, id: skill.id }));
    if (!items.length) {
      vscode.window.showInformationMessage(enabled ? 'No library skills are available to add.' : 'There are no managed workspace skills to remove for this agent.').then(undefined, report);
      return;
    }
    const picked = await vscode.window.showQuickPick(items, { title: `${enabled ? 'Add skills to workspace' : 'Remove skills from workspace'} (${TARGETS[target].label})`, canPickMany: true });
    if (picked?.length) await manager().change(picked.map(item => item.id), enabled);
  }
  async function update(id) {
    if (!id) {
      const skills = library.catalog().filter(skill => skill.provenance?.upstream);
      if (!skills.length) {
        vscode.window.showInformationMessage('No library skills have a recorded author. Use Edit library skill to change authored skills.').then(undefined, report);
        return;
      }
      const selected = await vscode.window.showQuickPick(skills.map(skill => ({ label: skill.name, id: skill.id })), { title: 'Choose a skill to update from its author' });
      if (!selected) return;
      id = selected.id;
    }
    if (!await vscode.window.showWarningMessage('Update this library skill from its recorded author?', { modal: true, detail: 'Updates the library only. Workspace copies are unchanged. Edited library files cause a conflict. Nothing is pushed.' }, 'Update library skill')) return;
    const result = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Updating library skill' }, () => library.updateSkill(id));
    vscode.window.showInformationMessage(`${result.name} updated. ${result.warning}`).then(undefined, report);
  }
  async function remove(id) {
    if (!id) {
      const skills = library.catalog();
      if (!skills.length) {
        vscode.window.showInformationMessage('Your library is empty. Use Library settings > Add library skill first.').then(undefined, report);
        return;
      }
      const selected = await vscode.window.showQuickPick(skills.map(skill => ({
        label: skill.name, description: path.relative(library.coreDirectory(), skill.directory), detail: skill.description, id: skill.id
      })), { title: 'Delete a skill from your library', placeHolder: 'Choose a skill. You will confirm before anything is deleted.', matchOnDescription: true });
      if (!selected) return;
      id = selected.id;
    }
    const skill = library.resolveSkill(id);
    const choice = await vscode.window.showWarningMessage(`Delete "${skill.name}" from your library?`, {
      modal: true, detail: 'The complete library folder, including scripts/resources and local edits, will be removed. All workspace installations are preserved. Use Remove from workspace on each installed copy to remove it separately. Nothing is committed or pushed.'
    }, 'Delete library skill');
    if (choice) await library.removeSkill(id);
  }
  async function edit(id) {
    if (!id) {
      const selected = await vscode.window.showQuickPick(library.catalog().map(skill => ({ label: skill.name, description: skill.description, id: skill.id })), { title: 'Edit library skill' });
      if (!selected) return;
      id = selected.id;
    }
    await openLibrary(id);
  }
  async function sync() {
    let result;
    let options;
    let identityAsked = false;
    const run = options => vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Syncing library' }, () => library.syncNow(options));
    while (true) {
      try {
        result = await run(options);
        break;
      } catch (error) {
        if (error.code === 'SYNC_CONFLICT') {
          const choice = await vscode.window.showWarningMessage('Your local and remote libraries have conflicting history.', {
            modal: true, detail: 'Merge combines both histories and may require resolving file conflicts. Force push replaces the remote branch with your local history and can discard remote-only commits. Cancel leaves both unchanged.'
          }, 'Merge', 'Force push');
          if (!choice) return false;
          options = { resolution: choice === 'Merge' ? 'merge' : 'force-push', expectedRemote: error.remoteHead };
        } else if (error.code === 'GIT_IDENTITY_REQUIRED' && !identityAsked) {
          identityAsked = true;
          const name = await vscode.window.showInputBox({ title: 'Name for library commits', prompt: 'Saved only in this library repository and included in its Git history.' });
          if (!name?.trim()) return false;
          const email = await vscode.window.showInputBox({ title: 'Email for library commits', prompt: 'Saved only in this library repository and included in its Git history.' });
          if (!email?.trim()) return false;
          await library.setSyncIdentity(name, email, error.configHash);
        } else throw error;
      }
    }
    if (!result.ok) throw new Error(result.error);
    vscode.window.showInformationMessage(result.upToDate ? 'Your library is up to date.' : `Library synced${result.pushed ? ' and pushed' : ''}.`).then(undefined, report);
    return true;
  }
  async function connect() {
    const url = await vscode.window.showInputBox({ title: 'Connect your library remote', prompt: 'An existing Git repository you own. Nothing is pushed until you click Sync library.' });
    if (url?.trim()) await library.connectRemote(url.trim());
  }
  function importInput(message) {
    if (typeof message.url !== 'string' || (message.ref !== undefined && typeof message.ref !== 'string')) throw new Error('Enter a repository URL and optional branch/tag.');
    return { url: message.url.trim(), ...(message.ref?.trim() ? { ref: message.ref.trim() } : {}) };
  }
  function importResult(result) {
    output.appendLine(JSON.stringify(result, null, 2));
    const text = result.alreadyPresent ? 'These skills are already in your library. No author updates were checked.' : `Added ${result.names.length} skill(s) to your library. Workspace copies are unchanged.`;
    vscode.window.showInformationMessage(text, 'Show import report').then(choice => { if (choice) output.show(); }, report);
    return { message: text, report: result };
  }
  async function migrate() {
    if (!await vscode.window.showWarningMessage('Copy cached imports into your owned library?', { modal: true, detail: 'Confirm that the configured core repository is yours. Existing caches are preserved. No downloads or pushes.' }, 'Migrate library')) return;
    await library.migrate();
  }
  const actions = { setup, changeRepository, disconnect, import: add, addInstruction, removeInstruction: deleteInstruction, installInstruction,
    uninstallInstruction: id => instructionManager().change(id, false),
    editInstruction: id => vscode.commands.executeCommand('vscode.open', vscode.Uri.file(resolveInstruction(library, id).file)),
    remove, edit, enable: () => choose(true), disable: () => choose(false), update, connect, sync, migrate, recover: () => folders().length ? manager().recover() : library.recover() };
  async function dispatch(message) {
    trusted();
    if (!message || typeof message.action !== 'string') throw new Error('Invalid Sunset action.');
    if (message.action === 'select') {
      if (!Object.hasOwn(TARGETS, message.target) || !folders().some(folder => folder.uri.toString() === message.workspace)) throw new Error('Choose an available workspace and agent.');
      target = message.target;
      selectedWorkspace = message.workspace;
      await context.workspaceState.update('sunset.target', target);
      await context.workspaceState.update('sunset.workspace', selectedWorkspace);
    } else if (message.action === 'refresh') {
      // Local rescan only; never fetch skill authors.
    } else if (message.action === 'inspect') {
      const skill = library.resolveSkill(message.id);
      return { id: skill.id, name: skill.name, instructions: skill.instructions, files: Object.keys(skill.files), origin: skill.provenance?.upstream?.url || 'Your library' };
    } else if (message.action === 'inspectInstruction') {
      const entry = resolveInstruction(library, message.id);
      return { id: entry.id, name: entry.name, instructions: entry.bytes.toString('utf8'), files: [entry.destination], origin: 'Your library', kind: 'instruction' };
    } else if (message.action === 'discover') {
      return library.discoverImport(importInput(message));
    } else if (message.action === 'importSelected') {
      library.requireReady();
      if (message.libraryToken !== hash(fs.readFileSync(library.file))) throw new Error('The library connection changed. Discover skills again before importing.');
      if (!Array.isArray(message.paths) || !message.paths.length) throw new Error('Select at least one discovered skill folder.');
      return importResult(await library.importSource(importInput(message), {
        expectedToken: message.libraryToken,
        selectSkills: async () => ({ paths: message.paths, sharedPaths: message.sharedPaths })
      }));
    } else if (message.action === 'install' || message.action === 'uninstall') {
      await manager().change([message.id], message.action === 'install');
    } else if (message.action === 'edit') {
      await edit(message.id);
    } else if (message.action === 'openFile') {
      const skill = library.resolveSkill(message.id);
      if (!Object.hasOwn(skill.files, message.file)) throw new Error('Select a file from this skill.');
      await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(inside(skill.directory, message.file)));
    } else if (message.action === 'remove') {
      await remove(message.id);
    } else if (Object.hasOwn(actions, message.action)) {
      await actions[message.action](message.id);
    } else throw new Error('Unknown Sunset action.');
  }
  const browser = new SkillBrowser(context, state, dispatch, report);
  context.subscriptions.push(output, browser, vscode.window.registerWebviewViewProvider('sunset.browser', browser, { webviewOptions: { retainContextWhenHidden: true } }));
  for (const [name, action] of Object.entries(actions)) {
    context.subscriptions.push(vscode.commands.registerCommand(`sunset.${name}`, async () => {
      try { trusted(); await action(); await browser.refresh(); } catch (error) { await report(error); }
    }));
  }
  context.subscriptions.push(vscode.commands.registerCommand('sunset.manage', () => vscode.commands.executeCommand('sunset.browser.focus')));
  context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(() => browser.refresh().catch(report)));
  context.subscriptions.push(vscode.workspace.onDidGrantWorkspaceTrust(() => browser.refresh().catch(report)));
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 10);
  status.text = '$(sun) Sunset';
  status.tooltip = 'Browse and install skills';
  status.command = 'sunset.manage';
  status.show();
  context.subscriptions.push(status);
  return { library, state, dispatch, browser, workspaceManager: (folder, agent = 'copilot') => new WorkspaceSkills(library, folder, agent) };
}

module.exports = { activate };
