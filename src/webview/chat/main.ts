import type {
  ChatMode,
  CodeActionType,
  ContextChip,
  ExtensionToWebview,
  MentionItem,
  ModelOption,
  UiError,
  UiErrorAction,
  UiMessage,
  UiToolCall,
  ViewState,
  WebviewToExtension,
} from '../../chatView/protocol';
import { activeMention } from '../../codebase/mentions';
import { diffHtml, escapeHtml, renderMarkdown } from './markdown';
import { StreamingMarkdownState } from './streaming';

declare function acquireVsCodeApi(): {
  postMessage(message: WebviewToExtension): void;
  setState(state: unknown): void;
  getState(): unknown;
};

const vscode = acquireVsCodeApi();
const send = (message: WebviewToExtension): void => vscode.postMessage(message);

let state: ViewState | undefined;
const messageElements = new Map<string, HTMLElement>();
const pendingRenders = new Set<string>();
let renderScheduled = false;

/**
 * The text part of a reply that is still streaming. Finished Markdown blocks are rendered once
 * into `stableEl`; only the unfinished end is re-rendered (without highlighting) each frame.
 */
interface LiveText {
  partIndex: number;
  stableEl: HTMLElement;
  tailEl: HTMLElement;
  tracker: StreamingMarkdownState;
}
const liveTexts = new Map<string, LiveText>();

function updateLiveText(live: LiveText, text: string): void {
  const { reset, append, tail } = live.tracker.next(text);
  if (reset) {
    live.stableEl.innerHTML = '';
  }
  if (append) {
    live.stableEl.insertAdjacentHTML('beforeend', renderMarkdown(append, false));
  }
  live.tailEl.innerHTML = renderMarkdown(tail, true, { highlight: false });
}
let slashIndex = 0;
let mentionItems: MentionItem[] = [];
let mentionIndex = 0;
let mentionRequest = 0;
let mentionTimer: ReturnType<typeof setTimeout> | undefined;
let lastSentText = '';

// ---------------------------------------------------------------------------------------------
// Layout

const app = document.getElementById('app') as HTMLElement;
app.innerHTML = `
  <header class="toolbar">
    <div class="model-picker">
      <button id="modelButton" class="model-button" title="Choose a local model" aria-haspopup="listbox" aria-expanded="false">
        <i class="codicon codicon-server-environment"></i>
        <span id="modelLabel" class="model-label">No model</span>
        <span id="modelBadges" class="model-badges"></span>
        <i class="codicon codicon-chevron-down"></i>
      </button>
      <div id="modelMenu" class="model-menu" hidden>
        <div class="model-search"><i class="codicon codicon-search"></i><input id="modelSearch" placeholder="Search models" aria-label="Search models" /></div>
        <div id="modelList" class="model-list" role="listbox"></div>
        <div class="model-menu-footer">
          <span id="modelFooterNote" class="muted"></span>
          <span class="spacer"></span>
          <button class="link-btn" id="pullModel" title="Download a model with Ollama"><i class="codicon codicon-cloud-download"></i> Pull</button>
          <button class="link-btn" id="refresh" title="Re-scan Ollama, LM Studio, and custom servers"><i class="codicon codicon-refresh"></i> Refresh</button>
        </div>
      </div>
    </div>
    <div class="mode-toggle" role="radiogroup" aria-label="Mode">
      <button data-mode="ask" title="Ask: answers questions using your code as context"><i class="codicon codicon-comment"></i> Ask</button>
      <button data-mode="agent" title="Agent: reads files, proposes edits, and runs commands with your approval"><i class="codicon codicon-tools"></i> Agent</button>
    </div>
    <span class="spacer"></span>
    <span id="meter" class="meter" hidden><span class="meter-bar"><span class="meter-fill"></span></span><span class="meter-text"></span></span>
    <button class="icon-btn" id="history" title="Chat history"><i class="codicon codicon-history"></i></button>
    <button class="icon-btn" id="exportChat" title="Export chat as Markdown"><i class="codicon codicon-markdown"></i></button>
    <button class="icon-btn" id="newChat" title="New chat"><i class="codicon codicon-add"></i></button>
    <button class="icon-btn" id="openInEditor" title="Open chat in editor tab"><i class="codicon codicon-link-external"></i></button>
    <button class="icon-btn" id="settings" title="Settings"><i class="codicon codicon-gear"></i></button>
  </header>
  <section id="historyPanel" class="history-panel" hidden></section>
  <main id="messages" class="messages" aria-live="polite"></main>
  <footer class="composer-area">
    <div id="slashMenu" class="slash-menu" hidden></div>
    <div id="mentionMenu" class="slash-menu mention-menu" role="listbox" hidden></div>
    <div id="notice" class="notice" hidden></div>
    <div id="chips" class="chips"></div>
    <div class="composer">
      <textarea id="input" rows="1" placeholder="Ask about your code. Type @ to add files, symbols or @codebase; / for commands"></textarea>
      <div class="composer-bar">
        <button class="icon-btn" id="attachFile" title="Attach files"><i class="codicon codicon-attach"></i></button>
        <button class="icon-btn" id="attachSelection" title="Attach current selection"><i class="codicon codicon-selection"></i></button>
        <span class="hint" id="hint"></span>
        <span class="spacer"></span>
        <button class="send-btn" id="send" title="Send (Enter)"><i class="codicon codicon-send"></i></button>
        <button class="stop-btn" id="stop" title="Stop" hidden><i class="codicon codicon-debug-stop"></i></button>
      </div>
    </div>
  </footer>
`;

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const modelButton = $<HTMLButtonElement>('modelButton');
const modelMenu = $<HTMLElement>('modelMenu');
const modelList = $<HTMLElement>('modelList');
const modelSearch = $<HTMLInputElement>('modelSearch');
const noticeEl = $<HTMLElement>('notice');
let modelIndex = 0;
const messagesEl = $<HTMLElement>('messages');
const input = $<HTMLTextAreaElement>('input');
const chipsEl = $<HTMLElement>('chips');
const historyPanel = $<HTMLElement>('historyPanel');
const slashMenu = $<HTMLElement>('slashMenu');
const mentionMenu = $<HTMLElement>('mentionMenu');
const sendBtn = $<HTMLButtonElement>('send');
const stopBtn = $<HTMLButtonElement>('stop');
const hint = $<HTMLElement>('hint');

