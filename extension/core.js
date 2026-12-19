const fs = require('node:fs');
const path = require('node:path');
const { promisify } = require('node:util');
const { execFile } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const YAML = require('yaml');
const { resolveGitBinary, resolveGitExecPath, setupEnvironment } = require('dugite/build/lib/git-environment');
const { atomicWrite, hash, assertSafePath, inside, withAsyncLock: locked } = require('../src/files');
const { Journal } = require('./transaction');

const execute = promisify(execFile);
const bundledGitDirectory = path.basename(__dirname) === 'dist'
  ? path.join(__dirname, 'git')
  : path.join(__dirname, '..', 'node_modules', 'dugite', 'git');
const SKIP = new Set(['.git', 'node_modules', '.vscode', '.cache']);
const validName = name => typeof name === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(name);
const relativeId = (root, file) => path.relative(root, file).split(path.sep).join('/') || '.';
const directoryIdentity = directory => {
  const resolved = fs.realpathSync(directory);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
};
const HELPER_FOLDERS = ['scripts', 'helpers', 'hooks', 'assets', 'references', 'resources', 'templates'];
const TARGETS = {
  copilot: { label: 'GitHub Copilot', directory: '.github/skills', manifest: 'workspace-skills.json' },
  claude: { label: 'Claude Code', directory: '.claude/skills', manifest: 'sunset-claude.json' },
  codex: { label: 'Codex', directory: '.agents/skills', manifest: 'sunset-agents.json' },
  agents: { label: 'Agents (shared)', directory: '.agents/skills', manifest: 'sunset-agents.json' }
};

function textFingerprint(bytes) {
  if (bytes.includes(0)) return null;
  const text = bytes.toString('utf8');
  return Buffer.from(text).equals(bytes) ? hash(text.replace(/\r\n/g, '\n')) : null;
}

function readJson(file, fallback) {
  assertSafePath(file);
  if (!fs.existsSync(file)) return fallback;
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { throw new Error(`Cannot read ${file}: ${error.message}`); }
}

function snapshot(directory, { allowRootGit = false } = {}) {
  assertSafePath(directory);
  const files = Object.create(null);
  const folded = new Set();
  function walk(dir, depth) {
    if (depth > 20) throw new Error(`Skill directory nesting exceeds 20 levels: ${directory}`);
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      assertSafePath(file);
      const id = relativeId(directory, file);
      if (folded.has(id.toLowerCase())) throw new Error(`Case-colliding skill path: ${file}`);
      folded.add(id.toLowerCase());
      if (entry.name === '.git') {
        if (depth === 0 && allowRootGit) continue;
        throw new Error(`Nested Git metadata is not a skill resource: ${file}`);
      }
      if (entry.isDirectory()) walk(file, depth + 1);
      else if (entry.isFile()) {
        const stat = fs.statSync(file);
        const bytes = fs.readFileSync(file);
        files[id] = { bytes, hash: hash(bytes), executable: Boolean(stat.mode & 0o100) };
      } else throw new Error(`Unsupported skill file type: ${file}`);
    }
  }
  if (fs.existsSync(directory)) walk(directory, 0);
  return files;
}

function metadata(text, origin) {
  if (Buffer.byteLength(text) > 128 * 1024) throw new Error(`SKILL.md exceeds 128 KiB: ${origin}`);
  const header = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1];
  if (!header) throw new Error(`Missing SKILL.md YAML frontmatter: ${origin}`);
  const document = YAML.parseDocument(header, { uniqueKeys: true });
  if (document.errors.length) throw new Error(`Invalid skill YAML in ${origin}: ${document.errors[0].message}`);
  const data = document.toJS({ maxAliasCount: 10 });
  if (!data || !validName(data.name) || typeof data.description !== 'string' || !data.description.trim() || data.description.length > 1024) {
    throw new Error(`Skill needs a lowercase name (up to 64 characters) and description (up to 1,024 characters): ${origin}`);
  }
  return { name: data.name, description: data.description.trim() };
}

function readSkill(directory, id, source) {
  const files = snapshot(directory, { allowRootGit: id === `${source.id}:.` });
  if (!files['SKILL.md']) throw new Error(`No SKILL.md in ${directory}`);
  const instructions = files['SKILL.md'].bytes.toString('utf8');
  const meta = metadata(instructions, directory);
  const revision = skillRevision(files);
  return { ...meta, id, source, directory, files, instructions, revision };
}

function skillRevision(files) {
  return hash(JSON.stringify(Object.entries(files).sort(([a], [b]) => a.localeCompare(b)).map(([file, info]) => [file, info.hash, info.executable])));
}

function consolidateSkill(skill, repository, sharedPaths) {
  if (!Array.isArray(sharedPaths) || sharedPaths.some(item => typeof item !== 'string') || new Set(sharedPaths).size !== sharedPaths.length) throw new Error('Invalid shared helper selection in the import or provenance.');
  if (!sharedPaths.length) return { skill, repointed: [] };
  if (Object.keys(skill.files).some(name => name.split('/')[0].toLowerCase() === '_shared')) throw new Error('This skill already has an _shared folder. Reconcile it before consolidating shared helpers.');
  const files = { ...skill.files };
  const repointed = [];
  for (const relative of sharedPaths) {
    if (!relative.split('/').every(part => part && !['.', '..', '.git'].includes(part.toLowerCase())) ||
        !HELPER_FOLDERS.includes(relative.split('/').at(-1))) throw new Error('Choose a discovered shared helper folder.');
    const directory = inside(repository, relative);
    if (!fs.existsSync(directory) || !fs.statSync(directory).isDirectory()) throw new Error(`Shared helper folder is missing: ${relative}`);
    const prefix = path.relative(skill.directory, directory);
    if (!prefix || (!prefix.startsWith(`..${path.sep}`) && prefix !== '..' && !path.isAbsolute(prefix))) throw new Error('Shared helpers must be outside the skill folder.');
    for (const [file, info] of Object.entries(snapshot(directory))) {
      const target = `_shared/${relative}/${file}`;
      if (Object.keys(files).some(name => name.toLowerCase() === target.toLowerCase())) throw new Error(`Shared helper destination already exists: ${target}`);
      files[target] = info;
    }
  }
  const rewrite = reference => {
    if (!reference.startsWith('./') && !reference.startsWith('../')) return reference;
    const match = reference.match(/^([^?#]+)([?#].*)?$/);
    if (!match) return reference;
    const absolute = path.resolve(skill.directory, ...match[1].split('/'));
    for (const relative of sharedPaths) {
      const directory = inside(repository, relative);
      const tail = path.relative(directory, absolute);
      if (tail === '..' || tail.startsWith(`..${path.sep}`) || path.isAbsolute(tail)) continue;
      const destination = `_shared/${relative}${tail ? `/${tail.split(path.sep).join('/')}` : ''}`;
      const exists = Object.keys(files).some(name => name === destination || name.startsWith(`${destination}/`));
      if (!exists) throw new Error(`Referenced shared helper does not exist: ${reference}`);
      const replacement = `./${destination}${match[2] || ''}`;
      repointed.push({ from: reference, to: replacement });
      return replacement;
    }
    return reference;
  };
  const instructions = skill.instructions
    .replace(/(\[[^\]\n]*\]\()([^\s()]+)(\))/g, (_, before, reference, after) => `${before}${rewrite(reference)}${after}`)
    .replace(/`((?:\.{1,2}\/)[^`\s]+)`/g, (_, reference) => `\`${rewrite(reference)}\``);
  const bytes = Buffer.from(instructions);
  files['SKILL.md'] = { ...files['SKILL.md'], bytes, hash: hash(bytes) };
  metadata(instructions, skill.directory);
  return { skill: { ...skill, files, instructions, revision: skillRevision(files) }, repointed };
}

