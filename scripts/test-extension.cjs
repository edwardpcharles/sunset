const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn, execFileSync } = require('node:child_process');

async function main() {
  const root = path.resolve(__dirname, '..');
  const executable = process.env.VSCODE_EXECUTABLE || ({
    win32: path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Microsoft VS Code', 'Code.exe'),
    darwin: '/Applications/Visual Studio Code.app/Contents/MacOS/Electron',
    linux: '/usr/share/code/code'
  })[process.platform];
  if (!executable || !fs.existsSync(executable)) throw new Error('Set VSCODE_EXECUTABLE to the VS Code executable to run isolated extension-host tests.');
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'sunset-skills-host-'));
  try {
    const workspace = path.join(fixture, 'test workspace');
    fs.mkdirSync(workspace);
    const profile = path.join(fixture, 'profile');
    const extensions = path.join(fixture, 'extensions');
    let developmentPath = root;
    if (process.argv.includes('--vsix')) {
      const version = require('../package.json').version;
      const vsix = path.join(root, 'dist', `sunset-skills-${version}.vsix`);
      const cli = process.env.VSCODE_CLI || (process.platform === 'win32'
        ? path.join(path.dirname(executable), 'bin', executable.toLowerCase().includes('insiders') ? 'code-insiders.cmd' : 'code.cmd')
        : process.platform === 'darwin'
          ? path.resolve(path.dirname(executable), '..', 'Resources', 'app', 'bin', 'code')
          : path.join(path.dirname(executable), 'bin', 'code'));
      if (process.platform === 'win32') {
        execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '& $env:WS_CODE_CLI --user-data-dir $env:WS_PROFILE --extensions-dir $env:WS_EXTENSIONS --install-extension $env:WS_VSIX --force; exit $LASTEXITCODE'], {
          stdio: 'inherit', env: { ...process.env, WS_CODE_CLI: cli, WS_PROFILE: profile, WS_EXTENSIONS: extensions, WS_VSIX: vsix }, timeout: 60000
        });
      } else {
        execFileSync(cli, ['--user-data-dir', profile, '--extensions-dir', extensions, '--install-extension', vsix, '--force'], { stdio: 'inherit', timeout: 60000 });
      }
      const installed = fs.readdirSync(extensions).find(name => name.startsWith('edwardpcharles.sunset-skills-'));
      if (!installed) throw new Error('VSIX was not installed into the isolated extensions directory.');
      developmentPath = path.join(extensions, installed);
      console.log(`Testing installed VSIX payload: ${developmentPath}`);
    }
    const child = spawn(executable, [
      '--user-data-dir', profile, '--extensions-dir', extensions,
      '--extensionDevelopmentPath', developmentPath, '--extensionTestsPath', path.join(root, 'test', 'extension-host.cjs'),
      '--disable-extensions', '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes', '--new-window', workspace
    ], { env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined }, stdio: 'inherit' });
    const timer = setTimeout(() => child.kill(), 120000);
    const code = await new Promise((resolve, reject) => { child.on('error', reject); child.on('exit', resolve); });
    clearTimeout(timer);
    if (code !== 0) throw new Error(`Extension-host test exited with ${code}.`);
    console.log('Isolated VS Code extension-host test passed.');
  } finally { fs.rmSync(fixture, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
