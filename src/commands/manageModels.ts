import * as vscode from 'vscode';
import { getConfiguredEndpoints, getSettings } from '../config/settings';
import { LocalHostAiError } from '../provider/errors';
import {
  isValidModelName,
  loadOllamaModel,
  pullOllamaModel,
  SUGGESTED_MODELS,
  unloadOllamaModel,
} from '../provider/ollamaAdmin';
import { OpenAiCompatibleClient } from '../provider/openAiCompatibleClient';
import type { DiscoveredModel, ServerEndpoint } from '../provider/types';
import type { ExtensionServices } from '../services/llmSession';

/**
 * Pull, load and unload models without a terminal: from the Command Palette, the model Quick
 * Pick, and the chat panel's model menu.
 */
export function registerModelCommands(services: ExtensionServices): vscode.Disposable[] {
  return [
    vscode.commands.registerCommand('localhostAI.pullModel', (name?: unknown) =>
      pullModel(services, typeof name === 'string' ? name : undefined)
    ),
    vscode.commands.registerCommand('localhostAI.loadModel', (key?: unknown) =>
      loadModel(services, typeof key === 'string' ? key : undefined)
    ),
    vscode.commands.registerCommand('localhostAI.unloadModel', (key?: unknown) =>
      unloadModel(services, typeof key === 'string' ? key : undefined)
    ),
  ];
}

function endpointFor(providerId: string): ServerEndpoint | undefined {
  return getConfiguredEndpoints(getSettings()).find((ep) => ep.id === providerId);
}

/** Parses "provider::model" (chat panel keys). */
function parseKey(key: string): { providerId: string; id: string } | undefined {
  const i = key.indexOf('::');
  return i > 0 ? { providerId: key.slice(0, i), id: key.slice(i + 2) } : undefined;
}

async function pullModel(services: ExtensionServices, preset?: string): Promise<void> {
  const endpoint = endpointFor('ollama');
  if (!endpoint) {
    void vscode.window.showWarningMessage(
      vscode.l10n.t('Pulling models needs Ollama. Set localhostAI.ollamaUrl, or download models in LM Studio.')
    );
    return;
  }
  let name = preset?.trim();
  if (!name) {
    const installed = new Set(services.discovery.getAllModels().filter((m) => m.providerId === 'ollama').map((m) => m.id));
    type Item = vscode.QuickPickItem & { value?: string };
    const items: Item[] = [
      { label: '$(edit) Enter a model name…', detail: 'Any model from ollama.com/library or hf.co/…', value: '' },
      { label: 'Suggested', kind: vscode.QuickPickItemKind.Separator },
      ...SUGGESTED_MODELS.map((m) => ({
        label: m.name,
        detail: m.detail,
        description: installed.has(m.name) || installed.has(`${m.name}:latest`) ? 'installed' : undefined,
        value: m.name,
      })),
    ];
    const picked = await vscode.window.showQuickPick(items, {
      title: vscode.l10n.t('LocalHost AI: Pull Model (Ollama)'),
      placeHolder: vscode.l10n.t('Choose a model to download'),
      matchOnDetail: true,
    });
    if (!picked) {
      return;
    }
    name = picked.value;
    if (!name) {
      name = (
        await vscode.window.showInputBox({
          title: vscode.l10n.t('LocalHost AI: Pull Model (Ollama)'),
          prompt: vscode.l10n.t('Model name, e.g. qwen2.5-coder:7b'),
          validateInput: (v) => (isValidModelName(v.trim()) ? undefined : 'Use a name like qwen2.5-coder:7b'),
        })
      )?.trim();
    }
    if (!name) {
      return;
    }
  }
  const modelName = name;

  try {
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: vscode.l10n.t('Pulling {0}', modelName), cancellable: true },
      async (progress, token) => {
        const controller = new AbortController();
        const sub = token.onCancellationRequested(() => controller.abort());
        let last = '';
        try {
          await pullOllamaModel(
            endpoint.baseUrl,
            modelName,
            (p) => {
              // Ollama reports each layer separately ("pulling 3a1f…"), so show text, not a bar.
              const status = p.status.replace(/^pulling [0-9a-f]{12,}$/i, 'downloading');
              const message = p.percent !== undefined ? `${status} ${p.percent}%` : status;
              if (message !== last) {
                last = message;
                progress.report({ message });
              }
            },
            controller.signal
          );
        } finally {
          sub.dispose();
        }
      }
    );
  } catch (err) {
    if (err instanceof LocalHostAiError && err.code === 'ABORTED') {
      return;
    }
    services.logger.error(`Pulling ${modelName} failed`, err);
    void vscode.window.showErrorMessage(vscode.l10n.t('LocalHost AI: {0}', err instanceof Error ? err.message : String(err)));
    return;
  }

  await services.discovery.refreshServers();
  const model = findModel(services, 'ollama', modelName);
  const caps = model && services.modelInfo.getCapabilities(model.providerId, model.id);
  if (model && caps?.chat) {
    const use = await vscode.window.showInformationMessage(vscode.l10n.t('LocalHost AI: {0} is ready.', modelName), 'Use It');
    if (use) {
      await services.registry.setActiveModel(model);
    }
  } else {
    void vscode.window.showInformationMessage(vscode.l10n.t('LocalHost AI: {0} is ready.', modelName));
  }
}

