const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { Library } = require('../extension/core');
const { listInstructions, importInstruction, resolveInstruction, removeInstruction, WorkspaceInstructions } = require('../extension/instructions');
const { hash } = require('../src/files');

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sunset-instructions-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'project');
  fs.mkdirSync(workspace);
  const library = new Library(path.join(root, 'storage'));
  await library.initialize('');
  const input = (name, contents) => {
    const file = path.join(root, name);
    fs.writeFileSync(file, contents);
    return file;
  };
  return { root, workspace, library, input, manager: new WorkspaceInstructions(library, workspace) };
}

test('one Git library installs native instructions for all agents and syncs them with skills', async t => {
  const { library, workspace, input } = await fixture(t);
  const files = [
    ['copilot-instructions.md', '# Copilot\n', '.github/copilot-instructions.md', 'copilot'],
    ['code.instructions.md', '---\napplyTo: "**/*.js"\n---\nUse clear names.\n', '.github/instructions/code.instructions.md', 'copilot'],
    ['CLAUDE.md', '# Claude\n', 'CLAUDE.md', 'claude'],
    ['AGENTS.md', '# Agents\n', 'AGENTS.md', 'agents']
  ];
  for (const [name, contents] of files) await importInstruction(library, input(name, contents));
  await library.createSkill('---\nname: shared-library\ndescription: Share one library.\n---\n# Skill\n');
  const catalog = listInstructions(library, 'copilot');
  assert.equal(catalog.length, 4);
  assert.equal(catalog.filter(entry => entry.applicable).length, 2);
  for (const [, contents, destination, target] of files) {
    const entry = catalog.find(item => item.destination === destination);
    const manager = new WorkspaceInstructions(library, workspace, target);
    assert.equal((await manager.change(entry.id, true)).changed, true);
    assert.equal(fs.readFileSync(path.join(workspace, destination), 'utf8'), contents);
  }
  assert.equal((await new WorkspaceInstructions(library, workspace, 'codex').list()).installedInstructions[0].name, 'AGENTS.md');
  await library.git(['-C', library.coreDirectory(), 'config', 'user.name', 'Instruction Test']);
  await library.git(['-C', library.coreDirectory(), 'config', 'user.email', 'instructions@example.invalid']);
  assert.equal((await library.syncNow()).committed, true);
  assert.match(await library.git(['-C', library.coreDirectory(), 'show', 'HEAD:instructions/AGENTS.md']), /Agents/);
  assert.match(await library.git(['-C', library.coreDirectory(), 'show', 'HEAD:skills/shared-library/SKILL.md']), /Share one library/);
});

test('existing workspace instructions wait for Overwrite or Append and removal restores the original', async t => {
  const { library, workspace, input, manager } = await fixture(t);
  await importInstruction(library, input('copilot-instructions.md', 'Library text\n'));
  const entry = listInstructions(library)[0];
  const destination = path.join(workspace, '.github', 'copilot-instructions.md');
  fs.mkdirSync(path.dirname(destination));
  fs.writeFileSync(destination, 'Project text\n');
  for (const mode of ['append', 'overwrite']) {
    const review = await manager.change(entry.id, true);
    assert.equal(review.conflict, true);
    assert.equal(fs.readFileSync(destination, 'utf8'), 'Project text\n');
    assert.equal(fs.existsSync(manager.manifestFile), mode === 'overwrite');
    await manager.change(entry.id, true, { mode, expectedToken: review.token });
    assert.equal(fs.readFileSync(destination, 'utf8'), mode === 'append' ? 'Project text\n\nLibrary text\n' : 'Library text\n');
    assert.equal((await manager.change(entry.id, true)).upToDate, true);
    assert.equal((await manager.list()).instructions[0].enabled, true);
    await manager.change(entry.id, false);
    assert.equal(fs.readFileSync(destination, 'utf8'), 'Project text\n');
  }
});

test('Append preserves scoped instruction frontmatter instead of adding a second header', async t => {
  const { library, workspace, input, manager } = await fixture(t);
  await importInstruction(library, input('style.instructions.md', '---\napplyTo: "**/*.js"\n---\nLibrary text\n'));
  const entry = listInstructions(library)[0];
  const destination = path.join(workspace, '.github', 'instructions', 'style.instructions.md');
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  const original = '---\r\napplyTo: "**/*.ts"\r\n---\r\nProject text\r\n';
  fs.writeFileSync(destination, original);
  const review = await manager.change(entry.id, true);
  await manager.change(entry.id, true, { mode: 'append', expectedToken: review.token });
  const installed = fs.readFileSync(destination, 'utf8');
  assert.ok(installed.startsWith(original));
  assert.equal((installed.match(/applyTo:/g) || []).length, 1);
  assert.ok(installed.endsWith('Library text\n'));
});

