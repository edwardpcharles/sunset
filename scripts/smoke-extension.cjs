const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { Library, WorkspaceSkills } = require('../extension/core');

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sunset-smoke-'));
  try {
    const workspace = path.join(root, 'workspace');
    fs.mkdirSync(workspace);
    const library = new Library(path.join(root, 'storage'));
    await library.initialize('');
    await library.createSkill('---\nname: smoke-test\ndescription: Check installation without executing scripts.\n---\n# Test\n', { 'scripts/check.js': 'throw Error("Never run me");' });
    const manager = new WorkspaceSkills(library, workspace, 'agents');
    await manager.change(['smoke-test'], true);
    assert.ok(fs.existsSync(path.join(workspace, '.agents', 'skills', 'smoke-test', 'scripts', 'check.js')));
    assert.equal((await new WorkspaceSkills(library, workspace, 'codex').list()).enabled.length, 1);
    await manager.change(['smoke-test'], false);
    if (process.argv.includes('--network')) {
      await library.importSource({ url: 'https://github.com/anthropics/skills.git', skill_path: 'skills/frontend-design' });
      await library.updateSkill('frontend-design');
      await manager.change(['frontend-design'], true);
      await manager.change(['frontend-design'], false);
      const input = { url: 'https://github.com/DietrichGebert/ponytail' };
      const discovered = await library.discoverImport(input);
      assert.equal(library.catalog().some(skill => skill.name === 'ponytail'), false, 'Discovery alone must not add skills');
      const canonical = discovered.skills.filter(item => item.path.startsWith('skills/'));
      assert.equal(canonical.length, 6);
      assert.ok(discovered.skills.filter(item => item.name === 'ponytail').length > 1);
      assert.ok(discovered.shared.some(folder => folder.path === 'scripts'));
      console.log(`Ponytail sidebar discovery: ${discovered.skills.length} folders; canonical selection: ${canonical.length}; helpers: ${discovered.shared.map(folder => folder.path).join(', ')}`);
      const ponytail = await library.importSource(input, {
        expectedToken: discovered.libraryToken,
        selectSkills: async ({ cached }) => {
          assert.equal(cached, true);
          return { paths: canonical.map(item => item.path), sharedPaths: ['scripts'] };
        }
      });
      assert.equal(ponytail.names.length, 6);
      await manager.change(['ponytail'], true);
      assert.ok(fs.existsSync(path.join(workspace, '.agents', 'skills', 'ponytail', '_shared', 'scripts')));
      await manager.change(['ponytail'], false);
      const tasteInput = { url: 'https://github.com/Leonxlnx/taste-skill' };
      const tasteDiscovery = await library.discoverImport(tasteInput);
      const taste = tasteDiscovery.skills.find(skill => skill.path === 'skills/taste-skill');
      assert.ok(taste, 'The reported taste-skill repository must be discoverable');
      await library.importSource(tasteInput, {
        expectedToken: tasteDiscovery.libraryToken,
        selectSkills: async () => ({ paths: [taste.path], sharedPaths: [] })
      });
      await manager.change([taste.name], true);
      const tasteDirectory = path.join(workspace, '.agents', 'skills', taste.name);
      const detail = await manager.inspect(taste.name);
      assert.equal(detail.files.length, taste.files);
      assert.ok(fs.existsSync(path.join(tasteDirectory, 'scripts', 'gate.mjs')));
      await manager.change([taste.name], false);
      await library.removeSkill(taste.name);
      console.log(`Taste-skill: discovered, imported, installed and removed all ${taste.files} files without size/count caps or script execution.`);
      console.log('Live repository import, Ponytail root discovery/consolidation, explicit author update and install/disable passed.');
    }
    console.log('Sunset smoke passed: library creation, resources, shared-target ownership and disable. No MCP required.');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