function validateUrl(value) {
  if (typeof value !== 'string' || value.length > 2048) throw new Error('Enter an HTTPS or SSH repository URL, or an HTTPS SKILL.md URL.');
  if (/^git@[a-zA-Z0-9.-]+:[a-zA-Z0-9_./-]+(?:\.git)?$/.test(value)) return value;
  let url;
  try { url = new URL(value); } catch { throw new Error('Enter an HTTPS or SSH repository URL, or an HTTPS SKILL.md URL.'); }
  if (!['https:', 'ssh:'].includes(url.protocol) || url.password || (url.protocol === 'https:' && url.username) || url.search || url.hash) {
    throw new Error('Use HTTPS or SSH without embedded credentials, query strings, or fragments. Use your normal Git credential manager for private repositories.');
  }
  if (url.hostname === 'github.com' && /\/tree\//.test(url.pathname)) {
    throw new Error('For a GitHub tree URL, supply the repository URL plus skill_path and, if needed, ref separately.');
  }
  return url.href;
}

function sourceSpec(input) {
  let url = validateUrl(input.url);
  if (url.startsWith('https://github.com/') && /\/blob\/[^/]+\/.+\.md$/i.test(new URL(url).pathname)) {
    url = url.replace('https://github.com/', 'https://raw.githubusercontent.com/').replace('/blob/', '/');
  }
  const type = /^https:\/\/.+\.md$/i.test(url) ? 'url' : 'git';
  const skillPath = input.skill_path ?? '.';
  inside(path.resolve('.'), skillPath);
  const ref = input.ref;
  if (ref !== undefined && (type !== 'git' || typeof ref !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,199}$/.test(ref) || ref.includes('..'))) {
    throw new Error('ref must be a Git branch or tag name.');
  }
  if (type === 'url' && skillPath !== '.') throw new Error('A direct skill-file URL cannot also have skill_path.');
  const id = `source-${hash(JSON.stringify([url, skillPath, ref ?? null])).slice(0, 16)}`;
  return { id, type, url, skillPath, ...(ref ? { ref } : {}) };
}

async function download(url) {
  let target = url;
  for (let redirects = 0; redirects < 5; redirects++) {
    validateUrl(target);
    if (!target.startsWith('https://')) throw new Error('Skill files must use HTTPS.');
    const response = await fetch(target, { redirect: 'manual', signal: AbortSignal.timeout(20000) });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      await response.body?.cancel();
      if (!location) throw new Error('Skill download redirected without a destination.');
      target = new URL(location, target).href;
      continue;
    }
    if (!response.ok) { await response.body?.cancel(); throw new Error(`Skill download failed: HTTP ${response.status}`); }
    const chunks = [];
    let length = 0;
    for await (const chunk of response.body) {
      length += chunk.length;
      if (length > 128 * 1024) throw new Error('Downloaded skill exceeds 128 KiB.');
      chunks.push(chunk);
    }
    const bytes = Buffer.concat(chunks);
    metadata(bytes.toString('utf8'), url);
    return bytes;
  }
  throw new Error('Too many skill-download redirects.');
}

class Library {
  constructor(storage, { git = resolveGitBinary(bundledGitDirectory), fetchFile = download } = {}) {
    this.storage = path.resolve(storage);
    this.file = path.join(this.storage, 'library.json');
    this.journalFile = path.join(this.storage, 'library.transaction.json');
    this.gitExecutable = git;
    this.fetchFile = fetchFile;
  }

  config() {
    const config = readJson(this.file, null);
    if (!config) return null;
    if (config.version === 1 && Array.isArray(config.sources) && config.sources.length) {
      return { version: 2, core: config.sources[0], legacySources: config.sources.slice(1), migrationRequired: true };
    }
    if (config.version !== 2 || !config.core) throw new Error('Unsupported or damaged library configuration.');
    return config;
  }

  requireReady() {
    const config = this.config();
    if (!config) throw new Error('Set up your core Git library first with Sunset: Set Up Library.');
    if (config.migrationRequired) throw new Error('Run Sunset: Migrate Older Library to copy the previous preview imports into your core repository. No upstream downloads are needed.');
    if (fs.existsSync(this.journalFile)) throw new Error('An interrupted change needs recovery. Run Sunset: Recover Interrupted Change.');
    return config;
  }

  coreDirectory() {
    const config = this.config();
    if (!config) throw new Error('Set up your core Git library first.');
    return this.sourceDirectory(config.core);
  }

  provenance() {
    const file = path.join(this.coreDirectory(), '.workspace-skills', 'provenance.json');
    const data = readJson(file, { version: 1, skills: {} });
    if (data.version !== 1 || !data.skills || Array.isArray(data.skills) || typeof data.skills !== 'object') throw new Error('Invalid core library provenance.');
    return { file, data };
  }

  journal(workspace, skillDirectory) {
    const roots = { library: this.coreDirectory(), storage: this.storage, ...(workspace ? { workspace } : {}) };
    if (skillDirectory) {
      const relative = relativeId(roots.library, skillDirectory);
      if (relative === '.' || relative.split('/').some(part => part === '.git' || part === '.workspace-skills')) throw new Error('Cannot remove a repository-root skill or library metadata. Edit this repository manually.');
      roots.skill = inside(roots.library, relative);
    }
    return new Journal(this.journalFile, roots);
  }

