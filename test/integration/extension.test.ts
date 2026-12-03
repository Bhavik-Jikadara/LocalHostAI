import * as assert from 'assert';
import * as vscode from 'vscode';

suite('LocalHost AI Integration Test Suite', () => {
  test('Extension activates and registers expected commands', async () => {
    const ext = vscode.extensions.getExtension('LocalHostAI.localhost-ai');
    assert.ok(ext, 'Expected extension LocalHostAI.localhost-ai to be present');

    await ext.activate();
    assert.strictEqual(ext.isActive, true);

    const registered = await vscode.commands.getCommands(true);
    const expectedCommands = [
      'localhostAI.selectModel',
      'localhostAI.checkServers',
      'localhostAI.explainSelection',
      'localhostAI.refactorSelection',
      'localhostAI.addDocstring',
      'localhostAI.fixProblems',
      'localhostAI.generateTests',
      'localhostAI.generateCommitMessage',
      'localhostAI.runCustomPrompt',
      'localhostAI.setCustomServerApiKey',
      'localhostAI.clearCustomServerApiKey',
      'localhostAI.applyProposal',
      'localhostAI.discardProposal',
      'localhostAI.chat.runAction',
      'localhostAI.openChat',
      'localhostAI.newChat',
      'localhostAI.openChatInEditor',
      'localhostAI.addSelectionToChat',
      'localhostAI.inlineChat',
      'localhostAI.toggleInlineCompletions',
      'localhostAI.showOutput',
    ];

    // Every command the manifest contributes must be registered, so menus never show a dead entry.
    const manifestCommands = (
      (ext.packageJSON as { contributes?: { commands?: Array<{ command: string }> } }).contributes?.commands ?? []
    ).map((c) => c.command);
    assert.ok(manifestCommands.length >= expectedCommands.length);
    for (const cmd of new Set([...expectedCommands, ...manifestCommands])) {
      assert.ok(registered.includes(cmd), `Command ${cmd} should be registered`);
    }
  });

  test('v1.0 settings have safe defaults', () => {
    const config = vscode.workspace.getConfiguration('localhostAI');
    assert.strictEqual(config.get('mcp.enabled'), true);
    assert.deepStrictEqual(config.get('mcp.servers'), {});
    assert.strictEqual(config.get('agent.runInTerminal'), true);
    assert.strictEqual(config.get('usageStats.enabled'), true);
  });

  test('Default settings keep inline completions off and default URLs configured', () => {
    const config = vscode.workspace.getConfiguration('localhostAI');
    assert.strictEqual(config.get('ollamaUrl'), 'http://localhost:11434/v1');
    assert.strictEqual(config.get('lmStudioUrl'), 'http://localhost:1234/v1');
    assert.strictEqual(config.get('inlineCompletions.enabled'), false);
    assert.strictEqual(config.get('contextLength'), 8192);
    assert.strictEqual(config.get('previewEdits'), true);
    assert.strictEqual(config.get('autoDetectContextLength'), true);
    assert.deepStrictEqual(config.get('customPrompts'), []);
  });

  test('Chat opens in the sidebar and in an editor tab', async () => {
    await vscode.commands.executeCommand('localhostAI.openChat');
    await vscode.commands.executeCommand('localhostAI.openChatInEditor');
    await new Promise((resolve) => setTimeout(resolve, 500));
    const chatTabs = vscode.window.tabGroups.all
      .flatMap((g) => g.tabs)
      .filter((t) => t.input instanceof vscode.TabInputWebview && t.input.viewType.includes('localhostAI.chatPanel'));
    assert.strictEqual(chatTabs.length, 1, 'Expected one LocalHost AI chat editor tab');
    await vscode.window.tabGroups.close(chatTabs);
  });

  test('Agent settings default to asking before edits and commands', () => {
    const config = vscode.workspace.getConfiguration('localhostAI.agent');
    assert.strictEqual(config.get('autoApproveEdits'), false);
    assert.strictEqual(config.get('autoApproveCommands'), false);
    assert.strictEqual(config.get('maxSteps'), 20);
  });
});
