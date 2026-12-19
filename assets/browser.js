const vscode = acquireVsCodeApi();
const $ = id => document.getElementById(id);
let state;
let tab = 'library';
let busy = false;
let pendingAction;
let feedbackTimer;
let panel = 'skills';
let discovery;
let importRequest = 0;
function updateControls() {
  for (const element of document.querySelectorAll('button, select, input')) element.disabled = busy || element.dataset.unavailable === 'true';
  $('deleteSkill').disabled = busy || !state?.skills.length;
  $('editSkill').disabled = busy || !state?.skills.length;
  $('updateSkill').disabled = busy || !state?.skills.some(skill => skill.upstream);
  $('importSelected').disabled = busy || !document.querySelector('#discoveredSkills input:checked');
}
function send(action, values = {}) {
  if (busy) return;
  clearError();
  if (action !== 'discover' && action !== 'importSelected') setImportFeedback('');
  pendingAction = action;
  busy = true;
  updateControls();
  $('notice').className = '';
  $('notice').textContent = 'Working...';
  vscode.postMessage({ action, ...values });
}
function clearError() {
  if (!$('notice').classList.contains('error')) return;
  $('notice').className = '';
  $('notice').textContent = '';
  $('dismissError').hidden = true;
}
function setImportFeedback(message, autoClear = false) {
  clearTimeout(feedbackTimer);
  $('importFeedback').textContent = message;
  $('dismissImportFeedback').hidden = !message;
  if (autoClear) feedbackTimer = setTimeout(() => setImportFeedback(''), 8000);
}
$('dismissImportFeedback').addEventListener('click', () => {
  setImportFeedback('');
  $('sourceUrl').focus();
});
$('dismissError').addEventListener('click', () => {
  clearError();
  if (panel === 'settings') ($('remoteImport').hidden ? $('showUrlImport') : $('sourceUrl')).focus();
});
function button(text, action, values, primary = false) {
  const element = document.createElement('button');
  element.textContent = text;
  if (primary) element.className = 'primary';
  element.disabled = busy;
  element.addEventListener('click', () => send(action, values));
  return element;
}
function options(element, items, selected) {
  element.replaceChildren(...items.map(item => {
    const option = document.createElement('option');
    option.value = item.id;
    option.textContent = item.name || item.label;
    option.selected = item.id === selected;
    return option;
  }));
}
function render() {
  if (!state) return;
  options($('workspace'), state.workspaces, state.workspace);
  options($('target'), state.targets, state.target);
  $('destination').textContent = `Skills install into ${state.directory}/<skill>/`;
  document.querySelector('.toolbar').hidden = panel !== 'skills';
  $('welcome').hidden = state.configured || !state.trusted || panel !== 'skills';
  $('browser').hidden = !state.configured || !state.trusted || panel !== 'skills';
  $('settings').hidden = panel !== 'settings';
  $('settingsToggle').setAttribute('aria-expanded', String(panel === 'settings'));
  $('openLibrary').textContent = state.configured ? 'Open library folder' : 'Connect library';
  $('syncLibrary').hidden = !state.configured || state.migrationRequired || state.recoveryRequired;
  $('connectRemote').hidden = !state.canConnect || state.migrationRequired;
  $('upgradeLibrary').hidden = !state.migrationRequired;
  $('recoverChange').hidden = !state.recoveryRequired;
  $('libraryEdits').hidden = !state.configured || !state.trusted || state.migrationRequired || state.recoveryRequired;
  $('changeRepository').hidden = !state.configured || state.migrationRequired || state.recoveryRequired;
  $('disconnectLibrary').hidden = !state.configured || !state.trusted || state.recoveryRequired;
  $('libraryPath').textContent = state.library;
  $('libraryName').textContent = state.libraryName || state.library || 'Not connected';
  $('libraryName').title = state.library || '';
  updateControls();
  if (!state.trusted) $('notice').textContent = 'Trust this workspace to manage skills.';
  else if (state.recoveryRequired) $('notice').textContent = 'An interrupted change needs recovery. Open the Library settings gear.';
  else if (!state.workspace) $('notice').textContent = 'Open a local project folder to install skills. You can still manage the library.';
  else if (state.migrationRequired) $('notice').textContent = 'Upgrade your cached library using the Library settings gear.';
  $('libraryTab').setAttribute('aria-pressed', String(tab === 'library'));
  $('installedTab').setAttribute('aria-pressed', String(tab === 'installed'));
  const query = $('search').value.toLowerCase().trim();
  const entries = tab === 'installed' ? state.enabled.map(item => ({ ...state.skills.find(skill => skill.id === item.id), ...item, enabled: true })) : state.skills;
  const filtered = entries.filter(skill => `${skill.name} ${skill.description || ''}`.toLowerCase().includes(query));
  const libraryInstructions = state.instructions || [];
  const instructionEntries = tab === 'installed' ? (state.installedInstructions || []).map(item => ({ ...libraryInstructions.find(entry => entry.id === item.id), ...item, enabled: true })) : libraryInstructions;
  const filteredInstructions = instructionEntries.filter(entry => entry.name.toLowerCase().includes(query));
  $('count').textContent = `${filtered.length} skills · ${filteredInstructions.length} workspace instructions`;
  $('skills').replaceChildren();
  for (const skill of filtered) {
    const row = document.createElement('article');
    row.className = 'skill';
    const heading = document.createElement('h2');
    heading.textContent = skill.name;
    const badge = document.createElement('p');
    badge.className = 'badge';
    badge.textContent = skill.enabled ? (skill.modifiedFiles ? 'Installed · local files edited' : skill.missingFiles ? 'Installed · files missing' : skill.updateAvailable ? 'Installed · library copy changed' : 'Installed') : `${skill.files?.length || 0} files · not installed`;
    const description = document.createElement('p');
    description.textContent = skill.description || 'Not in the current library. You can still remove this installed copy.';
    const actions = document.createElement('div');
    actions.className = 'actions';
    if (state.workspace) {
      if (skill.enabled) actions.append(button('Remove from workspace', 'uninstall', { id: skill.id }));
      else actions.append(button('Add to workspace', 'install', { id: skill.id }, true));
    }
    if (skill.files) {
      if (skill.updateAvailable || (skill.missingFiles && !skill.modifiedFiles)) actions.append(button(skill.missingFiles && !skill.updateAvailable ? 'Repair installation' : 'Apply library copy', 'install', { id: skill.id }, true));
      actions.append(button('Details', 'inspect', { id: skill.id }));
    }
    row.append(heading, badge, description, actions);
    $('skills').append(row);
  }
  if (!filtered.length) $('skills').textContent = query ? 'No matching skills.' : tab === 'installed' ? 'No skills installed for this agent.' : 'Add skills in Library settings.';
  $('workspaceInstructions').replaceChildren();
  for (const entry of filteredInstructions) {
    const row = document.createElement('article');
    row.className = 'skill';
    const heading = document.createElement('h2');
    heading.textContent = entry.name;
    const badge = document.createElement('p');
    badge.className = 'badge';
    badge.textContent = entry.error || (entry.applicable === false ? `Choose ${state.targets.find(item => item.id === entry.target)?.label || entry.target}` : entry.enabled ? (entry.modifiedFiles ? 'Installed · local file edited' : entry.missingFiles ? 'Installed · file missing' : entry.updateAvailable ? 'Installed · library copy changed' : 'Installed') : 'Not installed');
    const actions = document.createElement('div');
    actions.className = 'actions';
    if (state.workspace && entry.applicable !== false) {
      if (entry.enabled || !entry.error) actions.append(button(entry.enabled ? 'Remove from workspace' : 'Add to workspace', entry.enabled ? 'uninstallInstruction' : 'installInstruction', { id: entry.id }, !entry.enabled));
      if (!entry.error && entry.enabled && (entry.updateAvailable || entry.missingFiles || entry.modifiedFiles) && entry.destination) actions.append(button('Apply library copy', 'installInstruction', { id: entry.id }, true));
    }
    if (entry.destination) {
      if (!entry.error) actions.append(button('Details', 'inspectInstruction', { id: entry.id }));
      actions.append(button('Edit library file', 'editInstruction', { id: entry.id }), button('Delete from library', 'removeInstruction', { id: entry.id }));
    }
    row.append(heading, badge, actions);
    $('workspaceInstructions').append(row);
  }
  if (!filteredInstructions.length) $('workspaceInstructions').textContent = query ? 'No matching workspace instructions.' : tab === 'installed' ? 'No workspace instructions installed for this agent.' : 'Add instruction files in Library settings.';
}
document.querySelectorAll('[data-action]').forEach(element => element.addEventListener('click', () => {
  send(element.dataset.action, element.dataset.id ? { id: element.dataset.id } : {});
}));
$('search').addEventListener('input', () => { render(); $('skillList').scrollTop = 0; });
for (const name of ['workspace', 'target']) $(name).addEventListener('change', () => {
  $('detail').hidden = true;
  send('select', { workspace: $('workspace').value, target: $('target').value });
});
$('libraryTab').addEventListener('click', () => { tab = 'library'; render(); $('skillList').scrollTop = 0; });
$('installedTab').addEventListener('click', () => { tab = 'installed'; render(); $('skillList').scrollTop = 0; });
$('closeDetail').addEventListener('click', () => { $('detail').hidden = true; });
function showUrlImport(open) {
  if (open) {
    $('sourceUrl').value = '';
    $('sourceRef').value = '';
    discovery = undefined;
    $('discovery').hidden = true;
    setImportFeedback('');
  }
  $('remoteImport').hidden = !open;
  $('showUrlImport').setAttribute('aria-expanded', String(open));
}
$('showUrlImport').addEventListener('click', () => {
  clearError();
  showUrlImport($('remoteImport').hidden);
  if (!$('remoteImport').hidden) $('sourceUrl').focus();
});
$('settingsToggle').addEventListener('click', () => {
  clearError();
  setImportFeedback('');
  panel = panel === 'settings' ? 'skills' : 'settings';
  render();
  if (panel === 'settings') $('closeSettings').focus();
});
$('closeSettings').addEventListener('click', () => {
  clearError();
  setImportFeedback('');
  panel = 'skills';
  render();
  $('settingsToggle').focus();
});
for (const name of ['sourceUrl', 'sourceRef']) $(name).addEventListener('input', () => {
  clearError();
  discovery = undefined;
  $('discovery').hidden = true;
  setImportFeedback('');
});
$('urlImport').addEventListener('submit', event => {
  event.preventDefault();
  if (!$('sourceUrl').value.trim()) return;
  discovery = undefined;
  $('discovery').hidden = true;
  setImportFeedback('Discovering skills. This can take up to two minutes for a repository clone...');
  send('discover', { url: $('sourceUrl').value.trim(), ref: $('sourceRef').value.trim() });
});
function choices(container, items, helpers = false) {
  const recommended = new Set();
  $(container).replaceChildren(...items.map(item => {
    const label = document.createElement('label');
    label.className = 'choice';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.value = item.path;
    input.dataset.name = item.name || '';
    input.dataset.unavailable = String(Boolean(item.inLibrary || item.issue));
    input.checked = !helpers && !item.inLibrary && !recommended.has(item.name);
    recommended.add(item.name);
    input.addEventListener('change', updateControls);
    const text = document.createElement('span');
    text.textContent = helpers ? item.path : item.name;
    const description = document.createElement('small');
    description.textContent = helpers ? item.issue || `${item.files} files, ${Math.ceil(item.bytes / 1024)} KiB` : `${item.path} - ${item.description} (${item.files} files)${item.inLibrary ? ' - Already in library' : ''}`;
    text.append(description);
    label.append(input, text);
    return label;
  }));
}
$('importSelected').addEventListener('click', () => {
  if (!discovery) return;
  const selected = [...document.querySelectorAll('#discoveredSkills input:checked')];
  if (!selected.length || new Set(selected.map(item => item.dataset.name)).size !== selected.length) {
    setImportFeedback('Select one folder for each skill name; alternate copies cannot be added together.');
    return;
  }
  setImportFeedback('Copying complete selected folders into your library...');
  send('importSelected', {
    url: discovery.url, ref: discovery.ref, libraryToken: discovery.libraryToken,
    paths: selected.map(item => item.value),
    sharedPaths: [...document.querySelectorAll('#discoveredHelpers input:checked')].map(item => item.value)
  });
});
$('cancelDiscovery').addEventListener('click', () => {
  discovery = undefined;
  $('discovery').hidden = true;
  setImportFeedback('Selection cancelled. No library skills were added.', true);
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !busy) {
    clearError();
    setImportFeedback('');
    const previous = panel;
    panel = 'skills';
    render();
    if (previous !== 'skills') $('settingsToggle').focus();
  }
});
window.addEventListener('message', event => {
  const message = event.data;
  if (message.type === 'state') {
    clearError();
    if (state?.library !== message.state.library) {
      discovery = undefined;
      $('discovery').hidden = true;
    }
    state = message.state;
    if (state.importRequest && state.importRequest !== importRequest) {
      importRequest = state.importRequest;
      panel = 'settings';
      showUrlImport(true);
    }
    $('detail').hidden = true;
    $('notice').textContent = '';
    render();
  } else if (message.type === 'discovery') {
    clearError();
    discovery = message.discovery;
    choices('discoveredSkills', discovery.skills);
    choices('discoveredHelpers', discovery.shared, true);
    $('sharedHelpers').hidden = !discovery.shared.length;
    $('discovery').hidden = Boolean(discovery.alreadyPresent);
    $('notice').textContent = '';
    setImportFeedback(discovery.alreadyPresent ?
      `Already collected: ${discovery.names.join(', ')}. The previous discovery cache is unavailable. Use Update from author for an explicit refresh; nothing was downloaded.` :
      `Found ${discovery.skills.length} skill folder(s)${discovery.cached ? ' in the pinned local snapshot' : ''}. Select skills, then Add selected to library.`);
  } else if (message.type === 'imported') {
    clearError();
    discovery = undefined;
    $('discovery').hidden = true;
    setImportFeedback(`${message.message} ${message.report?.consolidation?.some(item => item.sharedPaths.length) ? 'Shared helpers copied; review runtime paths in the import report.' : 'See Sunset output for the full import report.'}`, true);
  } else if (message.type === 'detail') {
    clearError();
    $('detail').hidden = false;
    $('detailName').textContent = message.detail.name;
    $('origin').textContent = message.detail.origin;
    $('instructions').textContent = message.detail.instructions;
    $('files').replaceChildren(...message.detail.files.map(file => button(file, message.detail.kind === 'instruction' ? 'editInstruction' : 'openFile', { id: message.detail.id, file })));
    $('detail').scrollIntoView({ block: 'start', behavior: 'smooth' });
    $('notice').textContent = '';
  } else if (message.type === 'error') {
    $('notice').className = 'error';
    $('notice').textContent = message.error;
    $('dismissError').hidden = false;
    if (pendingAction === 'discover' || pendingAction === 'importSelected') setImportFeedback('');
  } else if (message.type === 'busy') {
    busy = true;
    $('notice').textContent = 'An operation is still running. Complete any open Sunset dialog.';
    updateControls();
  } else if (message.type === 'ready') {
    busy = false;
    updateControls();
  }
});
send('refresh');
