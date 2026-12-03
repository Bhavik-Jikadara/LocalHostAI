import * as vscode from 'vscode';
import { describeCapabilities } from '../provider/capabilities';
import type { DiscoveredModel, ServerStatus } from '../provider/types';
import type { ModelInfoService } from '../services/modelInfoService';
import type { ModelRegistry } from '../services/modelRegistry';
import type { ServerDiscoveryService } from '../services/serverDiscovery';

type PickerItem =
  | (vscode.QuickPickItem & { kindType: 'model'; model: DiscoveredModel })
  | (vscode.QuickPickItem & { kindType: 'action'; action: 'refresh' | 'settings' | 'check' | 'pull' | 'load' | 'unload' });

/**
 * Displays a unified QuickPick merging models across Ollama, LM Studio, and any custom endpoint.
 */
export async function showModelPicker(
  discovery: ServerDiscoveryService,
  registry: ModelRegistry,
  modelInfo: ModelInfoService
): Promise<void> {
  if (discovery.getStatuses().length === 0) {
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: vscode.l10n.t('LocalHost AI: Scanning local LLM servers...'),
        cancellable: false,
      },
      async () => {
        await discovery.refreshServers();
      }
    );
  }

  const statuses = discovery.getStatuses();
  const active = registry.getActiveModel();
  const items = buildPickerItems(statuses, modelInfo, active?.providerId, active?.modelId);

  const picked = await vscode.window.showQuickPick(items, {
    title: vscode.l10n.t('LocalHost AI: Select Local Model'),
    placeHolder: vscode.l10n.t('Pick a local model from Ollama, LM Studio, or Custom server'),
    matchOnDescription: true,
    matchOnDetail: true,
  });

  if (!picked || !('kindType' in picked)) {
    return;
  }

  if (picked.kindType === 'model') {
    await registry.setActiveModel(picked.model);
    vscode.window.setStatusBarMessage(
      vscode.l10n.t('LocalHost AI: Using {0} — {1}', picked.model.providerLabel, picked.model.id),
      3000
    );
    return;
  }

  switch (picked.action) {
    case 'refresh':
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: vscode.l10n.t('LocalHost AI: Refreshing models...'),
          cancellable: false,
        },
        () => discovery.refreshServers()
      );
      await showModelPicker(discovery, registry, modelInfo);
      break;
    case 'check':
      await vscode.commands.executeCommand('localhostAI.checkServers');
      break;
    case 'pull':
      await vscode.commands.executeCommand('localhostAI.pullModel');
      break;
    case 'load':
      await vscode.commands.executeCommand('localhostAI.loadModel');
      break;
    case 'unload':
      await vscode.commands.executeCommand('localhostAI.unloadModel');
      break;
    case 'settings':
      await vscode.commands.executeCommand('workbench.action.openSettings', 'localhostAI');
      break;
  }
}

function buildPickerItems(
  statuses: readonly ServerStatus[],
  modelInfo: ModelInfoService,
  activeProviderId?: string,
  activeModelId?: string
): Array<PickerItem | vscode.QuickPickItem> {
  const items: Array<PickerItem | vscode.QuickPickItem> = [];
  let totalModels = 0;

  for (const status of statuses) {
    const stateLabel =
      status.state === 'online'
        ? `${status.endpoint.label} — Online (${status.models.length})`
        : `${status.endpoint.label} — Offline`;

    items.push({
      label: stateLabel,
      kind: vscode.QuickPickItemKind.Separator,
    });

    const chatModels = status.models.filter((m) => modelInfo.getCapabilities(m.providerId, m.id).chat);
    if (status.state === 'online' && chatModels.length > 0) {
      for (const model of chatModels) {
        totalModels++;
        const isActive = model.providerId === activeProviderId && model.id === activeModelId;
        const caps = modelInfo.getCapabilities(model.providerId, model.id);
        items.push({
          kindType: 'model',
          model,
          label: `${isActive ? '$(check) ' : ''}${model.id}`,
          description: describeCapabilities(caps).join(' · '),
          detail: isActive ? `Active model • ${status.endpoint.baseUrl}` : undefined,
        });
      }
      const hidden = status.models.length - chatModels.length;
      if (hidden > 0) {
        items.push({
          label: `${hidden} embedding model${hidden === 1 ? '' : 's'} hidden (cannot chat)`,
          kind: vscode.QuickPickItemKind.Separator,
        });
      }
    } else if (status.state === 'online') {
      items.push({
        kindType: 'action',
        action: 'check',
        label: '$(warning) Connected, but no models found',
        description: status.endpoint.baseUrl,
        detail: 'Pull or load a model in your local server, then refresh.',
      });
    }
  }

  if (totalModels === 0) {
    items.push({
      label: 'Actions',
      kind: vscode.QuickPickItemKind.Separator,
    });
  } else {
    items.push({
      label: 'Manage',
      kind: vscode.QuickPickItemKind.Separator,
    });
  }

  const ollamaOnline = statuses.some((s) => s.endpoint.id === 'ollama' && s.state === 'online');
  if (ollamaOnline) {
    items.push({
      kindType: 'action',
      action: 'pull',
      label: '$(cloud-download) Pull a model…',
      description: 'Download a model with Ollama',
    });
  }
  const anyLoaded = statuses.some((s) =>
    s.models.some((m) => s.endpoint.id === 'ollama' && modelInfo.getCapabilities(m.providerId, m.id).loaded)
  );
  if (totalModels > 0) {
    items.push({
      kindType: 'action',
      action: 'load',
      label: '$(play) Load a model into memory…',
      description: 'So its first answer starts quickly',
    });
  }
  if (anyLoaded) {
    items.push({
      kindType: 'action',
      action: 'unload',
      label: '$(debug-stop) Unload a model…',
      description: 'Free the memory a loaded Ollama model uses',
    });
  }
  items.push(
    {
      kindType: 'action',
      action: 'refresh',
      label: '$(refresh) Refresh servers and models',
      description: 'Re-probe Ollama, LM Studio, and Custom endpoints',
    },
    {
      kindType: 'action',
      action: 'settings',
      label: '$(gear) Configure LocalHost AI settings',
      description: 'Edit server URLs, temperature, context length, or system prompt',
    }
  );

  return items;
}