// ---------------------------------------------------------------------------------------------
// Rendering

function renderAll(): void {
  if (!state) {
    return;
  }
  vscode.setState({ conversationId: state.conversationId });
  renderToolbar();
  renderChips();
  renderHistory();
  renderBusy();

  messagesEl.innerHTML = '';
  messageElements.clear();
  if (state.messages.length === 0) {
    messagesEl.appendChild(state.servers === 'online' ? renderWelcome() : renderNoServer());
  } else {
    for (const message of state.messages) {
      const el = renderMessage(message);
      messageElements.set(message.id, el);
      messagesEl.appendChild(el);
    }
  }
  scrollToBottom(true);
}

/**
 * Refreshes everything except the message list, and re-renders only messages that changed
 * (`before` is the previous list with the same ids; undefined means none changed).
 */
function renderChrome(before: readonly UiMessage[] | undefined): void {
  if (!state) {
    return;
  }
  vscode.setState({ conversationId: state.conversationId });
  renderToolbar();
  renderChips();
  renderHistory();
  renderBusy();
  if (before) {
    state.messages.forEach((message, i) => {
      const el = messageElements.get(message.id);
      if (el && JSON.stringify(message) !== JSON.stringify(before[i])) {
        fillMessage(el, message);
      }
    });
  }
}

function renderToolbar(): void {
  if (!state) {
    return;
  }
  const active = state.models.find((m) => m.key === state?.activeModelKey);
  $('modelLabel').textContent = active ? active.label : state.models.length ? 'Choose a model' : 'No local models';
  $('modelBadges').innerHTML = active ? capIcons(active, false) : '';
  modelButton.title = active ? `${active.label} (${active.group}): ${capsSummary(active)}` : 'Choose a local model';
  $('exportChat').hidden = state.messages.length === 0;
  if (!modelMenu.hidden) {
    renderModelList();
  }
  renderNotice();
  document.querySelectorAll<HTMLButtonElement>('.mode-toggle button').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.mode === state?.mode);
    btn.setAttribute('aria-checked', String(btn.dataset.mode === state?.mode));
  });
  $('openInEditor').hidden = state.isEditorTab;
  input.placeholder =
    state.mode === 'agent'
      ? 'Describe a task for the agent. Type @ to add files or symbols'
      : 'Ask about your code. Type @ for files, symbols or @codebase; / for commands; paste images';
  renderMeter();
}

/** Context meter: how much of the model's context window the chat uses. */
function renderMeter(): void {
  const meter = $<HTMLElement>('meter');
  const m = state?.contextMeter;
  if (!m) {
    meter.hidden = true;
    return;
  }
  const ratio = Math.min(1, m.used / m.limit);
  const pct = Math.round(ratio * 100);
  meter.hidden = false;
  meter.classList.toggle('warn', ratio >= 0.75 && ratio < 0.9);
  meter.classList.toggle('full', ratio >= 0.9);
  (meter.querySelector('.meter-fill') as HTMLElement).style.width = `${Math.max(2, pct)}%`;
  (meter.querySelector('.meter-text') as HTMLElement).textContent = `${m.estimated ? '~' : ''}${formatTokens(m.used)} / ${formatTokens(m.limit)}`;
  meter.title =
    `Context: ${m.estimated ? 'about ' : ''}${m.used.toLocaleString()} of ${m.limit.toLocaleString()} tokens (${pct}%)` +
    (m.estimated ? ', estimated' : ', as counted by the server') +
    (ratio >= 0.9 ? '.\nThe model will start forgetting earlier messages. Start a new chat to reset.' : '.');
}

function formatTokens(n: number): string {
  return n >= 1024 ? `${Math.round(n / 1024)}K` : String(n);
}

const TOOL_TITLES: Record<string, string> = {
  native: 'Tool calling: supported (works in Agent mode)',
  text: 'Tool calling: via text (Agent mode may work)',
  none: 'Tool calling: not supported (Ask mode only)',
  unknown: 'Tool calling: unknown',
};

/** Small capability icons: tools, vision, thinking. */
function capIcons(model: ModelOption, includeMissing: boolean): string {
  const caps = model.caps;
  if (!caps) {
    return '';
  }
  const icons: string[] = [];
  if (caps.tools === 'native' || caps.tools === 'text') {
    icons.push(`<i class="codicon codicon-tools cap ${caps.tools}" title="${TOOL_TITLES[caps.tools]}"></i>`);
  } else if (includeMissing && caps.tools === 'none') {
    icons.push(`<i class="codicon codicon-tools cap none" title="${TOOL_TITLES.none}"></i>`);
  }
  if (caps.vision) {
    icons.push('<i class="codicon codicon-eye cap" title="Vision: understands images"></i>');
  }
  if (caps.thinking) {
    icons.push('<i class="codicon codicon-lightbulb cap" title="Thinking: reasons before answering"></i>');
  }
  return icons.join('');
}

function capsSummary(model: ModelOption): string {
  const caps = model.caps;
  if (!caps) {
    return '';
  }
  const parts = [TOOL_TITLES[caps.tools]];
  if (caps.vision) {parts.push('vision');}
  if (caps.thinking) {parts.push('thinking');}
  if (caps.contextLength) {parts.push(`${formatTokens(caps.contextLength)} context`);}
  if (caps.loaded) {parts.push('loaded in memory');}
  return parts.join(' · ');
}

function filteredModels(): ModelOption[] {
  const query = modelSearch.value.trim().toLowerCase();
  return (state?.models ?? []).filter((m) => !query || m.label.toLowerCase().includes(query) || m.group.toLowerCase().includes(query));
}

