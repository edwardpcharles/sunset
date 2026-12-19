const fs = require('node:fs');
const path = require('node:path');
const { hash, inside, assertSafePath, withAsyncLock: locked } = require('../src/files');

function instructionTarget(file) {
  if (file === '.github/copilot-instructions.md') return 'copilot';
  if (file === 'CLAUDE.md') return 'claude';
  if (file === 'AGENTS.md') return 'agents';
  if (typeof file === 'string' && /^\.github\/instructions\/(?:[a-zA-Z0-9][a-zA-Z0-9_-]*\/)*[a-zA-Z0-9][a-zA-Z0-9._-]*\.instructions\.md$/.test(file)) return 'copilot';
  return null;
}

function text(bytes, file) {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch (error) { throw new Error(`Instruction file must contain UTF-8 text: ${file}. ${error.message}`); }
}

function catalog(library) {
  if (!library.config()) return [];
  const root = library.coreDirectory();
  const entries = new Map();
  for (const prefix of ['', 'instructions/']) {
    const add = destination => {
      const file = inside(root, `${prefix}${destination}`);
      if (!fs.existsSync(file)) return;
      if (!fs.statSync(file).isFile()) throw new Error(`Instruction path must be a file: ${file}`);
      const bytes = fs.readFileSync(file);
      let error;
      try { text(bytes, file); } catch (failure) { error = failure.message; }
      const key = destination.toLowerCase();
      if (entries.has(key) && entries.get(key).destination !== destination) throw new Error(`Case-colliding instruction paths: ${destination}`);
      entries.set(key, {
        id: `${library.config().core.id}:${prefix}${destination}`, name: destination,
        destination, target: instructionTarget(destination), file, bytes, revision: hash(bytes), ...(error ? { error } : {})
      });
    };
    for (const file of ['AGENTS.md', 'CLAUDE.md', '.github/copilot-instructions.md']) add(file);
    const directory = inside(root, `${prefix}.github/instructions`);
    if (!fs.existsSync(directory)) continue;
    let visited = 0;
    const walk = (folder, depth) => {
      assertSafePath(folder);
      if (++visited > 5000 || depth > 12) throw new Error(`Instruction scan exceeds 5,000 directories or 12 levels: ${directory}`);
      for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
        const file = path.join(folder, entry.name);
        assertSafePath(file);
        if (entry.isDirectory()) walk(file, depth + 1);
        else {
          const destination = path.relative(path.join(root, prefix), file).split(path.sep).join('/');
          if (instructionTarget(destination)) add(destination);
        }
      }
    };
    walk(directory, 0);
  }
  return [...entries.values()];
}

function resolve(library, id) {
  const entry = catalog(library).find(item => item.id === id);
  if (!entry) throw new Error('Choose an instruction file from the connected library.');
  return entry;
}

function listInstructions(library, target) {
  return catalog(library).map(({ bytes, file, ...entry }) => ({ ...entry, applicable: target === undefined || entry.target === (target === 'codex' ? 'agents' : target) }));
}

async function importInstruction(library, file) {
  return locked(library.storage, () => {
    library.requireReady();
    assertSafePath(file);
    if (!fs.statSync(file).isFile()) throw new Error('Choose an instruction file.');
    const name = path.basename(file);
    const destination = name === 'copilot-instructions.md' ? `.github/${name}`
      : name.endsWith('.instructions.md') ? `.github/instructions/${name}` : name;
    if (!instructionTarget(destination)) throw new Error('Choose AGENTS.md, CLAUDE.md, copilot-instructions.md, or a *.instructions.md file.');
    const bytes = fs.readFileSync(file);
    if (!text(bytes, file).trim()) throw new Error('Instruction file is empty.');
    if (catalog(library).some(entry => entry.destination.toLowerCase() === destination.toLowerCase())) throw new Error(`This library already contains ${destination}. Edit its library copy instead.`);
    const output = inside(library.coreDirectory(), `instructions/${destination}`);
    if (fs.existsSync(output)) throw new Error(`Library file already exists: ${output}`);
    library.journal().execute([{ scope: 'library', file: output, bytes, expectedHash: null }]);
    return { name: destination };
  });
}

async function removeInstruction(library, id) {
  return locked(library.storage, () => {
    library.requireReady();
    const entry = resolve(library, id);
    library.journal().execute([{ scope: 'library', file: entry.file, bytes: null, expectedHash: entry.revision }]);
  });
}

class WorkspaceInstructions {
  constructor(library, workspace, target = 'copilot') {
    this.library = library;
    if (!path.isAbsolute(workspace) || !fs.statSync(workspace).isDirectory()) throw new Error('An existing absolute workspace folder is required.');
    if (!['copilot', 'claude', 'codex', 'agents'].includes(target)) throw new Error('Choose a supported agent target.');
    this.workspace = fs.realpathSync(workspace);
    this.target = target === 'codex' ? 'agents' : target;
    this.manifestFile = path.join(this.workspace, '.vscode', 'sunset-instructions.json');
  }

  manifest() {
    assertSafePath(this.manifestFile);
    const manifest = fs.existsSync(this.manifestFile) ? JSON.parse(fs.readFileSync(this.manifestFile, 'utf8')) : { version: 1, files: {} };
    if (!manifest || manifest.version !== 1 || !manifest.files || typeof manifest.files !== 'object' || Array.isArray(manifest.files)) throw new Error('Invalid workspace instruction ownership manifest.');
    const destinations = new Set();
    for (const [file, entry] of Object.entries(manifest.files)) {
      if (!instructionTarget(file) || !entry || typeof entry.id !== 'string' || !/^[a-f0-9]{64}$/.test(entry.hash) || !/^[a-f0-9]{64}$/.test(entry.revision) ||
          (entry.original !== null && (typeof entry.original !== 'string' || Buffer.from(entry.original, 'base64').toString('base64') !== entry.original))) throw new Error('Invalid managed instruction entry.');
      inside(this.workspace, file);
      if (destinations.has(file.toLowerCase())) throw new Error('Case-colliding managed instruction paths.');
      destinations.add(file.toLowerCase());
    }
    return manifest;
  }

