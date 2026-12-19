const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { hash, withAsyncLock } = require('../src/files');

class CoreSync {
  constructor(library) {
    this.library = library;
  }

  async capture(expectedRemote, resolution) {
    const library = this.library;
    const config = library.requireReady();
    const root = library.coreDirectory();
    const git = (args, options) => library.git(['-C', root, ...args], options);
    const branch = await git(['symbolic-ref', '--quiet', '--short', 'HEAD'], { allowExitCodes: [1] });
    if (!branch) throw new Error('Your core library has a detached HEAD. Select a branch with Git before syncing.');
    const head = await git(['rev-parse', '--verify', '--quiet', 'HEAD'], { allowExitCodes: [1] });
    if (await git(['ls-files', '--unmerged'])) throw new Error('Resolve and commit the existing merge conflicts with Git before syncing again.');
    const remote = config.core.remote || config.core.url || null;
    let remoteHead = null;
    if (remote) {
      if (await git(['remote', 'get-url', '--push', 'origin']) !== remote) throw new Error('Core origin differs from the configured library remote. Reconcile it before syncing.');
      const advertised = await git(['ls-remote', '--heads', 'origin', `refs/heads/${branch}`]);
      if (advertised) {
        remoteHead = advertised.split(/\s/)[0];
        if (!/^[a-f0-9]{40,64}$/.test(remoteHead)) throw new Error('Remote returned an invalid commit ID.');
      }
      if (expectedRemote !== undefined && expectedRemote !== remoteHead) throw new Error('Your core remote changed during sync or while choosing a conflict action. Retry syncing.');
      if (expectedRemote === undefined && remoteHead) {
        await git(['fetch', '--no-tags', '--no-recurse-submodules', 'origin', branch]);
        if (await git(['rev-parse', 'FETCH_HEAD']) !== remoteHead) throw new Error('Your core remote changed while preparing sync. Retry.');
      }
    }
    const index = path.join(library.storage, `sync-index-${randomUUID()}`);
    const env = { GIT_INDEX_FILE: index };
    let tree;
    try {
      await git(head ? ['read-tree', head] : ['read-tree', '--empty'], { env });
      await git(['add', '--all', '--', '.'], { env });
      tree = await git(['write-tree'], { env });
    } finally { if (fs.existsSync(index)) fs.unlinkSync(index); }
    const empty = await git(['mktree'], { input: '' });
    const headTree = head ? await git(['rev-parse', `${head}^{tree}`]) : empty;
    const status = await git(['status', '--porcelain=v1', '-z', '--untracked-files=all'], { trim: false });
    const stagedHash = hash(await git(['ls-files', '--stage', '-z'], { trim: false }));
    let incoming = false;
    if (remoteHead && remoteHead !== head) {
      const conflict = message => {
        const error = new Error(message);
        error.code = 'SYNC_CONFLICT';
        error.remoteHead = remoteHead;
        throw error;
      };
      if (!head && !resolution) conflict('The remote already has history. Choose how to combine it with your local library.');
      const remoteBehind = head && await git(['merge-base', '--is-ancestor', remoteHead, head], { allowExitCodes: [1] }) !== null;
      if (!remoteBehind) {
        const remoteAhead = head && await git(['merge-base', '--is-ancestor', head, remoteHead], { allowExitCodes: [1] }) !== null;
        if ((!remoteAhead || tree !== headTree || status) && !resolution) conflict('Core library histories diverged or remote updates overlap local changes. Choose Merge or Force push. Nothing was changed.');
        incoming = !resolution;
      }
    }
    const changed = tree !== headTree;
    const action = incoming ? 'fast-forward' : changed ? (remote ? 'commit-and-push' : 'commit-local') : remote && head !== remoteHead ? 'push' : 'up-to-date';
    return { state: { root, branch, head, tree, status, stagedHash, remote, remoteHead, configHash: hash(fs.readFileSync(library.file)) }, action, changed, incoming };
  }

  async revalidate(captured, resolution) {
    const fresh = await this.capture(captured.state.remoteHead, resolution);
    if (JSON.stringify(fresh.state) !== JSON.stringify(captured.state) || fresh.action !== captured.action) throw new Error('Core library files, staging, branch, or configuration changed during sync. Retry syncing.');
    return fresh;
  }

  async syncNow({ resolution, expectedRemote } = {}) {
    if (resolution !== undefined && !['merge', 'force-push'].includes(resolution)) throw new Error('Choose Merge or Force push.');
    if (resolution && !/^[a-f0-9]{40,64}$/.test(expectedRemote)) throw new Error('Retry sync to review the current remote conflict.');
    return withAsyncLock(this.library.storage, async () => {
      const captured = await this.capture(expectedRemote, resolution);
      if (captured.changed || (resolution === 'merge' && captured.state.remoteHead !== captured.state.head)) {
        const git = args => this.library.git(['-C', captured.state.root, ...args], { env: { LC_ALL: 'C' } });
        try {
          await git(['var', 'GIT_AUTHOR_IDENT']);
          await git(['var', 'GIT_COMMITTER_IDENT']);
        } catch (error) {
          if (!/identity unknown|unable to auto-detect email|no (?:name|email) was given/i.test(error.message)) throw error;
          const missing = new Error('Set a name and email for library commits.');
          missing.code = 'GIT_IDENTITY_REQUIRED';
          missing.configHash = captured.state.configHash;
          throw missing;
        }
      }
      return this.apply(await this.revalidate(captured, resolution), resolution);
    });
  }

  async apply(fresh, resolution) {
    const git = (args, options) => this.library.git(['-C', fresh.state.root, ...args], options);
    let committed = false;
    let commit = fresh.state.head;
    try {
      if (fresh.incoming) {
        await git(['merge', '--ff-only', '--no-edit', fresh.state.remoteHead]);
        return { ok: true, pulled: true, committed: false, pushed: false, upstreamsChecked: false };
      }
      if (fresh.changed) {
        const commitMessage = 'Sync Sunset library\n\nCo-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>';
        commit = await git(['commit-tree', fresh.state.tree, ...(commit ? ['-p', commit] : []), '-m', commitMessage]);
        await git(['update-ref', `refs/heads/${fresh.state.branch}`, commit, fresh.state.head || '0'.repeat(commit.length)]);
        committed = true;
        await git(['read-tree', commit]);
      }
      if (resolution === 'merge' && fresh.state.remoteHead && fresh.state.remoteHead !== commit) {
        await git(['merge', '--no-edit', '--allow-unrelated-histories', fresh.state.remoteHead]);
        commit = await git(['rev-parse', 'HEAD']);
      }
      if (fresh.state.remote && fresh.action !== 'up-to-date') await git(['push',
        ...(resolution === 'force-push' ? [`--force-with-lease=refs/heads/${fresh.state.branch}:${fresh.state.remoteHead}`] : []),
        'origin', `${commit}:refs/heads/${fresh.state.branch}`]);
      return { ok: true, committed, commit, pushed: Boolean(fresh.state.remote && fresh.action !== 'up-to-date'), upToDate: fresh.action === 'up-to-date', upstreamsChecked: false };
    } catch (error) {
      return { ok: false, committed, commit, pushed: false, error: `${error.message}${committed ? ' The commit is saved locally.' : ''}${resolution === 'merge' ? ' If there are file conflicts, resolve and commit them with Git before syncing again. No force push was attempted.' : ' Retry syncing; the remote may need checking.'}` };
    }
  }
}

module.exports = { CoreSync };