function findModel(services: ExtensionServices, providerId: string, id: string): DiscoveredModel | undefined {
  const models = services.discovery.getAllModels().filter((m) => m.providerId === providerId);
  return models.find((m) => m.id === id) ?? models.find((m) => m.id === `${id}:latest`);
}

async function pickModel(
  services: ExtensionServices,
  title: string,
  filter: (m: DiscoveredModel, loaded: boolean) => boolean
): Promise<DiscoveredModel | undefined> {
  const models = services.discovery
    .getAllModels()
    .filter((m) => filter(m, Boolean(services.modelInfo.getCapabilities(m.providerId, m.id).loaded)));
  if (models.length === 0) {
    void vscode.window.showInformationMessage(vscode.l10n.t('LocalHost AI: no models to {0}.', title.toLowerCase()));
    return undefined;
  }
  const picked = await vscode.window.showQuickPick(
    models.map((m) => {
      const caps = services.modelInfo.getCapabilities(m.providerId, m.id);
      return {
        label: m.id,
        description: [m.providerLabel, caps.parameterSize, caps.loaded ? 'loaded' : undefined].filter(Boolean).join(' · '),
        model: m,
      };
    }),
    { title: vscode.l10n.t('LocalHost AI: {0} Model', title) }
  );
  return picked?.model;
}

async function loadModel(services: ExtensionServices, key?: string): Promise<void> {
  const parsed = key ? parseKey(key) : undefined;
  const model = parsed
    ? findModel(services, parsed.providerId, parsed.id)
    : await pickModel(services, 'Load', (m, loaded) => !loaded && m.providerId !== 'custom');
  if (!model) {
    return;
  }
  const endpoint = endpointFor(model.providerId);
  if (!endpoint) {
    return;
  }
  try {
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: vscode.l10n.t('Loading {0}…', model.id) },
      async () => {
        if (model.providerId === 'ollama') {
          await loadOllamaModel(endpoint.baseUrl, model.id);
        } else {
          // LM Studio (and others) load a model on its first request.
          await new OpenAiCompatibleClient(endpoint, services.logger).streamChat(
            { model: model.id, messages: [{ role: 'user', content: 'Hi' }], temperature: 0, maxTokens: 1, timeoutMs: 300000 },
            { onToken: () => undefined }
          );
        }
      }
    );
    await services.modelInfo.refreshEndpoint(endpoint);
    vscode.window.setStatusBarMessage(vscode.l10n.t('LocalHost AI: {0} is loaded', model.id), 3000);
  } catch (err) {
    services.logger.error(`Loading ${model.id} failed`, err);
    void vscode.window.showErrorMessage(vscode.l10n.t('LocalHost AI: {0}', err instanceof Error ? err.message : String(err)));
  }
}

async function unloadModel(services: ExtensionServices, key?: string): Promise<void> {
  const parsed = key ? parseKey(key) : undefined;
  const model = parsed
    ? findModel(services, parsed.providerId, parsed.id)
    : await pickModel(services, 'Unload', (m, loaded) => loaded && m.providerId === 'ollama');
  if (!model) {
    return;
  }
  if (model.providerId !== 'ollama') {
    void vscode.window.showInformationMessage(vscode.l10n.t('Unload {0} in {1} (it frees idle models on its own).', model.id, model.providerLabel));
    return;
  }
  const endpoint = endpointFor('ollama');
  if (!endpoint) {
    return;
  }
  try {
    await unloadOllamaModel(endpoint.baseUrl, model.id);
    await services.modelInfo.refreshEndpoint(endpoint);
    vscode.window.setStatusBarMessage(vscode.l10n.t('LocalHost AI: {0} unloaded', model.id), 3000);
  } catch (err) {
    services.logger.error(`Unloading ${model.id} failed`, err);
    void vscode.window.showErrorMessage(vscode.l10n.t('LocalHost AI: {0}', err instanceof Error ? err.message : String(err)));
  }
}