  async list() {
    return locked(this.library.storage, () => {
      const manifest = this.manifest();
      const installed = Object.entries(manifest.files).filter(([file]) => instructionTarget(file) === this.target).map(([file, entry]) => {
        const destination = inside(this.workspace, file);
        const current = fs.existsSync(destination) ? hash(fs.readFileSync(destination)) : null;
        return { id: entry.id, name: file, revision: entry.revision, missingFiles: current === null, modifiedFiles: current !== null && current !== entry.hash };
      });
      return {
        instructions: listInstructions(this.library, this.target).map(entry => {
          const previous = installed.find(item => item.id === entry.id);
          return { ...entry, enabled: Boolean(previous), missingFiles: previous?.missingFiles, modifiedFiles: previous?.modifiedFiles, updateAvailable: Boolean(previous && previous.revision !== entry.revision) };
        }),
        installedInstructions: installed
      };
    });
  }

  async change(id, enabled, { mode, expectedToken } = {}) {
    if (mode !== undefined && !['overwrite', 'append'].includes(mode)) throw new Error('Choose Overwrite or Append.');
    return locked(this.library.storage, () => locked(path.dirname(this.manifestFile), () => {
      this.library.requireReady();
      const local = path.relative(this.library.coreDirectory(), this.workspace);
      if (!local || (local !== '..' && !local.startsWith(`..${path.sep}`) && !path.isAbsolute(local))) throw new Error('Install instructions in your project, not inside the library repository.');
      if (fs.existsSync(path.join(this.workspace, '.vscode', 'workspace-skills.transaction.json'))) throw new Error('Recover the interrupted workspace change before managing instructions.');
      const manifest = this.manifest();
      const manifestHash = fs.existsSync(this.manifestFile) ? hash(fs.readFileSync(this.manifestFile)) : null;
      const entry = enabled ? resolve(this.library, id) : Object.entries(manifest.files).filter(([file, record]) => instructionTarget(file) === this.target && record.id === id).map(([destination]) => ({ destination, id }))[0];
      if (!entry || instructionTarget(entry.destination) !== this.target) throw new Error('Choose an instruction file for the selected agent.');
      const destination = inside(this.workspace, entry.destination);
      const current = fs.existsSync(destination) ? fs.readFileSync(destination) : null;
      const currentHash = current === null ? null : hash(current);
      const previous = Object.hasOwn(manifest.files, entry.destination) ? manifest.files[entry.destination] : undefined;
      const changes = [];
      if (enabled) {
        if (entry.error) throw new Error(entry.error);
        if (previous && previous.id !== id) throw new Error(`Another library instruction owns ${entry.destination}. Remove its installed copy before adding this one.`);
        const token = hash(JSON.stringify({ workspace: this.workspace, destination, config: hash(fs.readFileSync(this.library.file)), id, revision: entry.revision, currentHash, manifestHash }));
        if (expectedToken !== undefined && token !== expectedToken) throw new Error('Library or workspace instructions changed while choosing. Try again.');
        if (previous?.id === id && previous.revision === entry.revision && previous.hash === currentHash) return { upToDate: true };
        if (current !== null && !mode) return { conflict: true, file: destination, token };
        let bytes = entry.bytes;
        if (current !== null && mode === 'append') {
          if (previous && previous.hash !== currentHash) throw new Error(`Cannot append an update to an edited managed instruction. Reconcile the edits or choose Overwrite: ${destination}`);
          const base = previous ? (previous.original === null ? null : Buffer.from(previous.original, 'base64')) : current;
          if (base !== null) {
            const before = text(base, destination);
            const incoming = text(bytes, entry.file);
            const body = entry.destination.startsWith('.github/instructions/')
              ? incoming.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '') : incoming;
            const newline = before.includes('\r\n') ? '\r\n' : '\n';
            bytes = Buffer.concat([base, Buffer.from(before.length ? (before.endsWith('\n') ? newline : newline + newline) : ''), Buffer.from(body)]);
          }
        }
        const original = previous?.id === id && previous.hash === currentHash ? previous.original : current?.toString('base64') ?? null;
        manifest.files[entry.destination] = { id, revision: entry.revision, hash: hash(bytes), original };
        changes.push({ file: destination, bytes, expectedHash: currentHash });
      } else {
        if (!previous) throw new Error('This workspace instruction is not managed by Sunset.');
        if (currentHash !== null && currentHash !== previous.hash) throw new Error(`Workspace instruction was edited. Preserve or reconcile it before removing: ${destination}`);
        if (current !== null) changes.push({ file: destination, bytes: previous.original === null ? null : Buffer.from(previous.original, 'base64'), expectedHash: currentHash });
        delete manifest.files[entry.destination];
      }
      changes.push({ file: this.manifestFile, bytes: Buffer.from(JSON.stringify(manifest, null, 2)), expectedHash: manifestHash });
      this.library.journal(this.workspace).execute(changes);
      return { changed: true };
    }));
  }
}

module.exports = { instructionTarget, listInstructions, resolveInstruction: resolve, importInstruction, removeInstruction, WorkspaceInstructions };
