import type {
  ChatMode,
  CodeActionType,
  ExtensionToWebview,
  UiMessage,
  UiToolCall,
  ViewState,
  WebviewToExtension,
} from '../../chatView/protocol';
import { diffHtml, escapeHtml, renderMarkdown } from './markdown';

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
let slashIndex = 0;
let lastSentText = '';

// ---------------------------------------------------------------------------------------------
// Layout

const app = document.getElementById('app') as HTMLElement;
app.innerHTML = `
  <header class="toolbar">
    <div class="model-picker">
      <i class="codicon codicon-server-environment"></i>
      <select id="model" title="Local model"></select>
      <button class="icon-btn" id="refresh" title="Refresh servers and models"><i class="codicon codicon-refresh"></i></button>
    </div>
    <div class="mode-toggle" role="radiogroup" aria-label="Mode">
      <button data-mode="ask" title="Ask: answers questions using your code as context"><i class="codicon codicon-comment"></i> Ask</button>
      <button data-mode="agent" title="Agent: reads files, proposes edits, and runs commands with your approval"><i class="codicon codicon-tools"></i> Agent</button>
    </div>
    <span class="spacer"></span>
    <button class="icon-btn" id="history" title="Chat history"><i class="codicon codicon-history"></i></button>
    <button class="icon-btn" id="newChat" title="New chat"><i class="codicon codicon-add"></i></button>
    <button class="icon-btn" id="openInEditor" title="Open chat in editor tab"><i class="codicon codicon-link-external"></i></button>
    <button class="icon-btn" id="settings" title="Settings"><i class="codicon codicon-gear"></i></button>
  </header>
  <section id="historyPanel" class="history-panel" hidden></section>
  <main id="messages" class="messages" aria-live="polite"></main>
  <footer class="composer-area">
    <div id="slashMenu" class="slash-menu" hidden></div>
    <div id="chips" class="chips"></div>
    <div class="composer">
      <textarea id="input" rows="1" placeholder="Ask about your code, or type / for commands"></textarea>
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
const modelSelect = $<HTMLSelectElement>('model');
const messagesEl = $<HTMLElement>('messages');
const input = $<HTMLTextAreaElement>('input');
const chipsEl = $<HTMLElement>('chips');
const historyPanel = $<HTMLElement>('historyPanel');
const slashMenu = $<HTMLElement>('slashMenu');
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
    messagesEl.appendChild(renderWelcome());
  } else {
    for (const message of state.messages) {
      const el = renderMessage(message);
      messageElements.set(message.id, el);
      messagesEl.appendChild(el);
    }
  }
  scrollToBottom(true);
}

function renderToolbar(): void {
  if (!state) {
    return;
  }
  modelSelect.innerHTML = '';
  if (state.models.length === 0) {
    const opt = document.createElement('option');
    opt.textContent = 'No local models found';
    opt.value = '';
    modelSelect.appendChild(opt);
    modelSelect.disabled = true;
  } else {
    modelSelect.disabled = false;
    const groups = new Map<string, HTMLOptGroupElement>();
    for (const model of state.models) {
      let group = groups.get(model.group);
      if (!group) {
        group = document.createElement('optgroup');
        group.label = model.group;
        groups.set(model.group, group);
        modelSelect.appendChild(group);
      }
      const opt = document.createElement('option');
      opt.value = model.key;
      opt.textContent = model.label;
      group.appendChild(opt);
    }
    if (state.activeModelKey) {
      modelSelect.value = state.activeModelKey;
    }
  }
  document.querySelectorAll<HTMLButtonElement>('.mode-toggle button').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.mode === state?.mode);
    btn.setAttribute('aria-checked', String(btn.dataset.mode === state?.mode));
  });
  $('openInEditor').hidden = state.isEditorTab;
  input.placeholder =
    state.mode === 'agent'
      ? 'Describe a task for the agent…'
      : 'Ask about your code, or type / for commands';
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
    chip.innerHTML = `<i class="codicon ${c.kind === 'file' ? 'codicon-file' : 'codicon-selection'}"></i><span>${escapeHtml(
      c.label
    )}</span><button class="chip-remove" title="Remove"><i class="codicon codicon-close"></i></button>`;
    chip.querySelector('button')?.addEventListener('click', () => send({ type: 'removeChip', id: c.id }));
    chipsEl.appendChild(chip);
  }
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
  if (message.role === 'user') {
    const bubble = document.createElement('div');
    bubble.className = 'bubble';
    bubble.textContent = message.parts.map((p) => (p.kind === 'text' ? p.text : '')).join('');
    el.appendChild(bubble);
    if (message.chips && message.chips.length > 0) {
      const chips = document.createElement('div');
      chips.className = 'msg-chips';
      chips.innerHTML = message.chips
        .map(
          (c) =>
            `<span class="chip small"><i class="codicon ${c.kind === 'file' ? 'codicon-file' : 'codicon-selection'}"></i>${escapeHtml(
              c.label
            )}</span>`
        )
        .join('');
      el.appendChild(chips);
    }
    return;
  }

  const head = document.createElement('div');
  head.className = 'msg-head';
  head.innerHTML = `<i class="codicon codicon-hubot"></i><span>${escapeHtml(message.model ?? 'LocalHost AI')}</span>${
    message.mode === 'agent' ? '<span class="badge">agent</span>' : ''
  }`;
  el.appendChild(head);

  for (const part of message.parts) {
    if (part.kind === 'text') {
      const body = document.createElement('div');
      body.className = 'markdown';
      body.innerHTML = renderMarkdown(part.text, Boolean(message.pending));
      el.appendChild(body);
    } else {
      el.appendChild(renderTool(part.tool));
    }
  }

  if (message.pending && message.parts.length === 0) {
    const typing = document.createElement('div');
    typing.className = 'typing';
    typing.innerHTML = '<span></span><span></span><span></span>';
    el.appendChild(typing);
  }

  if (message.error) {
    const err = document.createElement('div');
    err.className = 'error-box';
    err.innerHTML = `<i class="codicon codicon-error"></i><div>${escapeHtml(message.error).replace(/\n/g, '<br>')}</div>`;
    el.appendChild(err);
  }

  if (!message.pending && isLastAssistant(message)) {
    const actions = document.createElement('div');
    actions.className = 'msg-actions';
    actions.innerHTML =
      '<button class="icon-btn" data-msg-action="copy" title="Copy response"><i class="codicon codicon-copy"></i></button>' +
      '<button class="icon-btn" data-msg-action="retry" title="Regenerate"><i class="codicon codicon-refresh"></i></button>';
    actions.querySelector('[data-msg-action="copy"]')?.addEventListener('click', () => {
      const text = message.parts.map((p) => (p.kind === 'text' ? p.text : '')).join('');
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
    if (tool.command) {
      box.insertAdjacentHTML(
        'beforeend',
        `<div class="code-block"><pre><code>$ ${escapeHtml(tool.command)}</code></pre></div>`
      );
    }
    const buttons = document.createElement('div');
    buttons.className = 'approval-buttons';
    const label = tool.command ? 'Run' : 'Apply';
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
        if (m && el) {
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

input.addEventListener('input', () => {
  autoResize();
  updateSlashMenu();
});

input.addEventListener('keydown', (e) => {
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
$('settings').addEventListener('click', () => send({ type: 'openSettings' }));
$('openInEditor').addEventListener('click', () => send({ type: 'openInEditor' }));
$('history').addEventListener('click', () => {
  historyPanel.hidden = !historyPanel.hidden;
});
modelSelect.addEventListener('change', () => {
  if (modelSelect.value) {
    send({ type: 'selectModel', key: modelSelect.value });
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
      const conversationChanged = state?.conversationId !== msg.state.conversationId;
      state = msg.state;
      if (conversationChanged) {
        historyPanel.hidden = true;
      }
      renderAll();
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
      }
      renderBusy();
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
  }
});

send({ type: 'ready' });
input.focus();
