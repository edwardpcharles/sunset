const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { pathToFileURL } = require('node:url');
const { Library, WorkspaceSkills, sourceSpec, metadata } = require('../extension/core');
const { hash } = require('../src/files');

async function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace skills-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const workspace = path.join(directory, 'workspace one');
  const other = path.join(directory, 'workspace two');
  fs.mkdirSync(workspace);
  fs.mkdirSync(other);
  const library = new Library(path.join(directory, 'storage'));
  const initial = await library.initialize('');
  return { directory, workspace, other, library, collection: initial.directory, manager: new WorkspaceSkills(library, workspace) };
}

function skill(directory, name = 'impeccable', extra = {}) {
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'SKILL.md'), `---\nname: ${name}\ndescription: Make interfaces clearer and easier to use.\n---\n\n# Review the interface\n\nRead the current UI first.\n`);
  for (const [file, bytes] of Object.entries(extra)) {
    const target = path.join(directory, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, bytes);
  }
}

function mockRepository(library, collection, populate) {
  const calls = [];
  const git = library.git.bind(library);
  library.git = async (args, options) => {
    calls.push(args);
    if (args[0] === 'clone') { populate(args.at(-1)); return ''; }
    if (args[0] === '-C' && args[1] !== collection && args.includes('rev-parse')) return 'b'.repeat(40);
    return git(args, options);
  };
  return calls;
}

async function author(library, repository) {
  await library.git(['-C', repository, 'config', 'user.name', 'Skill Manager Test']);
  await library.git(['-C', repository, 'config', 'user.email', 'fixture@example.invalid']);
}

async function ownedRemote(t) {
  const setup = await fixture(t);
  const { directory, library, collection } = setup;
  await author(library, collection);
  const bare = path.join(directory, 'owned-core.git');
  await library.git(['init', '--bare', '--initial-branch=main', bare]);
  const remote = pathToFileURL(bare).href;
  const git = library.git.bind(library);
  library.git = (args, options) => git(['-c', 'protocol.file.allow=always', ...args], options);
  await library.git(['-C', collection, 'remote', 'add', 'origin', remote]);
  const config = library.config();
  config.core.remote = remote;
  fs.writeFileSync(library.file, JSON.stringify(config));
  return { ...setup, bare, remote };
}

async function otherAuthor(setup) {
  const { directory, library, remote } = setup;
  const repository = path.join(directory, 'other author');
  await library.git(['clone', '--', remote, repository]);
  await author(library, repository);
  fs.writeFileSync(path.join(repository, 'README.md'), 'Updated on another machine\n');
  await library.git(['-C', repository, 'add', '--all']);
  await library.git(['-C', repository, 'commit', '-m', 'Fixture remote change\n\nCo-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>']);
  await library.git(['-C', repository, 'push', 'origin', 'main']);
  return repository;
}

test('library setup, installation, push and pull work without system Git on PATH', async t => {
  const keys = ['PATH', 'GIT_EXEC_PATH', 'LOCAL_GIT_DIRECTORY'];
  const saved = keys.map(key => process.env[key]);
  try {
    process.env.PATH = '';
    process.env.GIT_EXEC_PATH = path.join(os.tmpdir(), 'missing-system-git');
    process.env.LOCAL_GIT_DIRECTORY = path.join(os.tmpdir(), 'missing-local-git');
    const setup = await ownedRemote(t);
    const { library, manager } = setup;
    await library.createSkill('---\nname: bundled-git\ndescription: Test bundled Git.\n---\n# Test\n', { 'resource.txt': 'Bundled resource\n' });
    await manager.change(['bundled-git'], true);
    assert.equal(fs.readFileSync(manager.targetFile('bundled-git', 'resource.txt'), 'utf8'), 'Bundled resource\n');
    assert.equal((await library.syncNow()).pushed, true);
    await otherAuthor(setup);
    assert.equal((await library.syncNow()).pulled, true);
  } finally {
    keys.forEach((key, index) => {
      if (saved[index] === undefined) delete process.env[key];
      else process.env[key] = saved[index];
    });
  }
});

test('first sync requests a commit identity and saves it only in the selected library', async t => {
  const keys = ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'EMAIL'];
  const saved = keys.map(key => process.env[key]);
  try {
    for (const key of keys) delete process.env[key];
    const setup = await fixture(t);
    const globalConfig = path.join(setup.directory, 'empty.gitconfig');
    fs.writeFileSync(globalConfig, '[user]\n\tuseConfigOnly = true\n');
    process.env.GIT_CONFIG_GLOBAL = globalConfig;
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    let missing;
    await assert.rejects(setup.library.syncNow(), error => {
      missing = error;
      return error.code === 'GIT_IDENTITY_REQUIRED';
    });
    await assert.rejects(setup.library.setSyncIdentity('Author', 'author@example.invalid', 'stale'), /connection changed/);
    await setup.library.setSyncIdentity('Author', 'author@example.invalid', missing.configHash);
    assert.equal((await setup.library.syncNow()).committed, true);
    assert.equal(await setup.library.git(['-C', setup.collection, 'config', '--local', 'user.email']), 'author@example.invalid');
    assert.equal(fs.readFileSync(globalConfig, 'utf8'), '[user]\n\tuseConfigOnly = true\n');
  } finally {
    keys.forEach((key, index) => {
      if (saved[index] === undefined) delete process.env[key];
      else process.env[key] = saved[index];
    });
  }
});

test('disconnect preserves the repository and installations and permits reconnecting', async t => {
  const { library, collection, manager } = await fixture(t);
  const folder = path.join(collection, 'skills', 'disconnect');
  skill(folder, 'disconnect', { 'resource.bin': Buffer.from([0, 255, 1]) });
  await manager.change(['disconnect'], true);
  await author(library, collection);
  await library.syncNow();
  await library.git(['-C', collection, 'remote', 'add', 'origin', 'https://example.com/skills.git']);
  const head = await library.git(['-C', collection, 'rev-parse', 'HEAD']);
  const files = [path.join(collection, '.git', 'config'), path.join(folder, 'SKILL.md'),
    path.join(folder, 'resource.bin'), manager.manifestFile, manager.targetFile('disconnect', 'SKILL.md')];
  const snapshots = files.map(file => fs.readFileSync(file));
  const git = library.git.bind(library);
  library.git = async () => assert.fail('Disconnect must not run Git or contact the remote');
  await library.disconnect();
  assert.equal(new Library(library.storage).config(), null);
  assert.equal(fs.existsSync(library.file), true);
  for (let index = 0; index < files.length; index++) assert.deepEqual(fs.readFileSync(files[index]), snapshots[index]);
  library.git = git;
  assert.equal(await git(['-C', collection, 'rev-parse', 'HEAD']), head);
  await library.replaceConnection({ kind: 'local', directory: collection }, { expectedToken: null });
  assert.equal(library.coreDirectory(), fs.realpathSync(collection));
  assert.equal((await manager.list()).enabled[0].name, 'disconnect');
});

test('disconnect refuses an interrupted change without clearing its connection', async t => {
  const { library } = await fixture(t);
  const config = fs.readFileSync(library.file);
  fs.writeFileSync(library.journalFile, '{}');
  await assert.rejects(library.disconnect(), /Recover the interrupted library change/);
  assert.deepEqual(fs.readFileSync(library.file), config);
});