test('Append updates replace the managed contribution while preserving project text and non-scoped headers', async t => {
  const { library, workspace, input } = await fixture(t);
  const header = '---\nname: policy\n---\n';
  await importInstruction(library, input('AGENTS.md', `${header}Version one\n`));
  const entry = listInstructions(library)[0];
  const manager = new WorkspaceInstructions(library, workspace, 'agents');
  const destination = path.join(workspace, 'AGENTS.md');
  fs.writeFileSync(destination, 'Project text\n');
  let review = await manager.change(entry.id, true);
  await manager.change(entry.id, true, { mode: 'append', expectedToken: review.token });
  assert.equal(fs.readFileSync(destination, 'utf8'), `Project text\n\n${header}Version one\n`);
  fs.writeFileSync(resolveInstruction(library, entry.id).file, `${header}Version two\n`);
  review = await manager.change(entry.id, true);
  await manager.change(entry.id, true, { mode: 'append', expectedToken: review.token });
  assert.equal(fs.readFileSync(destination, 'utf8'), `Project text\n\n${header}Version two\n`);
  fs.appendFileSync(destination, 'User edit\n');
  review = await manager.change(entry.id, true);
  await assert.rejects(manager.change(entry.id, true, { mode: 'append', expectedToken: review.token }), /edited managed instruction/);
  assert.match(fs.readFileSync(destination, 'utf8'), /User edit/);
});

test('updating a newly installed scoped file keeps its header and removal deletes it', async t => {
  const { library, workspace, input, manager } = await fixture(t);
  const header = '---\napplyTo: "**/*.js"\n---\n';
  await importInstruction(library, input('code.instructions.md', `${header}Version one\n`));
  const entry = listInstructions(library)[0];
  await manager.change(entry.id, true);
  fs.writeFileSync(resolveInstruction(library, entry.id).file, `${header}Version two\n`);
  const review = await manager.change(entry.id, true);
  await manager.change(entry.id, true, { mode: 'append', expectedToken: review.token });
  const destination = path.join(workspace, '.github', 'instructions', 'code.instructions.md');
  assert.equal(fs.readFileSync(destination, 'utf8'), `${header}Version two\n`);
  await manager.change(entry.id, false);
  assert.equal(fs.existsSync(destination), false);
});

test('a different library entry cannot take over an installed instruction', async t => {
  const { library, workspace } = await fixture(t);
  const rootFile = path.join(library.coreDirectory(), 'AGENTS.md');
  const destination = path.join(workspace, 'AGENTS.md');
  fs.writeFileSync(rootFile, 'First library copy\n');
  fs.writeFileSync(destination, 'Original project text\n');
  const manager = new WorkspaceInstructions(library, workspace, 'agents');
  const first = listInstructions(library)[0];
  const review = await manager.change(first.id, true);
  await manager.change(first.id, true, { mode: 'overwrite', expectedToken: review.token });
  const replacement = path.join(library.coreDirectory(), 'instructions', 'AGENTS.md');
  fs.mkdirSync(path.dirname(replacement));
  fs.writeFileSync(replacement, 'Second library copy\n');
  const second = listInstructions(library)[0];
  await assert.rejects(manager.change(second.id, true), /Another library instruction owns/);
  await manager.change(first.id, false);
  assert.equal(fs.readFileSync(destination, 'utf8'), 'Original project text\n');
});

test('invalid instruction content does not hide other entries and cannot be installed', async t => {
  const { library, workspace } = await fixture(t);
  const root = library.coreDirectory();
  fs.writeFileSync(path.join(root, 'AGENTS.md'), Buffer.from([255]));
  fs.writeFileSync(path.join(root, 'CLAUDE.md'), 'Valid instruction\n');
  const manager = new WorkspaceInstructions(library, workspace, 'agents');
  const entries = (await manager.list()).instructions;
  assert.equal(entries.length, 2);
  const invalid = entries.find(entry => entry.destination === 'AGENTS.md');
  assert.match(invalid.error, /UTF-8/);
  assert.equal(entries.find(entry => entry.destination === 'CLAUDE.md').error, undefined);
  await assert.rejects(manager.change(invalid.id, true), /UTF-8/);
  assert.equal(fs.existsSync(path.join(workspace, 'AGENTS.md')), false);
});

