const esbuild = require('esbuild');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const gitDirectory = path.resolve(__dirname, '..', 'node_modules', 'dugite', 'git');
if (!fs.existsSync(path.join(gitDirectory, process.platform === 'win32' ? 'cmd' : 'bin', process.platform === 'win32' ? 'git.exe' : 'git'))) {
  throw new Error('Embedded Git is missing. Restore dependencies with npm ci before building.');
}
const gitOutput = path.resolve(__dirname, '..', 'dist', 'git');
const aliases = new Map();
if (process.platform !== 'win32') {
  // VSIX expands symlinks into full files, so keep Git's builtin aliases small.
  const core = path.join(gitDirectory, 'libexec', 'git-core');
  const builtins = new Set(execFileSync(path.join(gitDirectory, 'bin', 'git'), ['--list-cmds=builtins'], { encoding: 'utf8' }).trim().split('\n'));
  for (const entry of fs.readdirSync(core, { withFileTypes: true })) {
    const command = entry.name.startsWith('git-') ? entry.name.slice(4) : '';
    const source = path.join(core, entry.name);
    if (entry.isSymbolicLink() && fs.readlinkSync(source) === 'git' && /^[a-z0-9-]+$/.test(command) && builtins.has(command)) {
      aliases.set(source, command);
    }
  }
}
fs.rmSync(gitOutput, { recursive: true, force: true });
fs.cpSync(gitDirectory, gitOutput, { recursive: true, verbatimSymlinks: true, filter: source => !aliases.has(source) });
for (const [source, command] of aliases) {
  const destination = path.join(gitOutput, path.relative(gitDirectory, source));
  fs.writeFileSync(destination, `#!/bin/sh\nexec "$(dirname "$0")/git" ${command} "$@"\n`, { mode: 0o755 });
}

const result = esbuild.buildSync({
  entryPoints: {
    extension: path.resolve(__dirname, '..', 'extension', 'extension.js')
  },
  outdir: path.resolve(__dirname, '..', 'dist'),
  outExtension: { '.js': '.cjs' },
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  metafile: true,
  external: ['vscode'],
  logLevel: 'info'
});

const packages = new Map();
for (const input of Object.keys(result.metafile.inputs)) {
  if (!input.includes('node_modules')) continue;
  let directory = path.dirname(path.resolve(input));
  while (directory !== path.dirname(directory)) {
    const manifest = path.join(directory, 'package.json');
    if (fs.existsSync(manifest)) {
      const pkg = JSON.parse(fs.readFileSync(manifest, 'utf8'));
      if (pkg.name && pkg.version) {
        const key = `${pkg.name}@${pkg.version}`;
        if (!packages.has(key)) {
          const names = fs.readdirSync(directory).filter(name => /^(licen[sc]e|copying|notice)([.-].*)?$/i.test(name) && fs.statSync(path.join(directory, name)).isFile());
          if (!names.length) throw new Error(`Missing bundled dependency license: ${key}`);
          packages.set(key, `${key}\nLicense: ${pkg.license || 'See included license text'}\nSource: https://www.npmjs.com/package/${pkg.name}/v/${pkg.version}\n\n${names.map(name => fs.readFileSync(path.join(directory, name), 'utf8')).join('\n')}`);
        }
        break;
      }
    }
    directory = path.dirname(directory);
  }
}
const gitNotice = `Embedded Git\nSource: https://github.com/desktop/dugite-native\n\n${fs.readFileSync(path.join(__dirname, 'GIT-LICENSE.txt'), 'utf8')}`;
fs.writeFileSync(path.resolve(__dirname, '..', 'dist', 'THIRD_PARTY_NOTICES.txt'), [...packages].sort(([a], [b]) => a.localeCompare(b)).map(([, text]) => text).concat(gitNotice).join('\n\n--------------------\n\n'));