test('sidebar URL discovery is non-mutating and selected complete folders import from its pinned snapshot', async t => {
  const { library, collection, manager } = await fixture(t);
  const calls = mockRepository(library, collection, directory => {
    skill(path.join(directory, 'skills', 'ponytail'), 'ponytail', { 'scripts/check.js': 'Do not execute' });
    skill(path.join(directory, '.openclaw', 'skills', 'ponytail'), 'ponytail');
    fs.mkdirSync(path.join(directory, 'scripts'));
    fs.writeFileSync(path.join(directory, 'scripts', 'shared.js'), 'Shared helper');
  });
  const input = { url: 'https://github.com/DietrichGebert/ponytail' };
  const discovered = await library.discoverImport(input);
  assert.equal(discovered.skills.length, 2);
  assert.equal(discovered.skills[0].path, 'skills/ponytail');
  assert.equal(discovered.shared[0].path, 'scripts');
  assert.equal(library.catalog().length, 0);
  await assert.rejects(library.importSource(input, {
    expectedToken: 'stale',
    selectSkills: async () => ({ paths: ['skills/ponytail'], sharedPaths: [] })
  }), /connection changed/);
  const result = await library.importSource(input, {
    expectedToken: discovered.libraryToken,
    selectSkills: async ({ cached }) => {
      assert.equal(cached, true);
      return { paths: ['skills/ponytail'], sharedPaths: ['scripts'] };
    }
  });
  assert.deepEqual(result.names, ['ponytail']);
  const imported = library.catalog()[0];
  assert.ok(imported.files['scripts/check.js']);
  assert.ok(imported.files['_shared/scripts/shared.js']);
  assert.equal((await manager.list()).enabled.length, 0);
  assert.equal(calls.filter(args => args[0] === 'clone').length, 1);
  fs.rmSync(library.sourceDirectory(sourceSpec(input)), { recursive: true });
  const repeated = await library.discoverImport(input);
  assert.equal(repeated.alreadyPresent, true, 'An older import without a cache must not trigger an implicit author refresh');
  assert.equal(calls.filter(args => args[0] === 'clone').length, 1);
});

test('repository replacement guards dirty and stale reviews and preserves previous workspace copies', async t => {
  const { library, directory, collection, manager, workspace } = await fixture(t);
  await library.createSkill('---\nname: original\ndescription: An original skill.\n---\nOriginal\n');
  await manager.change(['original'], true);
  const oldId = library.catalog()[0].id;
  const next = path.join(directory, 'new library');
  let review = await library.connectionState();
  assert.equal(review.dirty, true);
  await assert.rejects(library.replaceConnection({ kind: 'create', directory: next }, { expectedToken: review.token }), /unsynced/);
  fs.writeFileSync(path.join(collection, 'README.md'), 'Changed while the warning was open');
  await assert.rejects(library.replaceConnection({ kind: 'create', directory: next }, { expectedToken: review.token, allowUnsynced: true }), /changed after review/);
  review = await library.connectionState();
  await library.replaceConnection({ kind: 'create', directory: next }, { expectedToken: review.token, allowUnsynced: true });
  assert.equal(library.coreDirectory(), fs.realpathSync(next));
  assert.equal(fs.readFileSync(path.join(collection, 'README.md'), 'utf8'), 'Changed while the warning was open');
  assert.ok(fs.existsSync(path.join(workspace, '.github', 'skills', 'original', 'SKILL.md')));
  await library.createSkill('---\nname: original\ndescription: A different library skill.\n---\nNew\n');
  const status = await manager.list();
  assert.equal(status.skills[0].enabled, false, 'Matching names must not adopt a different library installation');
  assert.equal(status.enabled[0].id, oldId);
  await manager.change([oldId], false);
  assert.equal((await manager.list()).enabled.length, 0);
  assert.ok(fs.existsSync(path.join(next, 'skills', 'original', 'SKILL.md')));
});

test('existing local library selection validates Git roots and failed connections keep the active library', async t => {
  const { library, directory, collection } = await fixture(t);
  const repository = path.join(directory, 'existing repository');
  await library.git(['init', '--initial-branch=main', repository]);
  skill(path.join(repository, 'skills', 'existing'), 'existing');
  const review = await library.connectionState();
  const options = { expectedToken: review.token, allowUnsynced: true };
  const includesRoot = error => {
    assert.ok(error.message.includes(fs.realpathSync(repository)));
    return true;
  };
  await assert.rejects(library.replaceConnection({ kind: 'local', directory }, options), /not a git repository/);
  await assert.rejects(library.replaceConnection({ kind: 'local', directory: path.join(repository, 'skills') }, options), includesRoot);
  await assert.rejects(library.replaceConnection({ kind: 'create', directory: repository }, options), /new or empty folder/);
  const nested = path.join(repository, 'new-library');
  await assert.rejects(library.validateNewLibraryParent(path.join(repository, 'skills')), includesRoot);
  await assert.rejects(library.replaceConnection({ kind: 'create', directory: nested }, options), /outside an existing Git repository/);
  assert.equal(fs.existsSync(nested), false, 'An invalid parent must not create the library folder');
  const git = library.git.bind(library);
  library.git = (args, opts) => args[0] === 'clone' ? Promise.reject(new Error('Simulated network failure')) : git(args, opts);
  await assert.rejects(library.replaceConnection({ kind: 'remote', url: 'https://example.invalid/skills.git' }, options), /network failure/);
  assert.equal(library.coreDirectory(), collection);
  const selectedRepository = process.platform === 'win32' ? repository.replace(/^[a-z]:/i, drive => drive.toLowerCase()) : repository;
  await library.replaceConnection({ kind: 'local', directory: selectedRepository }, options);
  assert.equal(new Library(library.storage).coreDirectory(), fs.realpathSync(selectedRepository));
  assert.equal(library.catalog()[0].name, 'existing');
  const id = library.catalog()[0].id;
  const same = await library.connectionState();
  const repeated = await library.replaceConnection({ kind: 'local', directory: repository }, { expectedToken: same.token, allowUnsynced: true });
  assert.equal(repeated.changed, false);
  assert.equal(library.catalog()[0].id, id, 'Selecting the current checkout preserves ownership identity');
});

test('failed local Git initialization removes only new empty folders', async t => {
  const { directory } = await fixture(t);
  const library = new Library(path.join(directory, 'other-storage'));
  const git = library.git.bind(library);
  library.git = (args, options) => args[0] === 'init' ? Promise.reject(new Error('Git init failed')) : git(args, options);
  const created = path.join(directory, 'new-library');
  await assert.rejects(library.replaceConnection({ kind: 'create', directory: created }, { expectedToken: null }), /Git init failed/);
  assert.equal(fs.existsSync(created), false);
  fs.mkdirSync(created);
  await assert.rejects(library.replaceConnection({ kind: 'create', directory: created }, { expectedToken: null }), /Git init failed/);
  assert.equal(fs.existsSync(created), true);
  fs.rmdirSync(created);
  library.git = (args, options) => {
    if (args[0] === 'init') {
      fs.writeFileSync(path.join(created, 'keep.txt'), 'keep');
      return Promise.reject(new Error('Git init failed'));
    }
    return git(args, options);
  };
  await assert.rejects(library.replaceConnection({ kind: 'create', directory: created }, { expectedToken: null }), /folder was preserved/);
  assert.equal(fs.readFileSync(path.join(created, 'keep.txt'), 'utf8'), 'keep');
});

