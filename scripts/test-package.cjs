const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { resolveGitBinary, resolveGitExecPath, setupEnvironment } = require('dugite/build/lib/git-environment');
const { name, version } = require('../package.json');

const target = process.argv[2];
if (target !== `${process.platform}-${process.arch}`) throw new Error('Test the package on its matching native platform.');
const archive = path.resolve('dist', `${name}-${version}-${target}.vsix`);
const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'sunset-package-'));
try {
  if (process.platform === 'linux') execFileSync('unzip', ['-q', archive, '-d', root], { stdio: 'inherit' });
  else execFileSync('tar', ['-xf', archive, '-C', root], { stdio: 'inherit' });
  const manifest = fs.readFileSync(path.join(root, 'extension.vsixmanifest'), 'utf8');
  assert.ok(manifest.includes(`TargetPlatform="${target}"`), 'VSIX target must match its native Git');
  const directory = path.join(root, 'extension', 'dist', 'git');
  const git = resolveGitBinary(directory);
  const env = setupEnvironment({
    LOCAL_GIT_DIRECTORY: directory,
    GIT_EXEC_PATH: resolveGitExecPath(directory, ''),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: path.join(root, 'empty-gitconfig'),
    GIT_TERMINAL_PROMPT: '0',
    ...(process.platform === 'win32' ? { PATH: `${path.join(directory, 'usr', 'bin')}${path.delimiter}${process.env.PATH || ''}` } : {})
  }).env;
  const run = (...args) => execFileSync(git, args, { env, encoding: 'utf8', timeout: 30000 });
  const work = path.join(root, 'work');
  const remote = path.join(root, 'remote.git');
  const clone = path.join(root, 'clone');
  run('init', '--initial-branch=main', work);
  run('-C', work, 'config', 'user.name', 'Sunset test');
  run('-C', work, 'config', 'user.email', 'sunset@example.invalid');
  if (process.platform !== 'win32') {
    const alias = path.join(directory, 'libexec', 'git-core', 'git-rev-parse');
    assert.ok(execFileSync(alias, ['--git-dir'], { cwd: work, env, encoding: 'utf8' }).trim());
  }
  fs.writeFileSync(path.join(work, 'test.txt'), 'packaged Git works\n');
  run('-C', work, 'add', 'test.txt');
  run('-C', work, 'commit', '-m', 'Test');
  run('clone', '--bare', work, remote);
  fs.writeFileSync(path.join(work, 'test.txt'), 'sync works\n');
  run('-C', work, 'commit', '-am', 'Update');
  run('-C', work, 'push', remote, 'main');
  run('clone', remote, clone);
  assert.equal(fs.readFileSync(path.join(clone, 'test.txt'), 'utf8'), 'sync works\n');
  console.log(`Packaged Git passed on ${target}.`);
} finally {
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
}