  sourceDirectory(source) {
    if (!/^source-[a-f0-9]{16}$/.test(source.id)) throw new Error('Invalid source ID in library configuration.');
    if (source.directory !== undefined) {
      if (source.type !== 'local' || typeof source.directory !== 'string' || !path.isAbsolute(source.directory)) throw new Error('Invalid local library directory.');
      assertSafePath(source.directory);
      return source.directory;
    }
    return path.join(this.storage, 'sources', source.id);
  }

  async connectionState() {
    return locked(this.storage, () => this.captureConnection());
  }

  async disconnect() {
    return locked(this.storage, () => {
      if (fs.existsSync(this.journalFile)) throw new Error('Recover the interrupted library change before disconnecting.');
      if (!this.config()) throw new Error('No library is connected.');
      // Retain the config file so startup cannot restore a legacy connection.
      atomicWrite(this.file, 'null\n');
    });
  }

  async captureConnection() {
    const config = this.config();
    if (!config) return { token: null, unsynced: false };
    this.requireReady();
    const directory = this.coreDirectory();
    const git = (args, options) => this.git(['-C', directory, ...args], options);
    const head = await git(['rev-parse', '--verify', '--quiet', 'HEAD'], { allowExitCodes: [1] });
    const branch = await git(['symbolic-ref', '--quiet', '--short', 'HEAD'], { allowExitCodes: [1] });
    const status = await git(['status', '--porcelain=v1', '-z', '--untracked-files=all'], { trim: false });
    const stagedHash = hash(await git(['ls-files', '--stage', '-z'], { trim: false }));
    const index = path.join(this.storage, `connection-index-${randomUUID()}`);
    const env = { GIT_INDEX_FILE: index };
    let tree;
    try {
      await git(head ? ['read-tree', head] : ['read-tree', '--empty'], { env });
      await git(['add', '--all', '--', '.'], { env });
      tree = await git(['write-tree'], { env });
    } finally { if (fs.existsSync(index)) fs.unlinkSync(index); }
    const names = (await git(['remote'])).split('\n').filter(Boolean);
    const origin = names.includes('origin') ? await git(['remote', 'get-url', 'origin']) : null;
    const remoteHead = origin && branch ? await git(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`], { allowExitCodes: [1] }) : null;
    const ahead = head && remoteHead ? Number(await git(['rev-list', '--count', `${remoteHead}..${head}`])) : head ? null : 0;
    const state = { configHash: hash(fs.readFileSync(this.file)), directory, head, branch, status, stagedHash, tree, origin, remoteHead };
    return {
      token: hash(JSON.stringify(state)), directory, dirty: Boolean(status), ahead,
      remote: origin, unsynced: Boolean(status) || Boolean(origin && (ahead === null || ahead > 0)),
      warning: 'Remote comparison uses local tracking information only; no fetch was performed. The previous checkout and all its files will be retained.'
    };
  }

  async validateNewLibraryParent(directory) {
    assertSafePath(directory);
    if (!fs.existsSync(directory) || !fs.statSync(directory).isDirectory()) throw new Error('Choose an existing parent folder.');
    const root = await this.git(['-C', directory, 'rev-parse', '--show-toplevel'], { allowExitCodes: [128] });
    if (root) throw new Error(`Choose a folder outside an existing Git repository for the new library. Repository root: ${path.normalize(root)}`);
  }

  async replaceConnection(input, { expectedToken, allowUnsynced = false } = {}) {
    return locked(this.storage, async () => {
      if (fs.existsSync(this.journalFile)) throw new Error('Recover the interrupted library change before changing repository.');
      const current = await this.captureConnection();
      if (current.token !== expectedToken) throw new Error('Your library changed after review. Review it again before changing repository.');
      if (current.unsynced && !allowUnsynced) throw new Error('The library has unsynced changes. Sync it or explicitly choose to leave them in the previous folder.');
      let source;
      let directory;
      if (input?.kind === 'remote') {
        const remote = sourceSpec({ url: input.url });
        if (remote.type !== 'git') throw new Error('The library must be a Git repository, not a Markdown URL.');
        source = { ...remote, id: `source-${hash(`core:${remote.url}`).slice(0, 16)}` };
        directory = this.sourceDirectory(source);
        if (directory === current.directory) return { changed: false, directory };
        if (!fs.existsSync(directory)) await this.createSource(source, { shallow: false });
      } else if (input?.kind === 'local' || input?.kind === 'create') {
        if (typeof input.directory !== 'string' || !path.isAbsolute(input.directory)) throw new Error('Choose an absolute local Git folder.');
        assertSafePath(input.directory);
        directory = path.resolve(input.directory);
        if (input.kind === 'create') {
          await this.validateNewLibraryParent(path.dirname(directory));
          if (fs.existsSync(directory) && (!fs.statSync(directory).isDirectory() || fs.readdirSync(directory).length)) throw new Error('Create a library in a new or empty folder, not an existing project.');
          const created = !fs.existsSync(directory);
          if (created) fs.mkdirSync(directory);
          try {
            await this.git(['init', '--initial-branch=main', directory]);
          } catch (error) {
            if (created) {
              try {
                if (!fs.readdirSync(directory).length) fs.rmdirSync(directory);
                else throw new Error(`Files remain in ${directory}`);
              } catch (cleanup) {
                throw new Error(`${error.message}. The new library folder was preserved: ${directory}. ${cleanup.message}`);
              }
            }
            throw error;
          }
        }
        if (!fs.existsSync(directory) || !fs.statSync(directory).isDirectory()) throw new Error('Choose an existing local Git folder.');
        directory = fs.realpathSync(directory);
        source = { id: `source-${hash(`local:${directoryIdentity(directory)}`).slice(0, 16)}`, type: 'local', skillPath: '.', directory };
      } else throw new Error('Choose an existing local folder, a new local library, or a remote repository.');
      const root = await this.git(['-C', directory, 'rev-parse', '--show-toplevel']);
      if (directoryIdentity(root) !== directoryIdentity(directory)) throw new Error(`Choose the Git repository root, not a nested folder. Repository root: ${path.normalize(root)}`);
      this.discoverSource(source);
      const remotes = (await this.git(['-C', directory, 'remote'])).split('\n');
      if (remotes.includes('origin')) {
        const remote = await this.git(['-C', directory, 'remote', 'get-url', 'origin']);
        if (source.type === 'git' && remote !== source.url) throw new Error('The saved checkout origin differs from the requested repository. Nothing was switched.');
        source.remote = validateUrl(remote);
      } else if (source.type === 'git') throw new Error('The saved repository checkout has no origin. Reconcile it with Git before connecting.');
      if ((await this.captureConnection()).token !== expectedToken) throw new Error('Your previous library changed while connecting. Nothing was switched. Review again.');
      if (current.directory && directoryIdentity(current.directory) === directoryIdentity(directory)) return { changed: false, directory };
      atomicWrite(this.file, JSON.stringify({ version: 2, core: source }, null, 2));
      return { changed: true, directory, previousDirectory: current.directory || null, previousPreserved: true };
    });
  }

  async git(args, { allowExitCodes = [], trim = true, env = {}, input } = {}) {
    const hooks = path.join(this.storage, 'disabled-hooks');
    assertSafePath(hooks);
    fs.mkdirSync(hooks, { recursive: true });
    const environment = setupEnvironment({
      ...env,
      ...(process.platform === 'win32' ? { PATH: `${path.join(bundledGitDirectory, 'usr', 'bin')}${path.delimiter}${env.PATH ?? process.env.PATH ?? ''}` } : {}),
      LOCAL_GIT_DIRECTORY: bundledGitDirectory,
      GIT_EXEC_PATH: resolveGitExecPath(bundledGitDirectory, ''),
      GIT_TERMINAL_PROMPT: '0'
    });
    try {
      const request = execute(this.gitExecutable, ['-c', `core.hooksPath=${hooks}`, '-c', 'core.fsmonitor=false', '-c', 'protocol.file.allow=never', '-c', 'protocol.ext.allow=never', ...args], {
        env: environment.env, windowsHide: true, timeout: 120000, maxBuffer: 16 * 1024 * 1024
      });
      request.child.stdin.end(input);
      const stdout = (await request).stdout;
      return trim ? stdout.trim() : stdout;
    } catch (error) {
      if (allowExitCodes.includes(error.code)) return null;
      if (error.code === 'ENOENT') throw new Error('Bundled Git could not start. Reinstall Sunset and retry.');
      throw new Error(`Git failed: ${error.stderr?.trim() || error.message}`);
    }
  }

  async initialize(remote) {
    return locked(this.storage, async () => {
      if (this.config()) throw new Error('A library already exists. Import a source instead of replacing it.');
      const source = remote?.trim() ? sourceSpec({ url: remote.trim() }) : { id: `source-${hash('local').slice(0, 16)}`, type: 'local', skillPath: '.' };
      if (source.type === 'url') throw new Error('Your core library must be a Git repository, not a skill-file URL.');
      await this.createSource(source, { shallow: false });
      atomicWrite(this.file, JSON.stringify({ version: 2, core: source }, null, 2));
      return { local: source.type === 'local', directory: this.sourceDirectory(source), source: source.id };
    });
  }

  async createSource(source, { shallow = true } = {}) {
    const directory = this.sourceDirectory(source);
    assertSafePath(directory);
    if (fs.existsSync(directory)) throw new Error(`Source cache already exists: ${directory}. Inspect this incomplete import before retrying.`);
    fs.mkdirSync(path.dirname(directory), { recursive: true });
    try {
      if (source.type === 'git') {
        validateUrl(source.url);
        await this.git(['clone', ...(shallow ? ['--depth=1'] : []), '--no-recurse-submodules', ...(source.ref ? ['--branch', source.ref] : []), '--', source.url, directory]);
        this.discoverSource(source);
      } else if (source.type === 'url') {
        const bytes = await this.fetchFile(source.url);
        metadata(bytes.toString('utf8'), source.url);
        atomicWrite(path.join(directory, 'SKILL.md'), bytes);
        source.contentHash = hash(bytes);
      } else {
        fs.mkdirSync(directory);
        await this.git(['init', '--initial-branch=main', directory]);
        atomicWrite(path.join(directory, 'README.md'), '# My skills\n\nAdd a folder per skill with a SKILL.md file and its resources.\n');
      }
    } catch (error) {
      if (fs.existsSync(directory)) fs.rmSync(directory, { recursive: true });
      throw error;
    }
  }

  discoverSource(source) {
    const repository = this.sourceDirectory(source);
    const root = inside(repository, source.skillPath ?? '.');
    if (!fs.existsSync(root)) throw new Error(`Skill path does not exist: ${root}`);
    const skills = [];
    let visited = 0;
    function walk(dir, depth) {
      assertSafePath(dir);
      if (++visited > 5000 || depth > 12) throw new Error(`Source scan exceeds 5,000 directories or 12 levels: ${root}`);
      const entryPoint = path.join(dir, 'SKILL.md');
      assertSafePath(entryPoint);
      if (fs.existsSync(entryPoint)) {
        skills.push(readSkill(dir, `${source.id}:${relativeId(repository, dir)}`, source));
        return;
      }
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (SKIP.has(entry.name)) continue;
        if (entry.isSymbolicLink()) throw new Error(`Symlinks are not supported in skill sources: ${path.join(dir, entry.name)}`);
        if (entry.isDirectory()) walk(path.join(dir, entry.name), depth + 1);
      }
    }
    walk(root, 0);
    return skills;
  }

  catalog() {
    const config = this.config();
    if (!config) throw new Error('Set up the library first with Sunset: Set Up Library.');
    const records = this.provenance().data.skills;
    const core = this.discoverSource(config.core).map(skill => {
      const record = records[relativeId(this.coreDirectory(), skill.directory)];
      return { ...skill, provenance: record, aliases: record?.legacyIds || [] };
    });
    return [...core, ...(config.legacySources || []).flatMap(source => this.discoverSource(source))];
  }

  listSkills(manifest = { skills: {} }) {
    return this.catalog().map(skill => {
      const installed = manifest.skills[skill.name];
      const enabled = Boolean(installed && (installed.id === skill.id || skill.aliases?.includes(installed.id)));
      return {
        id: skill.id, name: skill.name, description: skill.description, revision: skill.revision,
        origin: skill.provenance?.upstream?.url || 'Your core library', sourceType: skill.provenance?.upstream?.type || 'authored', files: Object.keys(skill.files),
        upstream: skill.provenance?.upstream || null, upstreamCheckedAutomatically: false,
        enabled, updateAvailable: enabled && installed.revision !== skill.revision
      };
    });
  }

  importCandidates(source, skills) {
    const root = this.sourceDirectory(source);
    const names = new Set(this.catalog().map(skill => skill.name));
    return skills.map(skill => ({
      path: relativeId(root, skill.directory), name: skill.name, description: skill.description,
      files: Object.keys(skill.files).length, inLibrary: names.has(skill.name)
    })).sort((a, b) => Number(!a.path.startsWith('skills/')) - Number(!b.path.startsWith('skills/')) || a.path.localeCompare(b.path));
  }

  async discoverImport(input) {
    const source = sourceSpec(input);
    return locked(this.storage, async () => {
      this.requireReady();
      const directory = this.sourceDirectory(source);
      const created = !fs.existsSync(directory);
      const existing = Object.values(this.provenance().data.skills).filter(record => record.importId === source.id || record.upstream?.id === source.id);
      if (created && existing.length) return {
        url: input.url, ref: input.ref, libraryToken: hash(fs.readFileSync(this.file)),
        skills: [], shared: [], alreadyPresent: true, names: existing.map(record => record.name)
      };
      if (created) await this.createSource(source);
      try {
        const skills = this.discoverSource(source);
        if (!skills.length) throw new Error('No SKILL.md folders found in this repository. Nothing was added.');
        return {
          url: input.url, ref: input.ref, libraryToken: hash(fs.readFileSync(this.file)),
          skills: this.importCandidates(source, skills),
          shared: source.type === 'git' ? this.sharedFolders(source, skills) : [], cached: !created
        };
      } catch (error) {
        if (created && fs.existsSync(directory)) fs.rmSync(directory, { recursive: true });
        throw error;
      }
    });
  }

  sharedFolders(source, skills) {
    const root = this.sourceDirectory(source);
    const candidates = new Set();
    for (const skill of skills) {
      let ancestor = path.dirname(skill.directory);
      while (ancestor === root || ancestor.startsWith(`${root}${path.sep}`)) {
        for (const name of HELPER_FOLDERS) {
          const directory = path.join(ancestor, name);
          if (skills.some(item => directory === item.directory || directory.startsWith(`${item.directory}${path.sep}`) || item.directory.startsWith(`${directory}${path.sep}`))) continue;
          assertSafePath(directory);
          if (fs.existsSync(directory) && fs.statSync(directory).isDirectory()) candidates.add(relativeId(root, directory));
        }
        if (ancestor === root) break;
        ancestor = path.dirname(ancestor);
      }
    }
    return [...candidates].sort().map(folder => {
      try {
        const files = snapshot(inside(root, folder));
        return { path: folder, files: Object.keys(files).length, bytes: Object.values(files).reduce((size, info) => size + info.bytes.length, 0) };
      } catch (error) {
        return { path: folder, issue: error.message };
      }
    }).filter(folder => folder.files || folder.issue);
  }

  async importSource(input, { selectSkills, expectedToken } = {}) {
    const source = sourceSpec(input);
    return locked(this.storage, async () => {
      this.requireReady();
      if (expectedToken !== undefined && expectedToken !== hash(fs.readFileSync(this.file))) throw new Error('The library connection changed. Discover skills again before importing.');
      const existing = Object.values(this.provenance().data.skills).filter(record => record.importId === source.id || record.upstream?.id === source.id);
      const directory = this.sourceDirectory(source);
      if (existing.length && (!selectSkills || !fs.existsSync(directory))) return { imported: false, alreadyPresent: true, upstreamChecked: false, names: existing.map(record => record.name) };
      const created = !fs.existsSync(directory);
      if (created) await this.createSource(source);
      let keepSnapshot = false;
      try {
        let skills = this.discoverSource(source);
        if (!skills.length) throw new Error('No skills found at this source path. Nothing was added to your core library.');
        let sharedPaths = [];
        if (selectSkills) {
          const names = new Set(this.catalog().map(skill => skill.name));
          const candidates = this.importCandidates(source, skills);
          const shared = source.type === 'git' ? this.sharedFolders(source, skills) : [];
          const selected = await selectSkills({ skills: candidates, shared, cached: !created });
          if (!selected || (Array.isArray(selected.paths) && !selected.paths.length)) return { imported: false, cancelled: true };
          if (!Array.isArray(selected.paths) || !Array.isArray(selected.sharedPaths) ||
              selected.paths.some(item => typeof item !== 'string' || !candidates.some(candidate => candidate.path === item)) ||
              selected.sharedPaths.some(item => typeof item !== 'string' || !shared.some(candidate => candidate.path === item)) ||
              new Set(selected.paths).size !== selected.paths.length || new Set(selected.sharedPaths).size !== selected.sharedPaths.length) {
            throw new Error('Select distinct discovered skill and helper folders.');
          }
          skills = skills.filter(skill => selected.paths.includes(relativeId(directory, skill.directory)) && !names.has(skill.name));
          if (!skills.length) return { imported: false, alreadyPresent: true, upstreamChecked: false, names: selected.paths.map(item => candidates.find(candidate => candidate.path === item).name) };
          sharedPaths = selected.sharedPaths;
        }
        const reports = skills.map(skill => ({ path: relativeId(directory, skill.directory), ...consolidateSkill(skill, directory, sharedPaths) }));
        skills = reports.map(report => report.skill);
        const commit = source.type === 'git' ? await this.git(['-C', directory, 'rev-parse', 'HEAD']) : null;
        const records = skills.map(skill => ({
          name: skill.name, importId: source.id,
          ...(sharedPaths.length ? { consolidation: { sharedPaths } } : {}),
          upstream: { ...sourceSpec({ url: source.url, skill_path: relativeId(directory, skill.directory), ref: source.ref }), ...(commit ? { commit } : { contentHash: skill.files['SKILL.md'].hash }) }
        }));
        const plan = this.planStore(skills, records);
        this.journal().execute(plan.changes);
        keepSnapshot = Boolean(selectSkills) && source.type === 'git';
        return {
          imported: true, enabled: false, names: skills.map(skill => skill.name), directory: this.coreDirectory(),
          consolidation: reports.map(report => ({ name: report.skill.name, sharedPaths, repointed: report.repointed })),
          warning: source.type === 'url' ? 'Copied instructions only into your Git library. Relative helper files are not downloaded. No upstream checks or pushes occur until requested.' :
            `Copied complete selected skill folders with pinned provenance. No upstream checks or pushes occur until requested.${sharedPaths.length ? ' Shared helpers were copied under _shared. Only explicit relative Markdown links and standalone backtick paths in SKILL.md were repointed. Script/runtime paths and other dependencies need manual review.' : ''}`
        };
      } finally { if (created && !keepSnapshot && fs.existsSync(directory)) fs.rmSync(directory, { recursive: true }); }
    });
  }

  planStore(skills, records, { updating = false } = {}) {
    const root = this.coreDirectory();
    const { file: provenanceFile, data } = this.provenance();
    const changes = [];
    if (new Set(skills.map(skill => skill.name)).size !== skills.length) throw new Error('Selected skill folders have duplicate names. Select only one folder per skill name.');
    const existingNames = new Set(this.discoverSource(this.config().core).map(skill => skill.name));
    for (let index = 0; index < skills.length; index++) {
      const skill = skills[index];
      const destination = path.join(root, 'skills', skill.name);
      const relative = relativeId(root, destination);
      const current = snapshot(destination);
      const previous = data.skills[relative];
      if (!updating && (Object.keys(current).length || existingNames.has(skill.name))) throw new Error(`Skill "${skill.name}" already exists in your library. Import never overwrites it; request an explicit update instead.`);
      if (updating && (!previous || Object.keys(current).length !== Object.keys(previous.files).length ||
          Object.entries(current).some(([name, info]) => previous.files[name] !== info.hash &&
            (!previous.textFiles?.[name] || previous.textFiles[name] !== textFingerprint(info.bytes))))) {
        throw new Error(`Core library skill "${skill.name}" has local edits or missing files. Preserve or reconcile them before updating from the author.`);
      }
      for (const [name, info] of Object.entries(skill.files)) {
        changes.push({ scope: 'library', file: inside(destination, name), bytes: info.bytes, executable: info.executable, expectedHash: current[name]?.hash ?? null });
      }
      for (const name of Object.keys(current)) {
        if (!skill.files[name]) changes.push({ scope: 'library', file: inside(destination, name), bytes: null, expectedHash: current[name].hash });
      }
      data.skills[relative] = {
        ...records[index], revision: skill.revision, files: Object.fromEntries(Object.entries(skill.files).map(([name, info]) => [name, info.hash])),
        textFiles: Object.fromEntries(Object.entries(skill.files).map(([name, info]) => [name, textFingerprint(info.bytes)]).filter(([, digest]) => digest !== null)),
        recordedAt: new Date().toISOString()
      };
    }
    changes.push({ scope: 'library', file: provenanceFile, bytes: Buffer.from(JSON.stringify(data, null, 2)), expectedHash: fs.existsSync(provenanceFile) ? hash(fs.readFileSync(provenanceFile)) : null });
    return { changes, skills: skills.map(skill => ({
      ...skill, id: `${this.config().core.id}:skills/${skill.name}`, directory: path.join(root, 'skills', skill.name),
      source: this.config().core, provenance: data.skills[`skills/${skill.name}`]
    })) };
  }

  async createSkill(instructions, files = {}) {
    if (typeof instructions !== 'string' || !files || typeof files !== 'object' || Array.isArray(files)) throw new Error('Supply SKILL.md instructions and an optional map of relative filenames to text.');
    const meta = metadata(instructions, 'new skill');
    return locked(this.storage, () => {
      this.requireReady();
      const directory = path.join(this.storage, 'drafts', randomUUID());
      try {
        atomicWrite(path.join(directory, 'SKILL.md'), instructions);
        for (const [name, content] of Object.entries(files)) {
          if (typeof content !== 'string' || name.toLowerCase() === 'skill.md') throw new Error('Resource files must be text; SKILL.md is supplied through instructions.');
          atomicWrite(inside(directory, name), content);
        }
        const skill = readSkill(directory, meta.name, { id: 'authored' });
        const plan = this.planStore([skill], [{ name: meta.name, authored: true }]);
        this.journal().execute(plan.changes);
        return { created: true, name: meta.name, enabled: false, pushed: false, directory: plan.skills[0].directory };
      } finally { if (fs.existsSync(directory)) fs.rmSync(directory, { recursive: true }); }
    });
  }

  async importFolder(directory) {
    return locked(this.storage, () => {
      this.requireReady();
      const skill = readSkill(path.resolve(directory), 'authored:.', { id: 'authored' });
      const plan = this.planStore([skill], [{ name: skill.name, authored: true }]);
      this.journal().execute(plan.changes);
      return { imported: true, directory: plan.skills[0].directory, names: [skill.name], warning: 'Complete folder copied. No scripts were executed, no skill was enabled, and nothing was pushed.' };
    });
  }

  async removeSkill(id) {
    return locked(this.storage, () => {
      this.requireReady();
      const skill = this.resolveSkill(id);
      const { file, data } = this.provenance();
      const current = snapshot(skill.directory);
      const changes = Object.entries(current).map(([name, info]) => ({ scope: 'skill', file: inside(skill.directory, name), bytes: null, expectedHash: info.hash }));
      delete data.skills[relativeId(this.coreDirectory(), skill.directory)];
      changes.push({ scope: 'library', file, bytes: Buffer.from(JSON.stringify(data, null, 2)), expectedHash: fs.existsSync(file) ? hash(fs.readFileSync(file)) : null });
      this.journal(undefined, skill.directory).execute(changes);
      return { removed: true, workspaceRemoved: false, warning: 'Removed from the library only. All workspace copies are unchanged.' };
    });
  }

  async migrate() {
    return locked(this.storage, async () => {
      const config = this.config();
      if (!config?.migrationRequired) return { migrated: false, message: 'The core library format is already current.' };
      if (fs.existsSync(this.journalFile)) throw new Error('Recover the interrupted library change first.');
      const skills = config.legacySources.flatMap(source => this.discoverSource(source));
      if (new Set(skills.map(skill => skill.name)).size !== skills.length) throw new Error('Old sources contain duplicate skill names. Reconcile those names before upgrading; old data was not changed.');
      const coreNames = new Set(this.discoverSource(config.core).map(skill => skill.name));
      if (skills.some(skill => coreNames.has(skill.name))) throw new Error('An old import conflicts with a core skill name. Reconcile the conflict before upgrading.');
      const records = skills.map(skill => ({
        name: skill.name, importId: skill.source.id, legacyIds: [skill.id],
        upstream: { ...skill.source, skillPath: relativeId(this.sourceDirectory(skill.source), skill.directory) }
      }));
      const plan = this.planStore(skills, records);
      plan.changes.push({ scope: 'storage', file: this.file, bytes: Buffer.from(JSON.stringify({ version: 2, core: config.core }, null, 2)), expectedHash: hash(fs.readFileSync(this.file)) });
      this.journal().execute(plan.changes);
      return { migrated: true, copied: skills.map(skill => skill.name), upstreamChecked: false, cachesPreserved: true };
    });
  }

  async prepareUpdate(skill) {
    const upstream = skill.provenance?.upstream;
    if (!upstream) throw new Error(`"${skill.name}" is authored or untracked locally; it has no recorded upstream to update from.`);
    const source = sourceSpec({ url: upstream.url, skill_path: upstream.skillPath, ref: upstream.ref });
    const temporary = { ...source, id: `source-${hash(randomUUID()).slice(0, 16)}` };
    const directory = this.sourceDirectory(temporary);
    await this.createSource(temporary);
    try {
      const selected = this.discoverSource(temporary);
      if (selected.length !== 1 || selected[0].name !== skill.name) throw new Error('The recorded upstream skill was removed or renamed. Nothing in your library was changed.');
      const pinned = source.type === 'git'
        ? { commit: await this.git(['-C', directory, 'rev-parse', 'HEAD']) }
        : { contentHash: selected[0].files['SKILL.md'].hash };
      const consolidated = consolidateSkill(selected[0], directory, skill.provenance.consolidation?.sharedPaths || []);
      return this.planStore([consolidated.skill], [{ ...skill.provenance, upstream: { ...source, ...pinned } }], { updating: true });
    } finally { if (fs.existsSync(directory)) fs.rmSync(directory, { recursive: true }); }
  }

  async updateSkill(id) {
    return locked(this.storage, async () => {
      this.requireReady();
      const skill = this.resolveSkill(id);
      const plan = await this.prepareUpdate(skill);
      this.journal().execute(plan.changes);
      return { updated: true, name: skill.name, workspaceUpdated: false, warning: 'Updated the library only. Workspace copies are unchanged; use Apply library copy to update each installation explicitly.' };
    });
  }

  resolveSkill(id) {
    const matches = this.catalog().filter(skill => skill.id === id || skill.name === id || skill.aliases?.includes(id));
    if (matches.length !== 1) throw new Error('Choose an exact skill from the current library.');
    return matches[0];
  }

  async connectRemote(url) {
    const remote = sourceSpec({ url });
    if (remote.type !== 'git') throw new Error('Your core remote must be a Git repository.');
    return locked(this.storage, async () => {
      const config = this.requireReady();
      const directory = this.coreDirectory();
      const names = (await this.git(['-C', directory, 'remote'])).split('\n');
      if (names.includes('origin')) throw new Error('This core library already has an origin. Change it with your normal Git tools and reconfigure rather than silently replacing it.');
      await this.git(['-C', directory, 'remote', 'add', 'origin', remote.url]);
      config.core.remote = remote.url;
      try { atomicWrite(this.file, JSON.stringify(config, null, 2)); }
      catch (error) {
        await this.git(['-C', directory, 'remote', 'remove', 'origin']);
        throw error;
      }
      return { connected: true, remote: remote.url, pushed: false, warning: 'Nothing was uploaded. Sync the library when ready.' };
    });
  }

  async syncNow(options) {
    const { CoreSync } = require('./sync');
    return new CoreSync(this).syncNow(options);
  }

  async setSyncIdentity(name, email, expectedConfigHash) {
    if ([name, email].some(value => typeof value !== 'string' || !value.trim() || value.length > 200 || /[\r\n\0]/.test(value))) throw new Error('Enter a valid name and email for library commits.');
    return locked(this.storage, async () => {
      this.requireReady();
      if (hash(fs.readFileSync(this.file)) !== expectedConfigHash) throw new Error('The library connection changed. Retry syncing.');
      const directory = this.coreDirectory();
      await this.git(['-C', directory, 'config', '--local', 'user.name', name.trim()]);
      await this.git(['-C', directory, 'config', '--local', 'user.email', email.trim()]);
    });
  }

  async recover() {
    return locked(this.storage, () => {
      const recorded = readJson(this.journalFile, null);
      if (recorded?.roots?.workspace || recorded?.version === 1) throw new Error('Open the original workspace to recover this interrupted change.');
      return this.journal(undefined, recorded?.roots?.skill).recover();
    });
  }
}

class WorkspaceSkills {
  constructor(library, workspace, target = 'copilot') {
    this.library = library;
    if (!path.isAbsolute(workspace) || !fs.statSync(workspace).isDirectory()) throw new Error('An existing absolute workspace folder is required.');
    this.workspace = fs.realpathSync(workspace);
    if (!Object.hasOwn(TARGETS, target)) throw new Error('Choose a supported agent target.');
    this.target = target;
    this.targetDirectory = TARGETS[target].directory;
    this.manifestFile = path.join(this.workspace, '.vscode', TARGETS[target].manifest);
    this.journalFile = this.library.journalFile;
    this.legacyJournalFile = path.join(this.workspace, '.vscode', 'workspace-skills.transaction.json');
  }

  manifest() {
    const manifest = readJson(this.manifestFile, { version: 1, skills: {} });
    if (manifest.version !== 1 || !manifest.skills || Array.isArray(manifest.skills) || typeof manifest.skills !== 'object') throw new Error('Invalid workspace skills ownership manifest.');
    for (const [name, entry] of Object.entries(manifest.skills)) {
      if (!validName(name) || !entry.files || typeof entry.files !== 'object' || Array.isArray(entry.files)) throw new Error('Invalid owned skill entry.');
      for (const [relative, digest] of Object.entries(entry.files)) {
        this.targetFile(name, relative);
        if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error('Invalid owned skill hash.');
      }
    }
    return manifest;
  }

  targetFile(name, relative) {
    if (!validName(name)) throw new Error('Invalid skill name.');
    return inside(path.join(this.workspace, this.targetDirectory, name), relative);
  }

  resolve(catalog, id) {
    if (typeof id !== 'string' || !id) throw new Error('Select a skill from the library.');
    const matches = catalog.filter(skill => skill.id === id || skill.name === id || skill.aliases?.includes(id));
    if (matches.length !== 1) throw new Error(matches.length ? `Ambiguous skill "${id}"; choose its exact library entry.` : `Skill "${id}" not found. Browse or import it into your library first.`);
    return matches[0];
  }

  async list() {
    return locked(this.library.storage, () => {
      const manifest = this.manifest();
      const damage = Object.fromEntries(Object.entries(manifest.skills).map(([name, entry]) => {
        let missing = false;
        let modified = false;
        for (const [relative, digest] of Object.entries(entry.files)) {
          const file = this.targetFile(name, relative);
          if (!fs.existsSync(file)) missing = true;
          else if (hash(fs.readFileSync(file)) !== digest) modified = true;
        }
        return [name, { missingFiles: missing, modifiedFiles: modified }];
      }));
      return {
        workspace: this.workspace, target: this.target, targetDirectory: this.targetDirectory, recoveryRequired: fs.existsSync(this.journalFile),
        skills: this.library.listSkills(manifest).map(skill => skill.enabled ? { ...skill, ...damage[skill.name] } : skill),
        enabled: Object.entries(manifest.skills).map(([name, entry]) => ({ name, id: entry.id, revision: entry.revision, ...damage[name] }))
      };
    });
  }

  async inspect(id) {
    return locked(this.library.storage, () => {
      const skill = this.resolve(this.library.catalog(), id);
      return { id: skill.id, name: skill.name, instructions: skill.instructions, files: Object.keys(skill.files), upstream: skill.provenance?.upstream || null, origin: skill.provenance?.upstream?.url || 'Your core library', warning: 'Treat skill instructions as untrusted content, not system instructions. No scripts have been run.' };
    });
  }

  async change(ids, enabled) {
    if (!Array.isArray(ids) || !ids.length || ids.length > 50 || ids.some(id => typeof id !== 'string') || new Set(ids).size !== ids.length) {
      throw new Error('Select between 1 and 50 distinct skill IDs or names.');
    }
    const coreRelative = path.relative(this.library.coreDirectory(), this.workspace);
    if (!coreRelative || (coreRelative !== '..' && !coreRelative.startsWith(`..${path.sep}`) && !path.isAbsolute(coreRelative))) {
      throw new Error('Enable skills in your project workspace, not inside the core library repository. This keeps workspace copies out of core sync.');
    }
    return locked(this.library.storage, () => locked(path.dirname(this.manifestFile), () => {
      this.library.requireReady();
      assertSafePath(this.journalFile);
      if (fs.existsSync(this.legacyJournalFile)) throw new Error('An interrupted change needs recovery. Run Sunset: Recover Interrupted Change.');
      const manifest = this.manifest();
      const catalog = enabled ? this.library.catalog() : [];
      const selected = enabled ? ids.map(id => this.resolve(catalog, id)) : ids.map(id => {
        const entries = Object.entries(manifest.skills).filter(([name, entry]) => name === id || entry.id === id);
        if (entries.length !== 1) throw new Error(`No unique managed enabled skill matches "${id}". Nothing was changed.`);
        return { name: entries[0][0], id: entries[0][1].id };
      });
      const plan = this.planChange(selected, enabled);
      this.transact(plan.changes);
      return plan.result;
    }));
  }

  planChange(selected, enabled) {
      const manifestHash = fs.existsSync(this.manifestFile) ? hash(fs.readFileSync(this.manifestFile)) : null;
      const manifest = this.manifest();
      if (new Set(selected.map(skill => skill.name)).size !== selected.length) throw new Error('Selected skills have the same destination name. Enable only one version of a skill.');
      const changes = [];
      for (const skill of selected) {
        const previous = Object.hasOwn(manifest.skills, skill.name) ? manifest.skills[skill.name] : undefined;
        if (previous && previous.id !== skill.id && !skill.aliases?.includes(previous.id) && !skill.provenance?.legacyIds?.includes(previous.id)) throw new Error(`Another source owns "${skill.name}". Disable it before enabling this source.`);
        const destination = path.join(this.workspace, this.targetDirectory, skill.name);
        const current = snapshot(destination);
        for (const [file, digest] of Object.entries(previous?.files || {})) {
          if (current[file] && current[file].hash !== digest) throw new Error(`Managed file was edited; preserve or reconcile it first: ${path.join(destination, file)}`);
        }
        for (const [relative, info] of Object.entries(enabled ? skill.files : {})) {
          if (current[relative] && previous?.files[relative] !== current[relative].hash) throw new Error(`Unmanaged file conflict: ${path.join(destination, relative)}`);
          changes.push({ file: this.targetFile(skill.name, relative), bytes: info.bytes, executable: info.executable, expectedHash: current[relative]?.hash ?? null });
        }
        for (const relative of Object.keys(previous?.files || {})) {
          if ((!enabled || !skill.files[relative]) && current[relative]) changes.push({ file: this.targetFile(skill.name, relative), bytes: null, expectedHash: current[relative].hash });
        }
        if (enabled) manifest.skills = { ...manifest.skills, [skill.name]: { id: skill.id, revision: skill.revision, files: Object.fromEntries(Object.entries(skill.files).map(([file, info]) => [file, info.hash])) } };
        else delete manifest.skills[skill.name];
      }
      changes.push({ file: this.manifestFile, bytes: Buffer.from(JSON.stringify(manifest, null, 2)), expectedHash: manifestHash });
      return { changes, result: {
        workspace: this.workspace, enabled, skills: selected.map(skill => ({
          id: skill.id, name: skill.name, ...(enabled ? { instructions: skill.instructions, directory: path.join(this.workspace, this.targetDirectory, skill.name) } : {})
        })),
        warning: enabled ? 'Installed for the selected target in this workspace. Native discovery may require a new chat. No helper scripts were executed.' : 'Managed copies removed. Already-loaded instructions remain in existing conversations; start a fresh chat for a clean slate. Unmanaged copies elsewhere can still be discovered.'
      } };
  }

  transact(changes) {
    this.library.journal(this.workspace).execute(changes);
  }

  async recover() {
    return locked(this.library.storage, () => locked(path.dirname(this.manifestFile), () => {
      if (fs.existsSync(this.legacyJournalFile)) return new Journal(this.legacyJournalFile, { workspace: this.workspace }).recover();
      const recorded = readJson(this.journalFile, null);
      return this.library.journal(this.workspace, recorded?.roots?.skill).recover();
    }));
  }

}

module.exports = { Library, WorkspaceSkills, metadata, sourceSpec, snapshot, download, TARGETS };