test('remote replacement revalidates the old library after cloning and safely reuses the saved checkout', async t => {
  const { library, directory, collection } = await fixture(t);
  const authorRepo = path.join(directory, 'remote author');
  await library.git(['init', '--initial-branch=main', authorRepo]);
  await author(library, authorRepo);
  skill(path.join(authorRepo, 'skills', 'remote-skill'), 'remote-skill');
  await library.git(['-C', authorRepo, 'add', '--all']);
  await library.git(['-C', authorRepo, 'commit', '-m', 'Fixture remote skill\n\nCo-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>']);
  const url = 'https://example.invalid/owned-library.git';
  const git = library.git.bind(library);
  let clones = 0;
  library.git = async (args, options) => {
    if (args[0] !== 'clone') return git(args, options);
    clones++;
    const result = await git(['-c', 'protocol.file.allow=always', ...args.map(arg => arg === url ? authorRepo : arg)], options);
    await git(['-C', args.at(-1), 'remote', 'set-url', 'origin', url]);
    fs.writeFileSync(path.join(collection, 'README.md'), 'Edited while clone was running');
    return result;
  };
  const review = await library.connectionState();
  await assert.rejects(library.replaceConnection({ kind: 'remote', url }, { expectedToken: review.token, allowUnsynced: true }), /changed while connecting/);
  assert.equal(library.coreDirectory(), collection);
  const fresh = await library.connectionState();
  await library.replaceConnection({ kind: 'remote', url }, { expectedToken: fresh.token, allowUnsynced: true });
  assert.equal(library.config().core.url, url);
  assert.equal(library.config().core.remote, url);
  assert.equal(library.catalog()[0].name, 'remote-skill');
  assert.equal(clones, 1, 'A saved owned checkout must not be overwritten or implicitly refreshed');
});

test('locally known unpushed commits require switch approval or an explicitly reviewed sync', async t => {
  const { library, directory, collection } = await ownedRemote(t);
  await library.syncNow();
  fs.writeFileSync(path.join(collection, 'README.md'), 'Local commit not pushed');
  await library.git(['-C', collection, 'add', '--all']);
  await library.git(['-C', collection, 'commit', '-m', 'Fixture local change\n\nCo-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>']);
  const review = await library.connectionState();
  assert.equal(review.dirty, false);
  assert.equal(review.ahead, 1);
  assert.equal(review.unsynced, true);
  const next = path.join(directory, 'next library');
  await assert.rejects(library.replaceConnection({ kind: 'create', directory: next }, { expectedToken: review.token }), /unsynced/);
  await library.syncNow();
  const synced = await library.connectionState();
  assert.equal(synced.unsynced, false);
  await library.replaceConnection({ kind: 'create', directory: next }, { expectedToken: synced.token });
  assert.ok(fs.existsSync(path.join(collection, '.git')));
});

test('library-only author update and deletion preserve installed copies until explicitly changed', async t => {
  const { library, manager, workspace } = await fixture(t);
  let text = '---\nname: separate\ndescription: Separate library changes.\n---\nOriginal\n';
  library.fetchFile = async () => Buffer.from(text);
  await library.importSource({ url: 'https://example.invalid/SKILL.md' });
  await manager.change(['separate'], true);
  const installed = path.join(workspace, '.github', 'skills', 'separate', 'SKILL.md');
  text = text.replace('Original', 'Updated');
  assert.equal((await library.updateSkill('separate')).workspaceUpdated, false);
  assert.match(fs.readFileSync(installed, 'utf8'), /Original/);
  assert.equal((await manager.list()).skills[0].updateAvailable, true);
  await library.removeSkill('separate');
  assert.ok(fs.existsSync(installed));
  assert.equal((await manager.list()).enabled.length, 1);
  await manager.change(['separate'], false);
  assert.equal(fs.existsSync(installed), false);
});

test('blank setup creates a local Git collection and collection choices persist', async t => {
  const { library, collection } = await fixture(t);
  assert.ok(fs.existsSync(path.join(collection, '.git')));
  assert.equal(new Library(library.storage).config().core.type, 'local');
  await assert.rejects(library.initialize(''), /already exists/);
});

test('library skills are listed and enabled only in the selected workspace with all resources', async t => {
  const { collection, manager, library, workspace, other } = await fixture(t);
  skill(path.join(collection, 'design'), 'impeccable', {
    'helpers/check.js': 'throw Error("Setup must never execute me");\n',
    'assets/example.bin': Buffer.from([0, 1, 200, 255])
  });
  const found = await manager.list();
  assert.equal(found.skills.length, 1);
  assert.equal(found.skills[0].enabled, false);
  assert.equal(fs.existsSync(path.join(workspace, '.github')), false);
  const enabled = await manager.change([found.skills[0].id], true);
  assert.match(enabled.skills[0].instructions, /Review the interface/);
  assert.deepEqual(fs.readFileSync(path.join(workspace, '.github', 'skills', 'impeccable', 'assets', 'example.bin')), Buffer.from([0, 1, 200, 255]));
  assert.equal((await new WorkspaceSkills(library, other).list()).skills[0].enabled, false);
  assert.equal(fs.existsSync(path.join(other, '.github')), false);
  assert.equal((await new WorkspaceSkills(library, workspace).list()).skills[0].enabled, true);
  await manager.change(['impeccable'], false);
  assert.ok(fs.existsSync(path.join(collection, 'design', 'SKILL.md')));
});

test('source updates are reported without changing enabled copies, and refresh removes obsolete resources', async t => {
  const { collection, manager, workspace } = await fixture(t);
  const source = path.join(collection, 'design');
  skill(source, 'impeccable', { 'old.txt': 'old' });
  await manager.change(['impeccable'], true);
  fs.unlinkSync(path.join(source, 'old.txt'));
  fs.writeFileSync(path.join(source, 'new.txt'), 'new');
  assert.equal((await manager.list()).skills[0].updateAvailable, true);
  assert.ok(fs.existsSync(path.join(workspace, '.github', 'skills', 'impeccable', 'old.txt')));
  await manager.change(['impeccable'], true);
  assert.equal(fs.existsSync(path.join(workspace, '.github', 'skills', 'impeccable', 'old.txt')), false);
  assert.equal((await manager.list()).skills[0].updateAvailable, false);
});

test('missing and edited installation files are reported without overwriting edits', async t => {
  const { collection, manager, workspace } = await fixture(t);
  skill(path.join(collection, 'design'), 'impeccable', { 'resource.txt': 'original' });
  await manager.change(['impeccable'], true);
  const target = path.join(workspace, '.github', 'skills', 'impeccable');
  fs.unlinkSync(path.join(target, 'SKILL.md'));
  let state = await manager.list();
  assert.equal(state.skills[0].missingFiles, true);
  assert.equal(state.enabled[0].missingFiles, true);
  await manager.change(['impeccable'], true);
  assert.equal((await manager.list()).skills[0].missingFiles, false);
  fs.writeFileSync(path.join(target, 'resource.txt'), 'my edit');
  state = await manager.list();
  assert.equal(state.skills[0].modifiedFiles, true);
  await assert.rejects(manager.change(['impeccable'], true), /was edited/);
  assert.equal(fs.readFileSync(path.join(target, 'resource.txt'), 'utf8'), 'my edit');
});

test('a repository-root skill excludes Git metadata and supports YAML multiline descriptions', async t => {
  const { collection, manager, workspace } = await fixture(t);
  skill(collection, 'root-skill');
  fs.writeFileSync(path.join(collection, 'SKILL.md'), '---\nname: root-skill\ndescription: >-\n  A multiline\n  description.\n---\n# Root skill\n');
  const found = (await manager.list()).skills[0];
  assert.equal(found.description, 'A multiline description.');
  await manager.change([found.id], true);
  assert.equal(fs.existsSync(path.join(workspace, '.github', 'skills', 'root-skill', '.git')), false);
  assert.ok(fs.existsSync(path.join(workspace, '.github', 'skills', 'root-skill', 'SKILL.md')));
});

