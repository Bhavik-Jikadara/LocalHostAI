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
      'localhostAI.toggleInlineCompletions',
      'localhostAI.showOutput',
    ];

    for (const cmd of expectedCommands) {
      assert.ok(registered.includes(cmd), `Command ${cmd} should be registered`);
    }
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
});