function renderModelList(): void {
  if (!state) {
    return;
  }
  const models = filteredModels();
  modelIndex = Math.max(0, Math.min(modelIndex, models.length - 1));
  modelList.innerHTML = '';
  if (models.length === 0) {
    modelList.innerHTML = `<div class="model-empty">${
      state.models.length === 0 ? 'No chat models found. Start Ollama or LM Studio, then refresh.' : 'No models match.'
    }</div>`;
  }
  let group = '';
  models.forEach((model, i) => {
    if (model.group !== group) {
      group = model.group;
      const header = document.createElement('div');
      header.className = 'model-group';
      header.textContent = group;
      modelList.appendChild(header);
    }
    const caps = model.caps;
    const agentBlocked = state?.mode === 'agent' && caps?.tools === 'none';
    const meta = [caps?.parameterSize, caps?.quantization, caps?.contextLength ? `${formatTokens(caps.contextLength)} ctx` : undefined]
      .filter(Boolean)
      .join(' · ');
    const row = document.createElement('div');
    row.className = `model-row${model.key === state?.activeModelKey ? ' active' : ''}${i === modelIndex ? ' focused' : ''}${agentBlocked ? ' blocked' : ''}`;
    row.setAttribute('role', 'option');
    row.setAttribute('aria-selected', String(model.key === state?.activeModelKey));
    row.title = capsSummary(model) + (agentBlocked ? '\nCannot run Agent mode.' : '');
    row.innerHTML =
      `<i class="codicon ${model.key === state?.activeModelKey ? 'codicon-check' : 'codicon-blank'}"></i>` +
      `<span class="model-name">${escapeHtml(model.label)}</span>` +
      (caps?.loaded ? '<span class="loaded-dot" title="Loaded in memory: answers start quickly"></span>' : '') +
      `<span class="model-caps">${capIcons(model, true)}</span>` +
      `<span class="model-meta">${escapeHtml(meta)}</span>`;
    // Load / unload (Ollama can do both; LM Studio loads on first use).
    const provider = model.key.slice(0, model.key.indexOf('::'));
    if (provider === 'ollama' || (provider === 'lmstudio' && !caps?.loaded)) {
      const btn = document.createElement('button');
      btn.className = 'icon-btn model-load';
      btn.title = caps?.loaded ? 'Unload from memory' : 'Load into memory now';
      btn.innerHTML = `<i class="codicon ${caps?.loaded ? 'codicon-debug-stop' : 'codicon-play'}"></i>`;
      btn.addEventListener('mousedown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        send({ type: 'modelAction', action: caps?.loaded ? 'unload' : 'load', key: model.key });
      });
      row.appendChild(btn);
    }
    row.addEventListener('mousedown', (e) => {
      e.preventDefault();
      chooseModel(model.key);
    });
    modelList.appendChild(row);
  });
  const note: string[] = [];
  if (state.hiddenModelCount > 0) {
    note.push(`${state.hiddenModelCount} embedding model${state.hiddenModelCount === 1 ? '' : 's'} hidden`);
  }
  if (state.mode === 'agent') {
    note.push('dimmed = no tool support');
  }
  $('modelFooterNote').textContent = note.join(' · ');
  modelList.querySelector('.model-row.focused')?.scrollIntoView({ block: 'nearest' });
}

function openModelMenu(): void {
  modelMenu.hidden = false;
  modelButton.setAttribute('aria-expanded', 'true');
  modelSearch.value = '';
  const models = filteredModels();
  modelIndex = Math.max(0, models.findIndex((m) => m.key === state?.activeModelKey));
  renderModelList();
  modelSearch.focus();
}

function closeModelMenu(): void {
  modelMenu.hidden = true;
  modelButton.setAttribute('aria-expanded', 'false');
}

function chooseModel(key: string): void {
  closeModelMenu();
  if (key !== state?.activeModelKey) {
    send({ type: 'selectModel', key });
  }
  input.focus();
}

function actionButtons(actions: readonly UiErrorAction[]): HTMLElement {
  const bar = document.createElement('div');
  bar.className = 'action-bar';
  for (const action of actions) {
    const b = document.createElement('button');
    b.className = action.primary ? 'primary' : 'secondary';
    b.textContent = action.label;
    b.addEventListener('click', () => {
      if (action.kind === 'selectModel') {
        openModelMenu();
        return;
      }
      send({ type: 'errorAction', action });
    });
    bar.appendChild(b);
  }
  return bar;
}

function renderNotice(): void {
  const notice = state?.modelNotice;
  noticeEl.innerHTML = '';
  noticeEl.hidden = !notice;
  if (!notice) {
    return;
  }
  noticeEl.className = `notice ${notice.severity}`;
  const text = document.createElement('div');
  text.className = 'notice-text';
  text.innerHTML = `<i class="codicon ${notice.severity === 'warning' ? 'codicon-warning' : 'codicon-info'}"></i><span>${escapeHtml(notice.text)}</span>`;
  noticeEl.appendChild(text);
  if (notice.actions.length > 0) {
    noticeEl.appendChild(actionButtons(notice.actions));
  }
}

function toUiError(error: UiError | string): UiError {
  return typeof error === 'string'
    ? { code: 'LEGACY', title: 'Request failed', detail: error, actions: [{ label: 'Retry', kind: 'retry' }] }
    : error;
}

function renderErrorCard(raw: UiError | string, interactive: boolean): HTMLElement {
  const error = toUiError(raw);
  const card = document.createElement('div');
  card.className = 'error-card';
  card.innerHTML =
    `<div class="error-title"><i class="codicon codicon-error"></i><span>${escapeHtml(error.title)}</span></div>` +
    `<div class="error-detail">${escapeHtml(error.detail).replace(/\n/g, '<br>')}</div>` +
    (error.hint ? `<div class="error-hint">${renderInlineCode(error.hint)}</div>` : '');
  if (interactive && error.actions.length > 0) {
    card.appendChild(actionButtons(error.actions));
  }
  return card;
}

