# Changelog

All notable changes to **LocalHost AI** will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.1.0] - 2026-12-03

### Changed
- **Faster streaming in the chat panel.** Finished paragraphs and code blocks are rendered once instead of on every frame, and code is highlighted when its block closes. Long replies no longer slow down as they grow, and a model-list or server refresh during a reply no longer redraws the conversation.
- **Conversations are stored one per key.** Saving a chat no longer rewrites every other chat, and two views of the same chat share it instead of overwriting each other. Existing chats are moved over automatically.
- **Servers started later are found automatically.** While no server is reachable, LocalHost AI checks again after 15 s, 30 s, 60 s and then every 2 minutes (only while the window is focused).
- **Logs use VS Code's log levels.** Debug lines are hidden unless you pick **Debug** in the output channel's log-level menu.
- **Better token estimates** for code and for Chinese, Japanese and Korean text, so prompts are trimmed before the server rejects them.
- **Generated tests open at the conventional path** next to the source file (`foo.test.ts`, `test_foo.py`, `foo_test.go`, `FooTest.java`, …) as an unsaved file, so **Save** puts them in place. Test framework detection uses the nearest `package.json`, which fixes monorepos.
- Editor-tab chats are titled after the conversation.

### Fixed
- Commit messages now include untracked (new) files. Secret files are listed by name only.
- Inline chat follows the selected code when you edit the file before refining an instruction, instead of editing the old position.
- Custom prompts in Markdown mode shorten the selection or file to fit, never your instruction.
- **Copy** on a reply no longer includes the model's thinking.
- **New Chat** and **Add Selection to Chat** no longer wait forever when the chat view can't open.

### Developer
- Removed unused context-length code that duplicated model capability detection; one table of code-fence languages is shared.
- 11 new unit tests (streaming Markdown, conversation storage and migration, token estimates, prompt trimming, test file paths, untracked files, range tracking).

## [1.0.0] - 2026-12-03

