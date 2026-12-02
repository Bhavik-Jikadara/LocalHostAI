import * as vscode from 'vscode';
import type { DiscoveredModel, ServerStatus } from '../provider/types';
import type { ModelRegistry } from '../services/modelRegistry';
import type { ServerDiscoveryService } from '../services/serverDiscovery';

type PickerItem =
  | (vscode.QuickPickItem & { kindType: 'model'; model: DiscoveredModel })
  | (vscode.QuickPickItem & { kindType: 'action'; action: 'refresh' | 'settings' | 'check' });

/**
 * Displays a unified QuickPick merging models across Ollama, LM Studio, and any custom endpoint.
 */
export async function showModelPicker(
  discovery: ServerDiscoveryService,
  registry: ModelRegistry
): Promise<void> {
  if (discovery.getStatuses().length === 0) {
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: 'LocalHost AI: Scanning local LLM servers...',
        cancellable: false,
      },
      async () => {
        await discovery.refreshServers();
      }
    );
  }

  const statuses = discovery.getStatuses();
  const active = registry.getActiveModel();
  const items = buildPickerItems(statuses, active?.providerId, active?.modelId);

  const picked = await vscode.window.showQuickPick(items, {
    title: 'LocalHost AI: Select Local Model',
    placeHolder: 'Pick a local model from Ollama, LM Studio, or Custom server',
    matchOnDescription: true,
    matchOnDetail: true,
  });

  if (!picked || !('kindType' in picked)) {
    return;
  }

  if (picked.kindType === 'model') {
    await registry.setActiveModel(picked.model);
    vscode.window.setStatusBarMessage(
      `LocalHost AI: Using ${picked.model.providerLabel} — ${picked.model.id}`,
      3000
    );
    return;
  }

  switch (picked.action) {
    case 'refresh':
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: 'LocalHost AI: Refreshing models...',
          cancellable: false,
        },
        () => discovery.refreshServers()
      );
      await showModelPicker(discovery, registry);
      break;
    case 'check':
      await vscode.commands.executeCommand('localhostAI.checkServers');
      break;
    case 'settings':
      await vscode.commands.executeCommand('workbench.action.openSettings', 'localhostAI');
      break;
  }
}

function buildPickerItems(
  statuses: readonly ServerStatus[],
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

    if (status.state === 'online' && status.models.length > 0) {
      for (const model of status.models) {
        totalModels++;
        const isActive = model.providerId === activeProviderId && model.id === activeModelId;
        items.push({
          kindType: 'model',
          model,
          label: `${isActive ? '$(check) ' : ''}${model.id}`,
          description: status.endpoint.label,
          detail: isActive ? `Active model • ${status.endpoint.baseUrl}` : status.endpoint.baseUrl,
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