test('unmanaged and edited files are not overwritten or removed; unrelated additions survive disable', async t => {
  const { collection, manager, workspace } = await fixture(t);
  skill(path.join(collection, 'design'));
  const target = path.join(workspace, '.github', 'skills', 'impeccable');
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(target, 'SKILL.md'), 'My own skill');
  await assert.rejects(manager.change(['impeccable'], true), /Unmanaged file conflict/);
  fs.unlinkSync(path.join(target, 'SKILL.md'));
  await manager.change(['impeccable'], true);
  fs.appendFileSync(path.join(target, 'SKILL.md'), '\nUser edit');
  await assert.rejects(manager.change(['impeccable'], false), /was edited/);
  const original = await manager.inspect('impeccable');
  fs.writeFileSync(path.join(target, 'SKILL.md'), original.instructions);
  fs.writeFileSync(path.join(target, 'my-notes.txt'), 'Keep me');
  await manager.change(['impeccable'], false);
  assert.equal(fs.readFileSync(path.join(target, 'my-notes.txt'), 'utf8'), 'Keep me');
});

test('ambiguous names and batch conflicts make no partial installations', async t => {
  const { collection, manager, workspace } = await fixture(t);
  skill(path.join(collection, 'one'));
  skill(path.join(collection, 'two'));
  skill(path.join(collection, 'other'), 'testing');
  await assert.rejects(manager.change(['impeccable'], true), /Ambiguous/);
  const all = (await manager.list()).skills;
  await assert.rejects(manager.change(all.filter(item => item.name === 'impeccable').map(item => item.id), true), /same destination/);
  const unmanaged = path.join(workspace, '.github', 'skills', 'testing');
  fs.mkdirSync(unmanaged, { recursive: true });
  fs.writeFileSync(path.join(unmanaged, 'SKILL.md'), 'Do not touch');
  await assert.rejects(manager.change([all.find(item => item.name === 'impeccable').id, 'testing'], true), /Unmanaged/);
  assert.equal(fs.existsSync(path.join(workspace, '.github', 'skills', 'impeccable', 'SKILL.md')), false);
});

test('imports stay pinned until a library update and workspace copies change only when explicitly applied', async t => {
  const { library, manager, collection, workspace, other } = await fixture(t);
  let bytes = Buffer.from('---\nname: typography\ndescription: Review type.\n---\n# First revision\n');
  let downloads = 0;
  library.fetchFile = async () => { downloads++; return bytes; };
  const result = await library.importSource({ url: 'https://example.test/typography/SKILL.md' });
  assert.equal(result.enabled, false);
  assert.match(result.warning, /instructions only/);
  const coreFile = path.join(collection, 'skills', 'typography', 'SKILL.md');
  assert.ok(fs.existsSync(coreFile));
  assert.equal((await library.importSource({ url: 'https://example.test/typography/SKILL.md' })).alreadyPresent, true);
  assert.equal((await manager.list()).skills[0].enabled, false);
  await manager.change(['typography'], true);
  await new WorkspaceSkills(library, other).change(['typography'], true);
  bytes = Buffer.from(bytes.toString().replace('First revision', 'Second revision'));
  await author(library, collection);
  const resultSync = await library.syncNow();
  assert.equal(resultSync.upstreamsChecked, false);
  assert.equal(downloads, 1);
  assert.match(fs.readFileSync(coreFile, 'utf8'), /First revision/);
  const updated = await library.updateSkill('typography');
  assert.equal(updated.workspaceUpdated, false);
  assert.equal(downloads, 2);
  assert.match(fs.readFileSync(coreFile, 'utf8'), /Second revision/);
  assert.match(fs.readFileSync(path.join(workspace, '.github', 'skills', 'typography', 'SKILL.md'), 'utf8'), /First revision/);
  assert.match(fs.readFileSync(path.join(other, '.github', 'skills', 'typography', 'SKILL.md'), 'utf8'), /First revision/);
  await manager.change(['typography'], true);
  assert.match(fs.readFileSync(path.join(workspace, '.github', 'skills', 'typography', 'SKILL.md'), 'utf8'), /Second revision/);
  assert.match(fs.readFileSync(path.join(other, '.github', 'skills', 'typography', 'SKILL.md'), 'utf8'), /First revision/);
});

test('Git import records author path, ref and commit in the owned library without refreshing on list or sync', async t => {
  const { library, manager, collection } = await fixture(t);
  const calls = [];
  const git = library.git.bind(library);
  library.git = async (args, options) => {
    calls.push(args);
    if (args[0] === 'clone') {
      skill(path.join(args.at(-1), 'skills', 'design'));
      skill(path.join(args.at(-1), 'other'), 'not-selected');
      return '';
    }
    if (args[0] === '-C' && args[1] !== collection && args.includes('rev-parse')) return 'a'.repeat(40);
    return git(args, options);
  };
  await library.importSource({ url: 'https://github.com/example/skills.git', skill_path: 'skills/design', ref: 'main' });
  assert.equal((await manager.list()).skills.length, 1);
  assert.ok(calls[0].includes('--no-recurse-submodules'));
  assert.ok(calls[0].includes('--branch'));
  await author(library, collection);
  await library.syncNow();
  const entry = (await manager.list()).skills[0];
  assert.equal(entry.upstream.ref, 'main');
  assert.equal(entry.upstream.skillPath, 'skills/design');
  assert.equal(entry.upstream.commit, 'a'.repeat(40));
  assert.ok(fs.existsSync(path.join(collection, 'skills', 'impeccable', 'SKILL.md')));
  assert.equal(calls.filter(args => args[0] === 'clone').length, 1);
  assert.equal(calls.some(args => args.includes('pull')), false);
});

test('library author update protects local library edits and rolls back failed writes without touching workspace edits', async t => {
  const { library, manager, collection, workspace } = await fixture(t);
  let bytes = Buffer.from('---\nname: typography\ndescription: Review type.\n---\n# Original\n');
  library.fetchFile = async () => bytes;
  await library.importSource({ url: 'https://example.test/SKILL.md' });
  await manager.change(['typography'], true);
  const coreFile = path.join(collection, 'skills', 'typography', 'SKILL.md');
  const installed = path.join(workspace, '.github', 'skills', 'typography', 'SKILL.md');
  const provenanceFile = path.join(collection, '.workspace-skills', 'provenance.json');
  const originalProvenance = fs.readFileSync(provenanceFile);
  const original = fs.readFileSync(coreFile);
  bytes = Buffer.from(bytes.toString().replace('Original', 'Updated'));
  fs.appendFileSync(installed, '\nMy workspace edit');
  fs.appendFileSync(coreFile, '\nMy core edit');
  await assert.rejects(library.updateSkill('typography'), /Core library.*local edits/);
  fs.writeFileSync(coreFile, original);
  const rename = fs.renameSync;
  let injected = false;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (!injected && to === provenanceFile) { injected = true; throw Error('Injected provenance failure'); }
    return rename(from, to);
  });
  await assert.rejects(library.updateSkill('typography'), /rolled back/);
  assert.deepEqual(fs.readFileSync(coreFile), original);
  assert.deepEqual(fs.readFileSync(provenanceFile), originalProvenance);
  assert.match(fs.readFileSync(installed, 'utf8'), /My workspace edit/);
  await library.updateSkill('typography');
  assert.match(fs.readFileSync(coreFile, 'utf8'), /Updated/);
  assert.match(fs.readFileSync(installed, 'utf8'), /My workspace edit/);
  await assert.rejects(manager.change(['typography'], true), /was edited/);
  fs.writeFileSync(installed, original);
  await manager.change(['typography'], true);
  assert.match(fs.readFileSync(installed, 'utf8'), /Updated/);
});

