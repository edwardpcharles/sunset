const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { name, version } = require('../package.json');

const target = process.argv[2];
const supported = ['win32-x64', 'win32-arm64', 'darwin-x64', 'darwin-arm64', 'linux-x64', 'linux-arm64'];
if (!supported.includes(target)) throw new Error(`Choose a package target: ${supported.join(', ')}`);
if (target !== `${process.platform}-${process.arch}`) {
  throw new Error(`Build ${target} on a matching native runner so the bundled Git has the correct architecture.`);
}

for (const args of [
  [path.join(__dirname, 'build-extension.cjs')],
  [path.join(path.dirname(require.resolve('@vscode/vsce/package.json')), 'vsce'), 'package', '--target', target, '--allow-missing-repository', '--no-rewrite-relative-links', '--no-dependencies', '--out', path.join('dist', `${name}-${version}-${target}.vsix`)]
]) {
  const result = spawnSync(process.execPath, args, { stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Packaging command failed (${result.status ?? result.signal}).`);
}
