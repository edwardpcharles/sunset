const fs = require('node:fs');
const path = require('node:path');
const { atomicWrite, hash, inside, assertSafePath } = require('../src/files');
const { instructionTarget } = require('./instructions');

class Journal {
  constructor(file, roots) {
    this.file = file;
    this.roots = roots;
  }

  resolve(scope, relative) {
    const root = this.roots[scope];
    if (!root) throw new Error(`Open the workspace recorded in the recovery journal before recovering ${scope} changes.`);
    const allowed = scope === 'workspace'
      ? /^\.vscode\/(?:workspace-skills|sunset-claude|sunset-agents|sunset-instructions)\.json$/.test(relative) || instructionTarget(relative) || /^\.(?:github|claude|agents)\/skills\/[a-z0-9][a-z0-9-]{0,63}\//.test(relative)
      : scope === 'library'
        ? relative === '.workspace-skills/provenance.json' || instructionTarget(relative) || (relative.startsWith('instructions/') && instructionTarget(relative.slice('instructions/'.length))) || /^skills\/[a-z0-9][a-z0-9-]{0,63}\//.test(relative)
        : scope === 'skill'
          ? relative.split('/').every(part => part && !['.', '..', '.git'].includes(part))
          : scope === 'storage' && relative === 'library.json';
    if (!allowed) throw new Error('Unsafe recovery journal path.');
    return inside(root, relative);
  }

  execute(changes) {
    assertSafePath(this.file);
    if (fs.existsSync(this.file)) throw new Error('An interrupted change needs recovery. Run Sunset: Recover Interrupted Change.');
    const usedRoots = {};
    const entries = changes.map(change => {
      const scope = change.scope || 'workspace';
      const relative = path.relative(this.roots[scope], change.file).split(path.sep).join('/');
      const file = this.resolve(scope, relative);
      usedRoots[scope] = this.roots[scope];
      const exists = fs.existsSync(file);
      const before = exists ? fs.readFileSync(file) : null;
      if ((before === null ? null : hash(before)) !== change.expectedHash) throw new Error(`File changed during review: ${file}. Reconcile your edits and retry.`);
      return {
        scope, file: relative, before: before?.toString('base64') ?? null,
        beforeMode: exists ? fs.statSync(file).mode : null, afterHash: change.bytes === null ? null : hash(change.bytes)
      };
    });
    const encoded = JSON.stringify({ version: 2, roots: usedRoots, changes: entries });
    atomicWrite(this.file, encoded);
    try {
      for (const change of changes) {
        assertSafePath(change.file);
        const current = fs.existsSync(change.file) ? hash(fs.readFileSync(change.file)) : null;
        if (current !== change.expectedHash) throw new Error(`File changed during the operation: ${change.file}. Preserve the newer edit and recover the interrupted change.`);
        if (change.bytes === null) fs.unlinkSync(change.file);
        else {
          atomicWrite(change.file, change.bytes);
          if (process.platform !== 'win32') fs.chmodSync(change.file, change.executable ? 0o700 : 0o600);
        }
      }
      fs.unlinkSync(this.file);
    } catch (error) {
      try { this.recover(); }
      catch (recovery) { throw new Error(`Change failed: ${error.message}. Recovery needs attention: ${recovery.message}`); }
      throw new Error(`Change failed and was rolled back: ${error.message}`);
    }
  }

  recover() {
    assertSafePath(this.file);
    if (!fs.existsSync(this.file)) return { recovered: false, message: 'No interrupted change exists.' };
    const journal = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    if (![1, 2].includes(journal.version) || !Array.isArray(journal.changes)) throw new Error('Invalid recovery journal; inspect it manually.');
    for (const [scope, root] of Object.entries(journal.roots || {})) {
      if (this.roots[scope] !== root) throw new Error(`Recovery requires the original ${scope} folder: ${root}`);
    }
    const entries = journal.changes.map(entry => {
      if (typeof entry.file !== 'string') throw new Error('Unsafe recovery journal path.');
      const file = this.resolve(entry.scope || 'workspace', entry.file);
      if ((entry.before !== null && typeof entry.before !== 'string') || (entry.afterHash !== null && !/^[a-f0-9]{64}$/.test(entry.afterHash))) throw new Error('Invalid recovery entry.');
      const original = entry.before === null ? null : Buffer.from(entry.before, 'base64');
      const current = fs.existsSync(file) ? hash(fs.readFileSync(file)) : null;
      if (current !== entry.afterHash && current !== (original === null ? null : hash(original))) throw new Error(`Recovery would overwrite a newer edit: ${file}`);
      return { file, original, mode: entry.beforeMode };
    });
    for (const entry of entries.reverse()) {
      if (entry.original === null) { if (fs.existsSync(entry.file)) fs.unlinkSync(entry.file); }
      else {
        atomicWrite(entry.file, entry.original);
        if (entry.mode !== null && entry.mode !== undefined && process.platform !== 'win32') fs.chmodSync(entry.file, entry.mode);
      }
    }
    fs.unlinkSync(this.file);
    return { recovered: true };
  }
}

module.exports = { Journal };