test('repository discovery selects canonical duplicates and adds remaining skills from a pinned snapshot without refetching', async t => {
  const { library, collection } = await fixture(t);
  const calls = mockRepository(library, collection, directory => {
    skill(path.join(directory, 'skills', 'design'), 'design', { 'scripts/check.js': 'never execute' });
    skill(path.join(directory, '.openclaw', 'skills', 'design'), 'design');
    skill(path.join(directory, 'skills', 'review'), 'review');
  });
  const input = { url: 'https://example.test/skill-repository.git' };
  const first = await library.importSource(input, { selectSkills: async ({ skills, cached }) => {
    assert.equal(cached, false);
    assert.equal(skills.length, 3);
    assert.equal(skills[0].path, 'skills/design');
    return { paths: ['skills/design'], sharedPaths: [] };
  } });
  assert.deepEqual(first.names, ['design']);
  const second = await library.importSource(input, { selectSkills: async ({ skills, cached }) => {
    assert.equal(cached, true);
    assert.equal(skills.find(item => item.path === 'skills/design').inLibrary, true);
    return { paths: ['skills/review'], sharedPaths: [] };
  } });
  assert.deepEqual(second.names, ['review']);
  assert.equal(calls.filter(args => args[0] === 'clone').length, 1);
  assert.equal(library.catalog().length, 2);
  assert.equal(library.catalog().find(item => item.name === 'design').provenance.upstream.skillPath, 'skills/design');
  assert.ok(fs.existsSync(path.join(collection, 'skills', 'design', 'scripts', 'check.js')));
});

test('cancelled or conflicting discovery selections leave no library changes or new download cache', async t => {
  const { library, collection } = await fixture(t);
  mockRepository(library, collection, directory => {
    skill(path.join(directory, 'skills', 'design'), 'design');
    skill(path.join(directory, '.openclaw', 'skills', 'design'), 'design');
  });
  const input = { url: 'https://example.test/duplicates.git' };
  assert.equal((await library.importSource(input, { selectSkills: async () => null })).cancelled, true);
  assert.equal(fs.existsSync(library.sourceDirectory(sourceSpec(input))), false);
  await assert.rejects(library.importSource(input, { selectSkills: async () => ({ paths: ['skills/design', '.openclaw/skills/design'], sharedPaths: [] }) }), /duplicate names/);
  await assert.rejects(library.importSource(input, { selectSkills: async () => ({ paths: ['../outside'], sharedPaths: [] }) }), /discovered skill/);
  assert.equal(library.catalog().length, 0);
  assert.equal(fs.existsSync(path.join(collection, '.workspace-skills', 'provenance.json')), false);
  assert.equal(fs.existsSync(library.sourceDirectory(sourceSpec(input))), false);
});

test('complete large skills import from Git or local folders and retain rollback beyond the former journal limit', async t => {
  const { library, collection, manager, workspace } = await fixture(t);
  const bytes = Buffer.alloc(25 * 1024 * 1024, 170);
  const input = { url: 'https://example.test/large-skill.git' };
  mockRepository(library, collection, directory => {
    const root = path.join(directory, 'skills', 'large');
    skill(root, 'large', { 'assets/large.bin': bytes });
    for (let index = 0; index < 1000; index++) fs.writeFileSync(path.join(root, `resource-${index}.txt`), 'resource');
  });
  const discovered = await library.discoverImport(input);
  assert.equal(discovered.skills[0].files, 1002);
  await library.importSource(input, {
    expectedToken: discovered.libraryToken,
    selectSkills: async () => ({ paths: ['skills/large'], sharedPaths: [] })
  });
  const coreFile = path.join(collection, 'skills', 'large', 'assets', 'large.bin');
  assert.deepEqual(fs.readFileSync(coreFile), bytes);
  const localLibrary = new Library(path.join(path.dirname(workspace), 'local-storage'));
  await localLibrary.initialize('');
  await localLibrary.importFolder(path.dirname(path.dirname(coreFile)));
  assert.equal(localLibrary.catalog()[0].files['resource-999.txt'].bytes.toString(), 'resource');
  await manager.change(['large'], true);
  const installed = path.join(workspace, '.github', 'skills', 'large', 'assets', 'large.bin');
  fs.writeFileSync(coreFile, Buffer.from('new library revision'));
  const rename = fs.renameSync;
  let injected = false;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (!injected && to === manager.manifestFile) { injected = true; throw Error('Injected manifest failure'); }
    return rename(from, to);
  });
  await assert.rejects(manager.change(['large'], true), /rolled back/);
  assert.equal(injected, true);
  assert.deepEqual(fs.readFileSync(installed), bytes);
  await manager.change(['large'], false);
  assert.equal(fs.existsSync(installed), false);
  await localLibrary.removeSkill('large');
  assert.equal(localLibrary.catalog().length, 0);
});

test('large optional shared helpers are available for complete-folder consolidation', async t => {
  const { library, collection } = await fixture(t);
  mockRepository(library, collection, directory => {
    skill(path.join(directory, 'skills', 'small'), 'small');
    fs.mkdirSync(path.join(directory, 'scripts'));
    const file = path.join(directory, 'scripts', 'large.bin');
    fs.writeFileSync(file, '');
    fs.truncateSync(file, 16 * 1024 * 1024 + 1);
  });
  const result = await library.importSource({ url: 'https://example.test/large-helpers.git' }, { selectSkills: async ({ shared }) => {
    assert.equal(shared[0].path, 'scripts');
    assert.equal(shared[0].issue, undefined);
    assert.equal(shared[0].bytes, 16 * 1024 * 1024 + 1);
    return { paths: ['skills/small'], sharedPaths: ['scripts'] };
  } });
  assert.deepEqual(result.names, ['small']);
  assert.equal(fs.statSync(path.join(collection, 'skills', 'small', '_shared', 'scripts', 'large.bin')).size, 16 * 1024 * 1024 + 1);
});

test('shared helper consolidation preserves full resources, repoints explicit instruction paths, and reapplies on author update', async t => {
  const { library, collection, manager, workspace } = await fixture(t);
  let version = 'one';
  let includeHelpers = true;
  mockRepository(library, collection, directory => {
    const source = path.join(directory, 'skills', 'design');
    skill(source, 'design', { 'assets/example.bin': Buffer.from([8, 200]) });
    fs.appendFileSync(path.join(source, 'SKILL.md'), '\n[Check](../../scripts/check.js)\n`../../scripts/check.js`\nRun `node ../../scripts/check.js` after reviewing dependencies.\n');
    if (!includeHelpers) return;
    fs.mkdirSync(path.join(directory, 'scripts', 'lib'), { recursive: true });
    fs.writeFileSync(path.join(directory, 'scripts', 'check.js'), `// ${version}\nrequire("./lib/helper");`);
    fs.writeFileSync(path.join(directory, 'scripts', 'lib', 'helper.js'), 'throw Error("Never execute");');
    if (process.platform !== 'win32') fs.chmodSync(path.join(directory, 'scripts', 'check.js'), 0o700);
  });
  const result = await library.importSource({ url: 'https://example.test/helpers.git' }, { selectSkills: async ({ shared }) => {
    assert.deepEqual(shared.map(item => item.path), ['scripts']);
    assert.equal(shared[0].files, 2);
    return { paths: ['skills/design'], sharedPaths: ['scripts'] };
  } });
  assert.equal(result.consolidation[0].repointed.length, 2);
  assert.match(result.warning, /runtime paths.*manual review/);
  const installed = library.catalog()[0];
  assert.match(installed.instructions, /\[Check\]\(\.\/_shared\/scripts\/check\.js\)/);
  assert.match(installed.instructions, /`node \.\.\/\.\.\/scripts\/check\.js`/);
  assert.ok(installed.files['_shared/scripts/lib/helper.js']);
  assert.deepEqual(installed.files['assets/example.bin'].bytes, Buffer.from([8, 200]));
  await manager.change(['design'], true);
  version = 'two';
  await library.updateSkill('design');
  const helper = path.join(workspace, '.github', 'skills', 'design', '_shared', 'scripts', 'check.js');
  assert.match(fs.readFileSync(helper, 'utf8'), /one/);
  await manager.change(['design'], true);
  assert.match(fs.readFileSync(helper, 'utf8'), /two/);
  if (process.platform !== 'win32') assert.ok(fs.statSync(helper).mode & 0o100);
  assert.deepEqual(library.catalog()[0].provenance.consolidation.sharedPaths, ['scripts']);
  includeHelpers = false;
  await assert.rejects(library.updateSkill('design'), /Shared helper folder is missing/);
  assert.match(fs.readFileSync(helper, 'utf8'), /two/);
  assert.match(library.catalog()[0].files['_shared/scripts/check.js'].bytes.toString(), /two/);
});