test('stale overwrite choices and edited removals do not overwrite workspace or library changes', async t => {
  const { library, workspace, input, manager } = await fixture(t);
  await importInstruction(library, input('copilot-instructions.md', 'Library text\n'));
  const entry = listInstructions(library)[0];
  const destination = path.join(workspace, '.github', 'copilot-instructions.md');
  fs.mkdirSync(path.dirname(destination));
  fs.writeFileSync(destination, 'Project text\n');
  let review = await manager.change(entry.id, true);
  fs.writeFileSync(destination, 'Newer project text\n');
  await assert.rejects(manager.change(entry.id, true, { mode: 'overwrite', expectedToken: review.token }), /changed while choosing/);
  assert.equal(fs.readFileSync(destination, 'utf8'), 'Newer project text\n');
  review = await manager.change(entry.id, true);
  fs.writeFileSync(resolveInstruction(library, entry.id).file, 'Newer library text\n');
  await assert.rejects(manager.change(entry.id, true, { mode: 'overwrite', expectedToken: review.token }), /changed while choosing/);
  review = await manager.change(entry.id, true);
  await manager.change(entry.id, true, { mode: 'append', expectedToken: review.token });
  fs.writeFileSync(destination, 'Outside editor text\n');
  await assert.rejects(manager.change(entry.id, false), /was edited/);
  assert.equal(fs.readFileSync(destination, 'utf8'), 'Outside editor text\n');
});

test('instruction installation rolls back a failed manifest write and recovery accepts only instruction paths', async t => {
  const { library, workspace, input, manager } = await fixture(t);
  await importInstruction(library, input('AGENTS.md', '# Agents\n'));
  const entry = listInstructions(library)[0];
  const agents = new WorkspaceInstructions(library, workspace, 'agents');
  const rename = fs.renameSync;
  let failed = false;
  fs.renameSync = (from, to) => {
    if (!failed && to === agents.manifestFile) { failed = true; throw new Error('Injected manifest failure'); }
    return rename(from, to);
  };
  try { await assert.rejects(agents.change(entry.id, true), /rolled back/); }
  finally { fs.renameSync = rename; }
  assert.equal(fs.existsSync(path.join(workspace, 'AGENTS.md')), false);
  assert.equal(fs.existsSync(library.journalFile), false);
  const journal = library.journal(workspace);
  assert.equal(journal.resolve('workspace', 'AGENTS.md'), path.join(workspace, 'AGENTS.md'));
  assert.throws(() => journal.resolve('workspace', '.vscode/settings.json'), /Unsafe/);
  fs.writeFileSync(manager.manifestFile, JSON.stringify({ version: 1, files: {
    '../outside.md': { id: entry.id, hash: entry.revision, revision: entry.revision, original: null }
  } }));
  await assert.rejects(manager.list(), /Invalid managed instruction/);
});

test('library deletion preserves installed instructions and instruction imports reject invalid content and duplicates', async t => {
  const { library, workspace, input } = await fixture(t);
  await assert.rejects(importInstruction(library, input('AGENTS.md', Buffer.from([255]))), /UTF-8/);
  await assert.rejects(importInstruction(library, input('README.md', '# Not an instruction file\n')), /Choose AGENTS/);
  await importInstruction(library, input('AGENTS.md', '# Agents\n'));
  await assert.rejects(importInstruction(library, input('AGENTS.md', '# Duplicate\n')), /already contains/);
  const entry = listInstructions(library)[0];
  const manager = new WorkspaceInstructions(library, workspace, 'agents');
  await manager.change(entry.id, true);
  const installed = fs.readFileSync(path.join(workspace, 'AGENTS.md'));
  await removeInstruction(library, entry.id);
  assert.equal(listInstructions(library).length, 0);
  assert.equal((await manager.list()).installedInstructions[0].id, entry.id);
  assert.deepEqual(fs.readFileSync(path.join(workspace, 'AGENTS.md')), installed);
  await manager.change(entry.id, false);
  assert.equal(fs.existsSync(path.join(workspace, 'AGENTS.md')), false);
  assert.equal(hash(installed), entry.revision);
});
