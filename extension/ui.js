const vscode = require('vscode');
const fs = require('node:fs');
const { randomBytes } = require('node:crypto');

class SkillBrowser {
  constructor(context, state, dispatch, report) {
    Object.assign(this, { context, state, dispatch, report });
  }

  resolveWebviewView(view) {
    this.view = view;
    const webview = view.webview;
    webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'assets')] };
    const nonce = randomBytes(16).toString('hex');
    const asset = name => webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'assets', name)).toString();
    webview.html = fs.readFileSync(this.context.asAbsolutePath('assets/browser.html'), 'utf8')
      .replaceAll('{{csp}}', webview.cspSource).replaceAll('{{nonce}}', nonce)
      .replace('{{css}}', asset('browser.css')).replace('{{js}}', asset('browser.js'));
    this.receiver?.dispose();
    this.receiver = webview.onDidReceiveMessage(async message => {
      const post = message => this.view.webview.postMessage(message);
      if (this.busy) {
        await this.refresh();
        await post({ type: 'busy' });
        return;
      }
      this.busy = true;
      let failure;
      try {
        const result = await this.dispatch(message);
        if (message.action === 'inspect' || message.action === 'inspectInstruction') await post({ type: 'detail', detail: result });
        else if (message.action === 'discover') await post({ type: 'discovery', discovery: result });
        else if (message.action === 'importSelected') {
          await this.refresh();
          await post({ type: 'imported', message: result.message, report: result.report });
        }
        else await this.refresh();
      } catch (error) {
        failure = error;
        await post({ type: 'error', error: error.message });
      } finally {
        this.busy = false;
        await post({ type: 'ready' });
      }
      if (failure) await this.report(failure);
    });
  }

  async refresh() {
    if (this.view) await this.view.webview.postMessage({ type: 'state', state: await this.state() });
  }

  dispose() {
    this.receiver?.dispose();
  }
}

module.exports = { SkillBrowser };