test('authored skills are created in the core library without an upstream, enablement, commit or push', async t => {
  const { library, manager, collection } = await fixture(t);
  const instructions = '---\nname: my-review\ndescription: My review checklist.\n---\n# Review\n';
  const created = await library.createSkill(instructions, { 'helper.js': 'throw Error("Never run during installation");' });
  assert.equal(created.enabled, false);
  assert.ok(fs.existsSync(path.join(collection, 'skills', 'my-review', 'helper.js')));
  assert.equal((await manager.list()).skills[0].upstream, null);
  await assert.rejects(library.updateSkill('my-review'), /no recorded upstream/);
  await assert.rejects(library.createSkill(instructions), /already exists/);
});

test('upstream updates tolerate Git checkout line-ending conversions but not actual text edits', async t => {
  const { library, collection } = await fixture(t);
  let bytes = Buffer.from('---\nname: portable\ndescription: Portable text.\n---\n# Original\n');
  library.fetchFile = async () => bytes;
  await library.importSource({ url: 'https://author.test/portable/SKILL.md' });
  const file = path.join(collection, 'skills', 'portable', 'SKILL.md');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/\n/g, '\r\n'));
  bytes = Buffer.from(bytes.toString().replace('Original', 'Updated'));
  assert.equal((await library.updateSkill('portable')).updated, true);
  fs.appendFileSync(file, '\nMy own change');
  await assert.rejects(library.updateSkill('portable'), /local edits/);
});
test('previous-preview cached imports migrate into the core without downloading and keep workspace ownership aliases', async t => {
  const { library, manager, collection, workspace } = await fixture(t);
  const core = library.config().core;
  const source = sourceSpec({ url: 'https://example.test/design/SKILL.md' });
  skill(library.sourceDirectory(source), 'migrated');
  fs.writeFileSync(library.file, JSON.stringify({ version: 1, sources: [core, source] }));
  const legacy = (await manager.list()).skills[0];
  await assert.rejects(manager.change([legacy.id], true), /Migrate Older Library/);
  library.fetchFile = async () => { throw Error('Migration must not download'); };
  const result = await library.migrate();
  assert.equal(result.upstreamChecked, false);
  assert.ok(fs.existsSync(path.join(collection, 'skills', 'migrated', 'SKILL.md')));
  assert.ok(fs.existsSync(library.sourceDirectory(source)));
  await manager.change([legacy.id], true);
  assert.ok(fs.existsSync(path.join(workspace, '.github', 'skills', 'migrated', 'SKILL.md')));
});

test('core sync commits provenance remotely without refreshing skill authors', async t => {
  const { library, collection, bare } = await ownedRemote(t);
  let downloads = 0;
  library.fetchFile = async () => { downloads++; return Buffer.from('---\nname: imported\ndescription: An imported skill.\n---\n# Pinned\n'); };
  await library.importSource({ url: 'https://author.test/SKILL.md' });
  assert.equal(await library.git(['-C', collection, 'rev-parse', '--verify', '--quiet', 'HEAD'], { allowExitCodes: [1] }), null);
  assert.equal(await library.git(['--git-dir', bare, 'show-ref', '--verify', '--quiet', 'refs/heads/main'], { allowExitCodes: [1] }), null);
  const result = await library.syncNow();
  assert.equal(result.pushed, true);
  assert.equal(downloads, 1);
  const provenance = JSON.parse(await library.git(['--git-dir', bare, 'show', 'main:.workspace-skills/provenance.json']));
  assert.equal(provenance.skills['skills/imported'].upstream.url, 'https://author.test/SKILL.md');
  assert.match(await library.git(['--git-dir', bare, 'log', '-1', '--format=%B']), /Co-authored-by: Copilot/);
  const files = await library.git(['--git-dir', bare, 'ls-tree', '-r', '--name-only', 'main']);
  assert.doesNotMatch(files, /library\.json|sync-previews|workspace-skills\.json/);
});

test('direct sync pushes large changes without creating review files and retries failed pushes', async t => {
  const { library, collection, bare } = await ownedRemote(t);
  const size = 51 * 1024 * 1024;
  fs.writeFileSync(path.join(collection, 'large.txt'), Buffer.alloc(size, 'x'));
  const git = library.git.bind(library);
  library.git = (args, options) => args.includes('push') ? Promise.reject(new Error('Injected push failure')) : git(args, options);
  const failed = await library.syncNow();
  assert.equal(failed.ok, false);
  assert.equal(failed.committed, true);
  library.git = git;
  const result = await library.syncNow();
  assert.equal(result.pushed, true);
  assert.equal(result.commit, failed.commit);
  assert.equal(Number(await library.git(['--git-dir', bare, 'cat-file', '-s', 'main:large.txt'])), size);
  assert.equal(fs.existsSync(path.join(library.storage, 'sync-previews')), false);
  assert.equal((await library.syncNow()).upToDate, true);
});

test('direct sync merges conflicting histories only after the user chooses Merge', async t => {
  const setup = await ownedRemote(t);
  const { library, collection, bare } = setup;
  await library.syncNow();
  await otherAuthor(setup);
  fs.writeFileSync(path.join(collection, 'local.txt'), 'Local work\n');
  let conflict;
  await assert.rejects(library.syncNow(), error => {
    assert.equal(error.code, 'SYNC_CONFLICT');
    conflict = error;
    return true;
  });
  const result = await library.syncNow({ resolution: 'merge', expectedRemote: conflict.remoteHead });
  assert.equal(result.pushed, true);
  assert.match(fs.readFileSync(path.join(collection, 'README.md'), 'utf8'), /another machine/);
  assert.equal(await library.git(['--git-dir', bare, 'show', 'main:local.txt']), 'Local work');
});

test('direct sync force push replaces remote history only with an unchanged lease', async t => {
  const setup = await ownedRemote(t);
  const { library, collection, bare } = setup;
  await library.syncNow();
  const original = await library.git(['-C', collection, 'rev-parse', 'HEAD']);
  await otherAuthor(setup);
  fs.writeFileSync(path.join(collection, 'local.txt'), 'Local work\n');
  let conflict;
  await assert.rejects(library.syncNow(), error => { conflict = error; return error.code === 'SYNC_CONFLICT'; });
  assert.equal(await library.git(['-C', collection, 'rev-parse', 'HEAD']), original);
  await assert.rejects(library.syncNow({ resolution: 'force-push', expectedRemote: original }), /remote changed/);
  assert.equal(await library.git(['-C', collection, 'rev-parse', 'HEAD']), original);
  const git = library.git.bind(library);
  library.git = async (args, options) => {
    if (args.includes('push')) await git(['--git-dir', bare, 'update-ref', 'refs/heads/main', original]);
    return git(args, options);
  };
  const failed = await library.syncNow({ resolution: 'force-push', expectedRemote: conflict.remoteHead });
  assert.equal(failed.pushed, false);
  assert.equal(await git(['--git-dir', bare, 'rev-parse', 'main']), original);
  library.git = git;
  await git(['--git-dir', bare, 'update-ref', 'refs/heads/main', conflict.remoteHead]);
  const result = await library.syncNow({ resolution: 'force-push', expectedRemote: conflict.remoteHead });
  assert.equal(result.pushed, true);
  assert.equal(await git(['--git-dir', bare, 'rev-parse', 'main']), result.commit);
  assert.equal(await git(['--git-dir', bare, 'show', 'main:local.txt']), 'Local work');
});

