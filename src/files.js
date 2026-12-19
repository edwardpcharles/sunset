const fs = require('node:fs');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');

function hash(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function atomicWrite(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    const fd = fs.openSync(temp, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, content);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temp, file);
  } finally {
    if (fs.existsSync(temp)) fs.unlinkSync(temp);
  }
}

function assertSafePath(file) {
  let cursor = path.resolve(file);
  while (true) {
    try {
      if (fs.lstatSync(cursor).isSymbolicLink()) throw new Error(`Refusing a symlink/junction: ${cursor}`);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
}

function inside(root, relative) {
  if (typeof relative !== 'string' || relative.includes('\\') || relative.includes('\0') ||
      relative.split('/').some(part => part === '..' || part === '' || (part === '.' && relative !== '.'))) {
    throw new Error('Use a repository-relative skill path without traversal.');
  }
  const target = path.resolve(root, relative);
  const local = path.relative(root, target);
  if (local.startsWith(`..${path.sep}`) || local === '..' || path.isAbsolute(local)) throw new Error('Skill path escapes the repository.');
  assertSafePath(target);
  return target;
}

async function withAsyncLock(directory, operation) {
  assertSafePath(directory);
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, '.workspace-skills-lock');
  let fd;
  try { fd = fs.openSync(file, 'wx', 0o600); }
  catch (error) {
    if (error.code === 'EEXIST') throw new Error(`Another operation holds ${file}. Retry after it completes. If it crashed, verify that process exited before removing the lock.`);
    throw error;
  }
  try { fs.writeFileSync(fd, JSON.stringify({ pid: process.pid })); return await operation(); }
  finally { fs.closeSync(fd); fs.unlinkSync(file); }
}

module.exports = { hash, atomicWrite, assertSafePath, inside, withAsyncLock };