### Added
- **MCP client.** The agent can use tools from [Model Context Protocol](https://modelcontextprotocol.io) servers, both local programs (stdio) and remote servers (streamable HTTP), configured in `localhostAI.mcp.servers`. Every call asks for approval unless the tool is in the server's `autoApprove` list. **Show MCP Servers** shows status and tools. Servers run only in trusted workspaces and only from user settings.
- **Agent commands in a terminal.** Approved commands run in a visible **LocalHost AI Agent** terminal through VS Code's shell integration, so you can watch them and answer prompts. Output and exit code go back to the model. Falls back to a hidden process without shell integration (`localhostAI.agent.runInTerminal`).
- **Usage statistics.** **Show Usage Statistics** shows requests, tokens, model time and accepted completions and edits per day and per model, for 7, 30 or 90 days. They are kept only on your computer (`localhostAI.usageStats.enabled`).
- **Localization.** Manifest strings moved to `package.nls.json` and runtime messages to `l10n/bundle.l10n.json`, ready for translations.
- **Getting started walkthrough** covering servers, models, chat, the agent, autocomplete and project rules. Marketplace categories and keywords updated.

### Fixed
- On Linux and macOS, a real absolute path outside the workspace (e.g. `/home/me/other/x.txt`) was mapped into the workspace instead of being refused.

## [0.7.0] - 2026-12-03

### Added
- **Images for vision models.** Paste or drop a screenshot into the chat box (or attach a PNG/JPEG/GIF/WebP file) and ask about it with a vision model such as `gemma3` or `qwen2.5vl`. With a text-only model, a notice offers to switch to an installed vision model.
- **Context meter.** The chat header shows how much of the model's context window the conversation uses, using the server's own token count when it reports one. It turns amber at 75% and red at 90%.
- **Separate autocomplete model.** Inline completions use their own model, either the one you pick with **LocalHost AI: Select Autocomplete Model** or, by default, the best small installed model that supports fill-in-the-middle. A large chat model no longer slows typing. Completions also see related code from recently used files of the same language. The status bar item shows the model, or warns when none can autocomplete.
- **Next-edit suggestions** (opt-in, `localhostAI.nextEdit.enabled`). After you pause editing, the model predicts the follow-up edit, such as the other uses of something you just renamed, and shows it on the affected lines. `Tab` applies it, `Esc` dismisses it.
- **Pull, load and unload models** from the chat panel's model menu (**Pull** button, ▶ / ■ on each model), the model Quick Pick, or the Command Palette. Pulling shows download progress and offers to switch to the new model.
- **Tool calling for VS Code's model picker.** Local models with tool support are offered to Copilot Chat's agent mode: tool calls and results are passed through, and images too for vision models. Tool calls that a model writes as text are recognized and never shown raw.

### Fixed
- The chat box placeholder now mentions `@` mentions (the v0.6 hint was overwritten).
- Retry and Edit keep the message's images.

## [0.6.0] - 2026-12-03

### Added
- **`@codebase` search.** Type `@codebase` in a chat message to add the most relevant code from the whole workspace. The workspace is indexed with a local embedding model (`nomic-embed-text`, `bge-m3`, `mxbai-embed-large` …) on first use, or with **LocalHost AI: Index Codebase for @codebase**. The index updates as files change, is stored in VS Code's workspace storage, and never includes secret files or ignored folders. When an index exists, the agent gets a `codebase_search` tool too.
- **Project rules.** `AGENTS.md`, `.localhostai/rules.md` and `.localhostai/rules/*.md` are added to every chat, agent and edit request in the workspace. **LocalHost AI: Create Project Rules (AGENTS.md)** starts one from a template. Rules are ignored in Restricted Mode.
- **Undo agent changes.** Every agent turn that changes files shows "Changed N files" with an **Undo** button that restores those files (and any changed by later turns) to how they were before, including deleting files the agent created.
- **@-mentions in the composer.** Type `@` to attach a file or a symbol (class, function, method …) by name, or to insert `@codebase`.
- **New agent tools:** `get_diagnostics` (errors and warnings), `find_symbols` (workspace symbols), `rename_symbol` (language-server rename across files, after approval) and `delete_file` (moves to the trash, always after approval).
- Settings: `projectRules.enabled`, `projectRules.maxChars`, `codebase.embeddingModel`, `codebase.maxFiles`, `codebase.topK`. Command: **LocalHost AI: Clear Codebase Index**.

## [0.5.0] - 2026-12-03

### Security
- Server URLs and the custom server API key can only be set in user settings (`"scope": "machine"`), so a cloned repository can't send your code or key to another host. The agent's auto-approve settings are user-level only.
- Declares Restricted Mode support: in an untrusted workspace the agent cannot edit files or run commands.
- The agent always asks before changing `.vscode/`, `.git/`, `.github/workflows/`, `.devcontainer/`, `*.code-workspace`, or secret files, even with auto-approve on.
- Agent paths are checked after resolving symlinks, so a link can't lead outside the workspace.
- Regex searches that could hang the extension (nested quantifiers, back-references) are refused, and search stops after 10 seconds.
- Many more secret files are kept out of model context, including `.npmrc`, `.netrc`, `.git-credentials`, `credentials.json`, `*.tfvars`, keystores, and the `.aws` / `.ssh` / `.kube` folders. Inline completions skip secret files too.

### Fixed
- `requestTimeoutMs` is now an idle timeout. Long answers no longer fail mid-stream; only a server that sends nothing for that long times out.
- Replies cut off at `maxResponseTokens` are detected. Edit actions refuse to apply them; chat shows a note.
- Error events sent in the middle of a stream show as error cards instead of a reply that just stops.
- Reasoning from LM Studio, vLLM, and Ollama (`reasoning_content` / `reasoning`) is shown as thinking.
- Code inside `<think>` drafts is no longer applied by Refactor, Fix, Docstring, Tests, inline chat, custom prompts, or `@localhost` Apply, and no longer leaks into commit messages.
- Edit actions never trim the selected code. When it doesn't fit, you get a clear error, and the output limit scales with the selection.
- Trimmed context no longer leaves a code fence open, and code that contains ``` is fenced correctly.
- If the file changes while an edit is generated or reviewed, the edit is re-anchored on the original code, or not applied. The old "Apply anyway" applied out-of-date offsets.
- Agent edits made while waiting for approval no longer overwrite your own changes.
- Agent commands: no stdin (interactive prompts fail fast), the whole process tree is killed on stop or timeout (Windows too), VS Code's Electron variables aren't passed on, multibyte output decodes correctly, and long output keeps both its start and its end.
- `list_files` and `search_text` respect `files.exclude` and `search.exclude`, and search reads files in parallel.
- Tool names repeated in every streamed delta are no longer doubled.
- Pressing Enter twice quickly no longer sends twice.
- The agent prompt now states the actual approval policy.
- `@localhost` history no longer replays the model's thinking.

### Changed
- Inline chat moved from `Ctrl+I` to `Ctrl+Alt+E` (`Cmd+Alt+E` on macOS) to stop conflicting with VS Code and Copilot.
- The selected code is sent once instead of twice in edit actions.

### Developer
- ESLint (`npm run lint`), a `tasks.json` so F5 builds first, and CI now runs lint and the integration tests.
- 15 new regression tests for these fixes.

## [0.4.0] - 2026-12-02

### Added
- **Model capability detection**: reads tool calling, vision, thinking, fill-in-the-middle, size, quantization, context window, and loaded state from Ollama (`/api/show`, `/api/tags`, `/api/ps`) and LM Studio (`/api/v0/models`), with name-based fallbacks for custom servers.
- New chat **model picker**: searchable, grouped by server, with capability icons, model details, and loaded indicators. Models without tool support are dimmed in Agent mode.
- **Agent-mode check before sending**: a notice above the input when the selected model can't use tools, with buttons to switch to the best installed tool-capable model or to Ask mode. Requests the model is known to reject are not sent.
- **Error cards** with a title, the server's detail, a tip, and action buttons (switch model and retry, Ask mode, retry, check servers, open the relevant setting, new chat, show log).
- New error types: tools not supported, not a chat model (embedding), context overflow, and out of memory.
- **Edit and resend** a previous message, and **Export chat** as Markdown.
- Empty state when no server is running, with setup steps and **Check again**.
- Capabilities shown in the status-bar model picker.

### Fixed
- Embedding models (bge-m3, nomic-embed-text, ...) are no longer auto-selected or offered in model pickers, including VS Code's Chat model picker.
- The prompt budget is capped to the context Ollama actually allocated for a loaded model, so long prompts are no longer silently truncated.

## [0.3.0] - 2026-12-02

### Added
- **Chat panel** in its own Activity Bar view, also openable as an editor tab (restored after reload): streaming Markdown with syntax highlighting, code-block Copy / Insert / Apply / New File actions, model dropdown, Stop, Regenerate, `/` command menu, file and selection attachments, active-editor context toggle, and per-workspace chat history.
- **Agent mode**: multi-step tool use (`list_files`, `read_file`, `search_text`, `edit_file`, `write_file`, `run_command`) with in-chat diff review and approval for every edit and command, workspace-confined paths, and settings for auto-approval, step limit, and command timeout.
- Tool calling in the OpenAI-compatible client, including recovery of tool calls that local models write as text (`<tool_call>`, `<tools>`, fenced or bare JSON).
- **Inline chat** (`Ctrl+I` / `Cmd+I`): describe a change at the cursor or selection, review it as a diff, and refine it if discarded.
- **Add Selection to Chat** (`Ctrl+Alt+K`) and **Open Chat** (`Ctrl+Alt+L`) commands.
- Collapsible display of `<think>` reasoning blocks; reasoning is not replayed into later prompts.

### Changed
- `npm run package` writes to `release/localhost-ai-<version>.vsix` (git-ignored).

## [0.2.0] - 2026-12-02

### Added
- Diff preview for every generated edit: review the change side by side and Apply or Discard it (`localhostAI.previewEdits`).
- **Fix Problems** command and a **Fix with LocalHost AI** lightbulb quick fix driven by editor diagnostics; Refactor and Add Docstring are also offered in the lightbulb for selections.
- **Generate Unit Tests** command that detects the project's test framework.
- **Generate Commit Message** button in the Source Control view, streaming into the commit box and matching the repository's commit style.
- `@localhost` chat commands `/fix`, `/tests`, `/commit`, `/new`, and `/prompt`, plus **Apply to Selection**, **Open in New Editor**, and **Use as Commit Message** buttons under responses.
- Custom prompt templates (`localhostAI.customPrompts`) with `${selection}`, `${file}`, `${fileName}`, `${language}`, `${input}` placeholders, runnable from the Command Palette or chat.
- Local models offered in VS Code's built-in Chat model picker through the Language Model Chat Provider API (VS Code 1.104+; `localhostAI.languageModelProvider.enabled`).
- Secure storage of the custom server API key in the OS keychain (**Set / Clear Custom Server API Key** commands).
- Automatic context-window detection for Ollama and LM Studio models (`localhostAI.autoDetectContextLength`).
- Status bar toggle for inline completions.

### Changed
- **Explain Selection** now streams into the side pane as the model writes, and explains the whole file when nothing is selected.
- Chat honours `#file` / `#selection` references.
- Prompt context no longer sends the selected code twice, and large files send a window around the cursor instead of only the start of the file.

## [0.1.0] - 2026-12-01

### Added
- Zero-config startup auto-detection for Ollama (`http://localhost:11434/v1`) and LM Studio (`http://localhost:1234/v1`), plus custom OpenAI-compatible endpoints.
- Unified model picker (`LocalHost AI: Select Model`) and status bar item (`$(hubot) Provider: model`).
- `@localhost` chat participant with conversation history, active selection, open-file context trimming, and `/explain`, `/refactor`, `/docstring` commands.
- Editor selection commands and context menu actions: Explain Selection, Refactor Selection, and Add Docstring.
- Opt-in Fill-In-The-Middle (FIM) inline completions (off by default, debounced, cancellable).
- Dedicated `LocalHost AI` Output Channel logging and actionable error messages.