test('a merge with file conflicts does not push or silently stage conflict markers', async t => {
  const setup = await ownedRemote(t);
  const { library, collection, bare } = setup;
  await library.syncNow();
  await otherAuthor(setup);
  fs.writeFileSync(path.join(collection, 'README.md'), 'My conflicting text\n');
  let conflict;
  await assert.rejects(library.syncNow(), error => { conflict = error; return error.code === 'SYNC_CONFLICT'; });
  const result = await library.syncNow({ resolution: 'merge', expectedRemote: conflict.remoteHead });
  assert.equal(result.ok, false);
  assert.equal(result.pushed, false);
  assert.equal(await library.git(['--git-dir', bare, 'rev-parse', 'main']), conflict.remoteHead);
  await assert.rejects(library.syncNow(), /existing merge conflicts/);
});

test('direct sync rejects a file changed between capture and revalidation', async t => {
  const { library, collection } = await ownedRemote(t);
  await library.syncNow();
  const file = path.join(collection, 'my.txt');
  fs.writeFileSync(file, 'Initial edit\n');
  const git = library.git.bind(library);
  let changed = false;
  library.git = async (args, options) => {
    const result = await git(args, options);
    if (!changed && args.includes('--stage')) {
      changed = true;
      fs.appendFileSync(file, 'Newer edit\n');
    }
    return result;
  };
  await assert.rejects(library.syncNow(), /changed during sync/);
  assert.match(fs.readFileSync(file, 'utf8'), /Newer edit/);
});

test('direct sync rejects staging-only changes without changing the index, worktree or HEAD', async t => {
  const { library, collection } = await fixture(t);
  await author(library, collection);
  await library.syncNow();
  const git = args => library.git(['-C', collection, ...args]);
  const file = path.join(collection, 'README.md');
  fs.writeFileSync(file, 'staged-one\n');
  await git(['add', '--', 'README.md']);
  fs.writeFileSync(file, 'working-tree\n');
  const status = await git(['status', '--porcelain']);
  const head = await git(['rev-parse', 'HEAD']);
  const originalGit = library.git.bind(library);
  let index;
  library.git = async (args, options) => {
    const result = await originalGit(args, options);
    if (!index && args.includes('--stage')) {
      fs.writeFileSync(file, 'staged-two\n');
      await originalGit(['-C', collection, 'add', '--', 'README.md']);
      fs.writeFileSync(file, 'working-tree\n');
      index = fs.readFileSync(path.join(collection, '.git', 'index'));
    }
    return result;
  };
  await assert.rejects(library.syncNow(), /changed during sync/);
  library.git = originalGit;
  assert.equal(await git(['status', '--porcelain']), status, 'Status alone cannot distinguish the staged changes');
  assert.equal(await git(['rev-parse', 'HEAD']), head);
  assert.deepEqual(fs.readFileSync(path.join(collection, '.git', 'index')), index);
  assert.equal(await git(['show', ':README.md']), 'staged-two');
  assert.equal(fs.readFileSync(file, 'utf8'), 'working-tree\n');
  assert.equal((await library.syncNow()).committed, true);
  assert.equal(await git(['show', 'HEAD:README.md']), 'working-tree');
});

test('clean incoming core changes fast-forward without touching workspace copies', async t => {
  const setup = await ownedRemote(t);
  const { library, collection, workspace } = setup;
  await library.syncNow();
  await otherAuthor(setup);
  const applied = await library.syncNow();
  assert.equal(applied.pulled, true);
  assert.match(fs.readFileSync(path.join(collection, 'README.md'), 'utf8'), /another machine/);
  assert.equal(fs.existsSync(path.join(workspace, '.github')), false);
});

test('divergent owned-library histories stop instead of merging or force-pushing', async t => {
  const setup = await ownedRemote(t);
  const { library, collection } = setup;
  await library.syncNow();
  await otherAuthor(setup);
  fs.writeFileSync(path.join(collection, 'local.txt'), 'Local commit\n');
  await library.git(['-C', collection, 'add', '--all']);
  await library.git(['-C', collection, 'commit', '-m', 'Fixture local change\n\nCo-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>']);
  const before = await library.git(['-C', collection, 'rev-parse', 'HEAD']);
  await assert.rejects(library.syncNow(), /histories diverged/);
  assert.equal(await library.git(['-C', collection, 'rev-parse', 'HEAD']), before);
});

test('a failed push reports the saved local commit and a retry pushes without a duplicate commit', async t => {
  const { library, collection } = await ownedRemote(t);
  const git = library.git.bind(library);
  library.git = async (args, options) => {
    if (args.includes('push')) throw Error('Injected push failure');
    return git(args, options);
  };
  const result = await library.syncNow();
  assert.equal(result.ok, false);
  assert.equal(result.committed, true);
  assert.match(result.error, /saved locally/);
  library.git = git;
  assert.equal((await library.syncNow()).pushed, true);
  assert.equal(await library.git(['-C', collection, 'rev-parse', 'HEAD']), result.commit);
});

test('connecting a core remote does not push, and local-only libraries support local commits', async t => {
  const { library, collection } = await fixture(t);
  await author(library, collection);
  const committed = await library.syncNow();
  assert.equal(committed.committed, true);
  assert.equal(committed.pushed, false);
  const connected = await library.connectRemote('https://owned.test/skills.git');
  assert.equal(connected.pushed, false);
  await assert.rejects(library.connectRemote('https://owned.test/another.git'), /already has an origin/);
});

test('unsafe sources, malformed metadata, traversal and symlink resources fail explicitly', async t => {
  const { collection, manager, directory } = await fixture(t);
  assert.throws(() => sourceSpec({ url: 'https://token@github.com/org/repo' }), /credentials/);
  assert.throws(() => sourceSpec({ url: 'file:///tmp/repo' }), /HTTPS or SSH/);
  assert.throws(() => sourceSpec({ url: 'https://example.test/repo', skill_path: '../outside' }), /traversal/);
  assert.throws(() => metadata('---\nname: A BAD NAME\ndescription: test\n---\n', 'test'), /lowercase/);
  const root = path.join(collection, 'design');
  skill(root);
  fs.symlinkSync(directory, path.join(root, 'outside'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(manager.list(), /symlink\/junction/);
});

test('ordinary write errors roll back the whole selected change', async t => {
  const { collection, manager, workspace } = await fixture(t);
  skill(path.join(collection, 'design'), 'impeccable', { 'resource.txt': 'resource' });
  const rename = fs.renameSync;
  let failed = false;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (!failed && to.endsWith('resource.txt')) { failed = true; throw Error('Injected disk error'); }
    return rename(from, to);
  });
  await assert.rejects(manager.change(['impeccable'], true), /rolled back/);
  assert.equal(fs.existsSync(path.join(workspace, '.github', 'skills', 'impeccable', 'SKILL.md')), false);
  assert.equal(fs.existsSync(manager.manifestFile), false);
  assert.equal(fs.existsSync(manager.journalFile), false);
});