/** Escapes text and turns `code` spans into <code>. */
function renderInlineCode(text: string): string {
  return escapeHtml(text).replace(/`([^`]+)`/g, '<code>$1</code>');
}

function renderNoServer(): HTMLElement {
  const el = document.createElement('div');
  el.className = 'welcome';
  const checking = state?.servers === 'checking';
  el.innerHTML = `
    <div class="welcome-icon"><i class="codicon ${checking ? 'codicon-loading codicon-modifier-spin' : 'codicon-debug-disconnect'}"></i></div>
    <h2>${checking ? 'Looking for local models…' : 'No local model server found'}</h2>
    ${
      checking
        ? '<p class="muted">Checking Ollama, LM Studio, and your custom server.</p>'
        : `<p>Start one of these, then check again:</p>
    <div class="setup-list">
      <div><b>Ollama</b> <code>ollama serve</code> then <code>ollama pull qwen2.5-coder:7b</code></div>
      <div><b>LM Studio</b> load a model and start the local server (Developer tab)</div>
    </div>`
    }`;
  if (!checking) {
    el.appendChild(
      actionButtons([
        { label: 'Check again', kind: 'checkServers', primary: true },
        { label: 'Server settings', kind: 'openSettings', query: 'localhostAI url' },
      ])
    );
  }
  return el;
}

function renderChips(): void {
  if (!state) {
    return;
  }
  chipsEl.innerHTML = '';
  if (state.activeEditorLabel) {
    const chip = document.createElement('button');
    chip.className = `chip editor-chip${state.includeActiveEditor ? '' : ' off'}`;
    chip.title = state.includeActiveEditor
      ? 'The active editor is sent as context. Click to exclude it.'
      : 'The active editor is not sent. Click to include it.';
    chip.innerHTML = `<i class="codicon ${state.includeActiveEditor ? 'codicon-eye' : 'codicon-eye-closed'}"></i><span>${escapeHtml(
      state.activeEditorLabel
    )}</span><span class="chip-note">current</span>`;
    chip.addEventListener('click', () => send({ type: 'toggleActiveEditor', value: !state?.includeActiveEditor }));
    chipsEl.appendChild(chip);
  }
  for (const c of state.chips) {
    const chip = document.createElement('span');
    chip.className = 'chip';
    chip.title = c.detail ?? c.label;
    chip.innerHTML = `${chipLead(c)}<span>${escapeHtml(
      c.label
    )}</span><button class="chip-remove" title="Remove"><i class="codicon codicon-close"></i></button>`;
    chip.querySelector('button')?.addEventListener('click', () => send({ type: 'removeChip', id: c.id }));
    chipsEl.appendChild(chip);
  }
}

function chipIcon(kind: ContextChip['kind']): string {
  return kind === 'file'
    ? 'codicon-file'
    : kind === 'symbol'
      ? 'codicon-symbol-method'
      : kind === 'image'
        ? 'codicon-file-media'
        : 'codicon-selection';
}

/** The chip's icon, or a small preview for images. */
function chipLead(c: ContextChip): string {
  return c.kind === 'image' && c.thumb && c.thumb.startsWith('data:image/')
    ? `<img class="chip-thumb" src="${escapeHtml(c.thumb)}" alt="" />`
    : `<i class="codicon ${chipIcon(c.kind)}"></i>`;
}

function renderHistory(): void {
  if (!state) {
    return;
  }
  historyPanel.innerHTML = '';
  const title = document.createElement('div');
  title.className = 'history-title';
  title.textContent = 'Recent chats';
  historyPanel.appendChild(title);
  if (state.history.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'history-empty';
    empty.textContent = 'No saved chats in this workspace yet.';
    historyPanel.appendChild(empty);
    return;
  }
  for (const item of state.history) {
    const row = document.createElement('div');
    row.className = `history-item${item.id === state.conversationId ? ' current' : ''}`;
    row.innerHTML = `<i class="codicon codicon-comment-discussion"></i><span class="history-label">${escapeHtml(
      item.title
    )}</span><span class="history-time">${relativeTime(item.updatedAt)}</span>` +
      '<button class="icon-btn" title="Delete chat"><i class="codicon codicon-trash"></i></button>';
    row.addEventListener('click', (e) => {
      if ((e.target as HTMLElement).closest('button')) {
        e.stopPropagation();
        send({ type: 'deleteConversation', id: item.id });
        return;
      }
      historyPanel.hidden = true;
      send({ type: 'openConversation', id: item.id });
    });
    historyPanel.appendChild(row);
  }
}

function renderBusy(): void {
  const busy = Boolean(state?.busy);
  sendBtn.hidden = busy;
  stopBtn.hidden = !busy;
  hint.textContent = busy ? 'Generating…' : '';
}

function renderWelcome(): HTMLElement {
  const el = document.createElement('div');
  el.className = 'welcome';
  const agent = state?.mode === 'agent';
  const suggestions = agent
    ? [
        'Find the TODO comments in this workspace and summarize them',
        'Add input validation to the function in the active file',
        'Run the tests and fix any failures',
      ]
    : ['Explain the active file', '/fix', '/tests', 'How can I make this code faster?'];
  el.innerHTML = `
    <div class="welcome-icon"><i class="codicon codicon-hubot"></i></div>
    <h2>LocalHost AI</h2>
    <p>${
      agent
        ? 'Agent mode can read and search your workspace, propose edits, and run commands. You approve every edit and command.'
        : 'Chat with your local model. Your active editor is included as context; attach more with <i class="codicon codicon-attach"></i>.'
    }</p>
    <p class="muted">Everything stays on this machine.</p>
    <div class="suggestions"></div>`;
  const list = el.querySelector('.suggestions') as HTMLElement;
  for (const s of suggestions) {
    const b = document.createElement('button');
    b.className = 'suggestion';
    b.textContent = s;
    b.addEventListener('click', () => {
      input.value = s;
      autoResize();
      input.focus();
    });
    list.appendChild(b);
  }
  return el;
}

function renderMessage(message: UiMessage): HTMLElement {
  const el = document.createElement('article');
  el.className = `msg ${message.role}`;
  el.dataset.id = message.id;
  fillMessage(el, message);
  return el;
}

function fillMessage(el: HTMLElement, message: UiMessage): void {
  el.innerHTML = '';
  liveTexts.delete(message.id);
  if (message.role === 'user') {
    const row = document.createElement('div');
    row.className = 'user-row';
    const bubble = document.createElement('div');
    bubble.className = 'bubble';
    bubble.textContent = message.parts.map((p) => (p.kind === 'text' ? p.text : '')).join('');
    row.appendChild(bubble);
    el.appendChild(row);
    if (message.chips && message.chips.length > 0) {
      const chips = document.createElement('div');
      chips.className = 'msg-chips';
      chips.innerHTML = message.chips
        .map(
          (c) =>
            `<span class="chip small" title="${escapeHtml(c.detail ?? c.label)}">${chipLead(c)}${escapeHtml(
              c.label
            )}</span>`
        )
        .join('');
      el.appendChild(chips);
    }
    if (!state?.busy) {
      const edit = document.createElement('button');
      edit.className = 'icon-btn edit-btn';
      edit.title = 'Edit and resend (removes this message and everything after it)';
      edit.innerHTML = '<i class="codicon codicon-edit"></i>';
      edit.addEventListener('click', () => send({ type: 'editMessage', messageId: message.id }));
      row.insertBefore(edit, bubble);
    }
    return;
  }

  const head = document.createElement('div');
  head.className = 'msg-head';
  head.innerHTML = `<i class="codicon codicon-hubot"></i><span>${escapeHtml(message.model ?? 'LocalHost AI')}</span>${
    message.mode === 'agent' ? '<span class="badge">agent</span>' : ''
  }`;
  el.appendChild(head);

  message.parts.forEach((part, index) => {
    if (part.kind === 'text') {
      const body = document.createElement('div');
      body.className = 'markdown';
      if (message.pending && index === message.parts.length - 1) {
        const live: LiveText = {
          partIndex: index,
          stableEl: document.createElement('div'),
          tailEl: document.createElement('div'),
          tracker: new StreamingMarkdownState(),
        };
        body.append(live.stableEl, live.tailEl);
        liveTexts.set(message.id, live);
        updateLiveText(live, part.text);
      } else {
        body.innerHTML = renderMarkdown(part.text, Boolean(message.pending));
      }
      el.appendChild(body);
    } else {
      el.appendChild(renderTool(part.tool));
    }
  });

  if (message.pending && message.parts.length === 0) {
    const typing = document.createElement('div');
    typing.className = 'typing';
    typing.innerHTML = '<span></span><span></span><span></span>';
    el.appendChild(typing);
  }

  if (message.error) {
    el.appendChild(renderErrorCard(message.error, isLastAssistant(message)));
  }

  if (message.checkpoint && !message.pending && message.checkpoint.files.length > 0) {
    const cp = message.checkpoint;
    const bar = document.createElement('div');
    bar.className = `checkpoint${cp.reverted ? ' reverted' : ''}`;
    const count = `${cp.files.length} file${cp.files.length === 1 ? '' : 's'}`;
    bar.title = cp.files.join('\n');
    if (cp.reverted) {
      bar.innerHTML = `<i class="codicon codicon-discard"></i><span>Changes to ${count} undone</span>`;
    } else {
      bar.innerHTML =
        `<i class="codicon codicon-git-commit"></i><span>Changed ${count}</span><span class="spacer"></span>` +
        '<button class="link-btn" title="Restore these files to how they were before this turn (and any later agent turns)"><i class="codicon codicon-discard"></i> Undo</button>';
      bar.querySelector('button')?.addEventListener('click', () => send({ type: 'revertCheckpoint', messageId: message.id }));
    }
    el.appendChild(bar);
  }

  if (!message.pending && isLastAssistant(message)) {
    const actions = document.createElement('div');
    actions.className = 'msg-actions';
    actions.innerHTML =
      '<button class="icon-btn" data-msg-action="copy" title="Copy response"><i class="codicon codicon-copy"></i></button>' +
      '<button class="icon-btn" data-msg-action="retry" title="Regenerate"><i class="codicon codicon-refresh"></i></button>';
    actions.querySelector('[data-msg-action="copy"]')?.addEventListener('click', () => {
      // Copy the answer, not the model's reasoning.
      const text = message.parts
        .map((p) => (p.kind === 'text' ? p.text : ''))
        .join('')
        .replace(/<think>[\s\S]*?(<\/think>|$)/g, '')
        .trim();
      send({ type: 'codeAction', action: 'copy', code: text });
    });
    actions.querySelector('[data-msg-action="retry"]')?.addEventListener('click', () => send({ type: 'retry' }));
    el.appendChild(actions);
  }
}

const TOOL_ICONS: Record<string, string> = {
  list_files: 'codicon-list-tree',
  read_file: 'codicon-file-code',
  search_text: 'codicon-search',
  edit_file: 'codicon-edit',
  write_file: 'codicon-new-file',
  run_command: 'codicon-terminal',
  get_diagnostics: 'codicon-warning',
  find_symbols: 'codicon-symbol-method',
  rename_symbol: 'codicon-symbol-key',
  delete_file: 'codicon-trash',
  codebase_search: 'codicon-search-fuzzy',
};

function renderTool(tool: UiToolCall): HTMLElement {
  const el = document.createElement('div');
  el.className = `tool ${tool.status}`;
  const statusIcon =
    tool.status === 'running'
      ? 'codicon-loading codicon-modifier-spin'
      : tool.status === 'awaiting-approval'
        ? 'codicon-question'
        : tool.status === 'done'
          ? 'codicon-check'
          : tool.status === 'rejected'
            ? 'codicon-circle-slash'
            : 'codicon-error';
  const head = document.createElement('div');
  head.className = 'tool-head';
  head.innerHTML =
    `<i class="codicon ${TOOL_ICONS[tool.name] ?? 'codicon-tools'}"></i>` +
    `<span class="tool-title">${escapeHtml(tool.title)}</span>` +
    `<span class="tool-summary">${escapeHtml(tool.summary ?? '')}</span>` +
    `<i class="codicon ${statusIcon} tool-status"></i>`;
  el.appendChild(head);

  if (tool.status === 'awaiting-approval') {
    const box = document.createElement('div');
    box.className = 'approval';
    if (tool.diff) {
      box.insertAdjacentHTML('beforeend', diffHtml(tool.diff));
    }
    if (tool.detail) {
      box.insertAdjacentHTML('beforeend', `<pre class="approval-detail">${escapeHtml(tool.detail)}</pre>`);
    }
    if (tool.command) {
      box.insertAdjacentHTML(
        'beforeend',
        `<div class="code-block"><pre><code>$ ${escapeHtml(tool.command)}</code></pre></div>`
      );
    }
    const buttons = document.createElement('div');
    buttons.className = 'approval-buttons';
    const label = tool.command ? 'Run' : tool.name === 'delete_file' ? 'Delete' : 'Apply';
    buttons.innerHTML =
      `<button class="primary" data-decision="approve"><i class="codicon codicon-check"></i> ${label}</button>` +
      '<button class="secondary" data-decision="reject"><i class="codicon codicon-close"></i> Reject</button>' +
      (tool.canOpenDiff ? '<button class="secondary" data-decision="diff"><i class="codicon codicon-diff"></i> Open Diff</button>' : '');
    buttons.addEventListener('click', (e) => {
      const target = (e.target as HTMLElement).closest('button');
      const decision = target?.dataset.decision;
      if (decision === 'diff') {
        send({ type: 'openToolDiff', toolCallId: tool.id });
      } else if (decision) {
        buttons.querySelectorAll('button').forEach((b) => ((b as HTMLButtonElement).disabled = true));
        send({ type: 'toolDecision', toolCallId: tool.id, approved: decision === 'approve' });
      }
    });
    box.appendChild(buttons);
    el.appendChild(box);
  } else if (tool.output) {
    const details = document.createElement('details');
    details.className = 'tool-output';
    details.innerHTML = `<summary>Output</summary><pre>${escapeHtml(tool.output)}</pre>`;
    el.appendChild(details);
  }
  return el;
}

function isLastAssistant(message: UiMessage): boolean {
  if (!state) {
    return false;
  }
  const last = state.messages[state.messages.length - 1];
  return Boolean(last && last.id === message.id && message.role === 'assistant');
}

function upsertMessage(message: UiMessage): void {
  if (!state) {
    return;
  }
  const index = state.messages.findIndex((m) => m.id === message.id);
  const wasEmpty = state.messages.length === 0;
  if (index >= 0) {
    state.messages[index] = message;
  } else {
    state.messages.push(message);
  }
  if (wasEmpty) {
    messagesEl.innerHTML = '';
  }
  // Previous "last assistant" loses its action bar when a new message arrives.
  if (index < 0 && state.messages.length > 1) {
    const prev = state.messages[state.messages.length - 2];
    const prevEl = messageElements.get(prev.id);
    if (prevEl && prev.role === 'assistant') {
      fillMessage(prevEl, prev);
    }
  }
  let el = messageElements.get(message.id);
  if (!el) {
    el = renderMessage(message);
    messageElements.set(message.id, el);
    messagesEl.appendChild(el);
  } else {
    fillMessage(el, message);
  }
  scrollToBottom(false);
}

function appendDelta(messageId: string, text: string): void {
  const message = state?.messages.find((m) => m.id === messageId);
  if (!message) {
    return;
  }
  const last = message.parts[message.parts.length - 1];
  if (last && last.kind === 'text') {
    last.text += text;
  } else {
    message.parts.push({ kind: 'text', text });
  }
  pendingRenders.add(messageId);
  if (!renderScheduled) {
    renderScheduled = true;
    requestAnimationFrame(() => {
      renderScheduled = false;
      for (const id of pendingRenders) {
        const m = state?.messages.find((x) => x.id === id);
        const el = messageElements.get(id);
        const live = liveTexts.get(id);
        const lastPart = m?.parts[m.parts.length - 1];
        if (m && live && lastPart?.kind === 'text' && live.partIndex === m.parts.length - 1) {
          updateLiveText(live, lastPart.text);
        } else if (m && el) {
          fillMessage(el, m);
        }
      }
      pendingRenders.clear();
      scrollToBottom(false);
    });
  }
}

function scrollToBottom(force: boolean): void {
  const nearBottom = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 120;
  if (force || nearBottom) {
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }
}

function relativeTime(timestamp: number): string {
  const seconds = Math.max(1, Math.round((Date.now() - timestamp) / 1000));
  if (seconds < 60) {
    return 'now';
  }
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) {
    return `${minutes}m`;
  }
  const hours = Math.round(minutes / 60);
  if (hours < 24) {
    return `${hours}h`;
  }
  return `${Math.round(hours / 24)}d`;
}

// ---------------------------------------------------------------------------------------------
// Composer

function autoResize(): void {
  input.style.height = 'auto';
  input.style.height = `${Math.min(input.scrollHeight, 240)}px`;
}

function submit(): void {
  const text = input.value.trim();
  if (!text || state?.busy) {
    return;
  }
  lastSentText = text;
  send({ type: 'send', text });
  input.value = '';
  autoResize();
  hideSlashMenu();
  hideMentionMenu();
}

function slashMatches(): Array<{ name: string; description: string }> {
  const value = input.value;
  if (!state || !value.startsWith('/') || /\s/.test(value)) {
    return [];
  }
  const query = value.slice(1).toLowerCase();
  return state.slashCommands.filter((c) => c.name.startsWith(query));
}

function updateSlashMenu(): void {
  const matches = slashMatches();
  if (matches.length === 0) {
    hideSlashMenu();
    return;
  }
  slashIndex = Math.min(slashIndex, matches.length - 1);
  slashMenu.innerHTML = '';
  matches.forEach((cmd, i) => {
    const row = document.createElement('div');
    row.className = `slash-item${i === slashIndex ? ' selected' : ''}`;
    row.innerHTML = `<span class="slash-name">/${escapeHtml(cmd.name)}</span><span class="slash-desc">${escapeHtml(
      cmd.description
    )}</span>`;
    row.addEventListener('mousedown', (e) => {
      e.preventDefault();
      chooseSlash(cmd.name);
    });
    slashMenu.appendChild(row);
  });
  slashMenu.hidden = false;
}

function hideSlashMenu(): void {
  slashMenu.hidden = true;
  slashIndex = 0;
}

function chooseSlash(name: string): void {
  input.value = `/${name} `;
  hideSlashMenu();
  input.focus();
}

// ---------------------------------------------------------------------------------------------
// @-mentions: files, symbols, and @codebase

function updateMention(): void {
  const mention = activeMention(input.value, input.selectionStart ?? input.value.length);
  if (!mention) {
    hideMentionMenu();
    return;
  }
  if (mentionTimer) {
    clearTimeout(mentionTimer);
  }
  mentionTimer = setTimeout(() => {
    send({ type: 'mentionQuery', query: mention.query, requestId: ++mentionRequest });
  }, 120);
}

function renderMentionMenu(): void {
  if (mentionItems.length === 0) {
    hideMentionMenu();
    return;
  }
  mentionIndex = Math.min(mentionIndex, mentionItems.length - 1);
  mentionMenu.innerHTML = '';
  mentionItems.forEach((item, i) => {
    const row = document.createElement('div');
    row.className = `slash-item${i === mentionIndex ? ' selected' : ''}`;
    row.setAttribute('role', 'option');
    row.innerHTML =
      `<i class="codicon codicon-${escapeHtml(item.icon ?? 'file')}"></i>` +
      `<span class="slash-name">${item.kind === 'codebase' ? '@codebase' : escapeHtml(item.label)}</span>` +
      `<span class="slash-desc">${escapeHtml(item.detail ?? '')}</span>`;
    row.addEventListener('mousedown', (e) => {
      e.preventDefault();
      chooseMention(item);
    });
    mentionMenu.appendChild(row);
  });
  mentionMenu.hidden = false;
  hideSlashMenu();
}

function hideMentionMenu(): void {
  mentionMenu.hidden = true;
  mentionItems = [];
  mentionIndex = 0;
}

function chooseMention(item: MentionItem): void {
  const caret = input.selectionStart ?? input.value.length;
  const mention = activeMention(input.value, caret);
  if (mention) {
    const insert = item.kind === 'codebase' ? '@codebase ' : '';
    input.value = input.value.slice(0, mention.start) + insert + input.value.slice(caret);
    const pos = mention.start + insert.length;
    input.setSelectionRange(pos, pos);
  }
  if (item.kind !== 'codebase') {
    send({ type: 'addMention', item });
  }
  hideMentionMenu();
  autoResize();
  input.focus();
}

input.addEventListener('input', () => {
  autoResize();
  updateSlashMenu();
  updateMention();
});
input.addEventListener('blur', () => setTimeout(hideMentionMenu, 150));

// ---------------------------------------------------------------------------------------------
// Images: paste or drop them into the composer (for vision models)

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

function readAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error('read failed'));
    reader.readAsDataURL(file);
  });
}

/** A small JPEG preview (at most 96 px) to show in chips; undefined if it can't be drawn. */
function makeThumb(dataUrl: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, 96 / Math.max(img.width, img.height, 1));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(img.width * scale));
      canvas.height = Math.max(1, Math.round(img.height * scale));
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        resolve(undefined);
        return;
      }
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      try {
        resolve(canvas.toDataURL('image/jpeg', 0.7));
      } catch {
        resolve(undefined);
      }
    };
    img.onerror = () => resolve(undefined);
    img.src = dataUrl;
  });
}

async function attachImageFiles(files: File[]): Promise<void> {
  for (const file of files) {
    if (file.size > MAX_IMAGE_BYTES) {
      hint.textContent = `${file.name || 'Image'} is over 8 MB, so it was not attached.`;
      continue;
    }
    try {
      const dataUrl = await readAsDataUrl(file);
      const thumb = await makeThumb(dataUrl);
      send({ type: 'attachImage', dataUrl, name: file.name || 'pasted image', thumb });
    } catch {
      hint.textContent = 'Could not read the image.';
    }
  }
}

function imageFiles(list: DataTransferItemList | undefined | null): File[] {
  const files: File[] = [];
  for (const item of Array.from(list ?? [])) {
    if (item.kind === 'file' && item.type.startsWith('image/')) {
      const file = item.getAsFile();
      if (file) {
        files.push(file);
      }
    }
  }
  return files;
}

input.addEventListener('paste', (e) => {
  const files = imageFiles(e.clipboardData?.items);
  if (files.length > 0) {
    e.preventDefault();
    void attachImageFiles(files);
  }
});

const composerEl = document.querySelector('.composer') as HTMLElement;
composerEl.addEventListener('dragover', (e) => {
  if (Array.from(e.dataTransfer?.items ?? []).some((i) => i.kind === 'file' && i.type.startsWith('image/'))) {
    e.preventDefault();
    composerEl.classList.add('drop-target');
  }
});
composerEl.addEventListener('dragleave', () => composerEl.classList.remove('drop-target'));
composerEl.addEventListener('drop', (e) => {
  composerEl.classList.remove('drop-target');
  const files = imageFiles(e.dataTransfer?.items);
  if (files.length > 0) {
    e.preventDefault();
    void attachImageFiles(files);
  }
});

input.addEventListener('keydown', (e) => {
  if (!mentionMenu.hidden && mentionItems.length > 0) {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      mentionIndex = (mentionIndex + (e.key === 'ArrowDown' ? 1 : mentionItems.length - 1)) % mentionItems.length;
      renderMentionMenu();
      return;
    }
    if ((e.key === 'Enter' || e.key === 'Tab') && mentionItems[mentionIndex]) {
      e.preventDefault();
      chooseMention(mentionItems[mentionIndex]);
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      hideMentionMenu();
      return;
    }
  }
  if (!slashMenu.hidden) {
    const matches = slashMatches();
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      slashIndex = (slashIndex + (e.key === 'ArrowDown' ? 1 : matches.length - 1)) % matches.length;
      updateSlashMenu();
      return;
    }
    if ((e.key === 'Enter' || e.key === 'Tab') && matches[slashIndex]) {
      e.preventDefault();
      chooseSlash(matches[slashIndex].name);
      return;
    }
    if (e.key === 'Escape') {
      hideSlashMenu();
      return;
    }
  }
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    submit();
  } else if (e.key === 'ArrowUp' && !input.value && lastSentText) {
    e.preventDefault();
    input.value = lastSentText;
    autoResize();
  } else if (e.key === 'Escape' && state?.busy) {
    send({ type: 'stop' });
  }
});

sendBtn.addEventListener('click', submit);
stopBtn.addEventListener('click', () => send({ type: 'stop' }));
$('attachFile').addEventListener('click', () => send({ type: 'attachFile' }));
$('attachSelection').addEventListener('click', () => send({ type: 'attachSelection' }));
$('newChat').addEventListener('click', () => send({ type: 'newChat' }));
$('refresh').addEventListener('click', () => send({ type: 'refreshModels' }));
$('pullModel').addEventListener('click', () => {
  closeModelMenu();
  send({ type: 'modelAction', action: 'pull' });
});
$('settings').addEventListener('click', () => send({ type: 'openSettings' }));
$('openInEditor').addEventListener('click', () => send({ type: 'openInEditor' }));
$('history').addEventListener('click', () => {
  historyPanel.hidden = !historyPanel.hidden;
});
$('exportChat').addEventListener('click', () => send({ type: 'exportChat' }));
modelButton.addEventListener('click', () => (modelMenu.hidden ? openModelMenu() : closeModelMenu()));
modelSearch.addEventListener('input', () => {
  modelIndex = 0;
  renderModelList();
});
modelSearch.addEventListener('keydown', (e) => {
  const models = filteredModels();
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    if (models.length > 0) {
      modelIndex = (modelIndex + (e.key === 'ArrowDown' ? 1 : models.length - 1)) % models.length;
      renderModelList();
    }
  } else if (e.key === 'Enter') {
    e.preventDefault();
    if (models[modelIndex]) {
      chooseModel(models[modelIndex].key);
    }
  } else if (e.key === 'Escape') {
    e.preventDefault();
    closeModelMenu();
    modelButton.focus();
  }
});
document.addEventListener('mousedown', (e) => {
  if (!modelMenu.hidden && !(e.target as HTMLElement).closest('.model-picker')) {
    closeModelMenu();
  }
});
document.querySelectorAll<HTMLButtonElement>('.mode-toggle button').forEach((btn) => {
  btn.addEventListener('click', () => send({ type: 'setMode', mode: btn.dataset.mode as ChatMode }));
});

// Code block toolbar buttons (event delegation; content is re-rendered while streaming).
messagesEl.addEventListener('click', (e) => {
  const button = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-code-action]');
  if (!button) {
    return;
  }
  const block = button.closest<HTMLElement>('.code-block');
  const code = block?.querySelector('code')?.textContent ?? '';
  const action = button.dataset.codeAction as CodeActionType;
  send({ type: 'codeAction', action, code, language: block?.dataset.lang || undefined });
  if (action === 'copy') {
    const icon = button.querySelector('i');
    icon?.classList.replace('codicon-copy', 'codicon-check');
    setTimeout(() => icon?.classList.replace('codicon-check', 'codicon-copy'), 1200);
  }
});

// ---------------------------------------------------------------------------------------------
// Messages from the extension

window.addEventListener('message', (event: MessageEvent<ExtensionToWebview>) => {
  const msg = event.data;
  switch (msg.type) {
    case 'state': {
      const previous = state;
      const conversationChanged = previous?.conversationId !== msg.state.conversationId;
      const sameMessages =
        !conversationChanged &&
        previous !== undefined &&
        previous.messages.length > 0 &&
        previous.messages.length === msg.state.messages.length &&
        previous.messages.every((m, i) => m.id === msg.state.messages[i].id);
      if (sameMessages && msg.state.busy) {
        // The webview's copies already hold the streamed text.
        msg.state.messages = previous.messages;
      }
      state = msg.state;
      if (conversationChanged) {
        historyPanel.hidden = true;
      }
      if (sameMessages) {
        renderChrome(previous.messages === state.messages ? undefined : previous.messages);
      } else {
        renderAll();
      }
      break;
    }
    case 'message':
      upsertMessage(msg.message);
      break;
    case 'delta':
      appendDelta(msg.messageId, msg.text);
      break;
    case 'busy':
      if (state) {
        state.busy = msg.busy;
        state.contextMeter = msg.contextMeter;
      }
      renderBusy();
      renderMeter();
      document.querySelectorAll<HTMLElement>('.msg.user .edit-btn').forEach((b) => (b.hidden = msg.busy));
      if (!msg.busy) {
        input.focus();
      }
      break;
    case 'editorContext':
      if (state) {
        state.activeEditorLabel = msg.label;
        renderChips();
      }
      break;
    case 'prefill':
      input.value = msg.text;
      autoResize();
      input.focus();
      break;
    case 'focusInput':
      input.focus();
      break;
    case 'mentionResults':
      // Ignore stale answers, and answers that arrive after the mention was finished.
      if (msg.requestId === mentionRequest && activeMention(input.value, input.selectionStart ?? input.value.length)) {
        mentionItems = msg.items;
        mentionIndex = 0;
        renderMentionMenu();
      }
      break;
  }
});

send({ type: 'ready' });
input.focus();