test('edits made after the journal is saved are not overwritten', async t => {
  const { collection, manager, workspace } = await fixture(t);
  skill(path.join(collection, 'design'));
  await manager.change(['impeccable'], true);
  const file = path.join(workspace, '.github', 'skills', 'impeccable', 'SKILL.md');
  const original = fs.readFileSync(file, 'utf8');
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    const result = rename(from, to);
    if (to === manager.journalFile) fs.writeFileSync(file, 'new outside edit');
    return result;
  });
  await assert.rejects(manager.change(['impeccable'], true), /changed during the operation/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'new outside edit');
  assert.ok(fs.existsSync(manager.journalFile));
  fs.writeFileSync(file, original);
  assert.equal((await manager.recover()).recovered, true);
});

test('library-only interrupted changes can recover without a workspace', async t => {
  const { library, collection } = await fixture(t);
  const file = path.join(collection, 'skills', 'example', 'SKILL.md');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'partial');
  fs.writeFileSync(library.journalFile, JSON.stringify({
    version: 2, roots: { library: collection },
    changes: [{ scope: 'library', file: 'skills/example/SKILL.md', before: null, beforeMode: null, afterHash: hash('partial') }]
  }));
  assert.equal((await library.recover()).recovered, true);
  assert.equal(fs.existsSync(file), false);
  fs.writeFileSync(library.journalFile, JSON.stringify({ version: 1, changes: [] }));
  await assert.rejects(library.recover(), /original workspace/);
});

test('interrupted changes require explicit recovery and never overwrite a later edit', async t => {
  const { manager, workspace, collection } = await fixture(t);
  skill(path.join(collection, 'design'));
  const file = path.join(workspace, '.github', 'skills', 'impeccable', 'SKILL.md');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.mkdirSync(path.dirname(manager.journalFile), { recursive: true });
  fs.writeFileSync(file, 'partially installed');
  fs.writeFileSync(manager.journalFile, JSON.stringify({
    version: 1, changes: [{ file: '.github/skills/impeccable/SKILL.md', before: null, beforeMode: null, afterHash: hash('partially installed') }]
  }));
  await assert.rejects(manager.change(['impeccable'], true), /interrupted change/);
  fs.writeFileSync(file, 'my newer edit');
  await assert.rejects(manager.recover(), /newer edit/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'my newer edit');
  fs.writeFileSync(file, 'partially installed');
  assert.equal((await manager.recover()).recovered, true);
  assert.equal(fs.existsSync(file), false);
});

test('agent targets preserve complete resources and independent ownership; Codex and Agents share one installation', async t => {
  const { library, collection, workspace } = await fixture(t);
  skill(path.join(collection, 'design'), 'impeccable', { 'scripts/check.sh': '#!/bin/sh\nexit 9\n', 'assets/data.bin': Buffer.from([0, 255, 8]) });
  if (process.platform !== 'win32') fs.chmodSync(path.join(collection, 'design', 'scripts', 'check.sh'), 0o700);
  const copilot = new WorkspaceSkills(library, workspace, 'copilot');
  const claude = new WorkspaceSkills(library, workspace, 'claude');
  const codex = new WorkspaceSkills(library, workspace, 'codex');
  const shared = new WorkspaceSkills(library, workspace, 'agents');
  await copilot.change(['impeccable'], true);
  assert.equal((await claude.list()).enabled.length, 0);
  for (const [manager, directory] of [[claude, '.claude'], [codex, '.agents']]) {
    await manager.change(['impeccable'], true);
    assert.deepEqual(fs.readFileSync(path.join(workspace, directory, 'skills', 'impeccable', 'assets', 'data.bin')), Buffer.from([0, 255, 8]));
    if (process.platform !== 'win32') assert.ok(fs.statSync(path.join(workspace, directory, 'skills', 'impeccable', 'scripts', 'check.sh')).mode & 0o100);
  }
  assert.equal((await shared.list()).enabled.length, 1);
  await shared.change(['impeccable'], false);
  assert.equal((await codex.list()).enabled.length, 0);
  assert.equal((await copilot.list()).enabled.length, 1);
  assert.equal((await claude.list()).enabled.length, 1);
  assert.throws(() => new WorkspaceSkills(library, workspace, '../outside'), /supported agent/);
});

test('local-folder import copies binary resources and safe removal preserves installed orphans', async t => {
  const { library, workspace, directory } = await fixture(t);
  const source = path.join(directory, 'my skill');
  skill(source, 'portable', { 'scripts/check.js': 'throw Error("Never execute");', 'assets/raw.bin': Buffer.from([0, 128, 255]) });
  const imported = await library.importFolder(source);
  const manager = new WorkspaceSkills(library, workspace, 'agents');
  await manager.change(['portable'], true);
  const id = (await manager.list()).skills[0].id;
  await library.removeSkill(id);
  assert.equal(library.catalog().length, 0);
  assert.equal((await manager.list()).enabled.length, 1);
  await manager.change([id], false);
  assert.equal(fs.existsSync(path.join(workspace, '.agents', 'skills', 'portable', 'SKILL.md')), false);
  assert.ok(fs.existsSync(path.join(source, 'SKILL.md')));
  assert.equal(fs.existsSync(path.join(imported.directory, 'SKILL.md')), false);
});

test('library deletion preserves edited workspace copies and their separate removal protects those edits', async t => {
  const { library, workspace, collection } = await fixture(t);
  await library.createSkill('---\nname: removable\ndescription: Check removal.\n---\n# Test\n', { 'scripts/a.js': 'original' });
  const manager = new WorkspaceSkills(library, workspace, 'claude');
  await manager.change(['removable'], true);
  const installed = path.join(workspace, '.claude', 'skills', 'removable', 'scripts', 'a.js');
  fs.writeFileSync(installed, 'edited');
  await library.removeSkill('removable');
  assert.equal(library.catalog().length, 0);
  assert.equal(fs.existsSync(path.join(collection, 'skills', 'removable', 'SKILL.md')), false);
  await assert.rejects(manager.change(['removable'], false), /edited/);
  assert.equal(fs.readFileSync(installed, 'utf8'), 'edited');
  fs.writeFileSync(installed, 'original');
  await manager.change(['removable'], false);
  assert.equal((await manager.list()).enabled.length, 0);
});

test('library author update leaves all targets unchanged until its copy is explicitly applied to one target', async t => {
  const { library, workspace } = await fixture(t);
  let bytes = Buffer.from('---\nname: multi\ndescription: Targeted update.\n---\n# Old\n');
  library.fetchFile = async () => bytes;
  await library.importSource({ url: 'https://author.test/multi.md' });
  const claude = new WorkspaceSkills(library, workspace, 'claude');
  const shared = new WorkspaceSkills(library, workspace, 'agents');
  await claude.change(['multi'], true);
  await shared.change(['multi'], true);
  bytes = Buffer.from(bytes.toString().replace('Old', 'New'));
  await library.updateSkill('multi');
  assert.match(fs.readFileSync(path.join(workspace, '.claude', 'skills', 'multi', 'SKILL.md'), 'utf8'), /Old/);
  assert.match(fs.readFileSync(path.join(workspace, '.agents', 'skills', 'multi', 'SKILL.md'), 'utf8'), /Old/);
  assert.equal((await claude.list()).skills[0].updateAvailable, true);
  await claude.change(['multi'], true);
  assert.match(fs.readFileSync(path.join(workspace, '.claude', 'skills', 'multi', 'SKILL.md'), 'utf8'), /New/);
  assert.match(fs.readFileSync(path.join(workspace, '.agents', 'skills', 'multi', 'SKILL.md'), 'utf8'), /Old/);
  assert.equal((await shared.list()).skills[0].updateAvailable, true);
});
