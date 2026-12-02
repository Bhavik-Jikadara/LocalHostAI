# LocalHost AI

**Chat and code with your local LLMs. Private, offline, zero config.**

Use local models from **Ollama**, **LM Studio**, or any **OpenAI-compatible** server directly inside VS Code. Everything stays on `localhost`, with no accounts and no telemetry.

---

## Demo

1. Start Ollama or LM Studio on your machine.
2. Open VS Code — LocalHost AI automatically detects running servers in the background and shows the active model in the status bar:
   ```text
   $(hubot) Ollama: qwen2.5-coder:7b
   ```
3. Chat in the VS Code Chat view with `@localhost` (including `/explain`, `/refactor`, `/docstring` and conversation history), or select code in any editor, right-click, and run:
   - **LocalHost AI: Explain Selection** (streams explanation to a Markdown pane beside your code)
   - **LocalHost AI: Refactor Selection** (replaces selection with undoable `Ctrl+Z` support)
   - **LocalHost AI: Add Docstring** (adds idiomatic doc comments directly to your selection)

---

## Quick Start

1. **Install a local model runner:**
   - **Ollama:** Install Ollama and pull a 7B coding model:
     ```bash
     ollama pull qwen2.5-coder:7b
     ollama serve
     ```
   - **LM Studio:** Open LM Studio, download a model (such as `qwen2.5-coder-7b-instruct`), start the **Local Server** on port `1234`, and load the model.
2. **Install LocalHost AI** in VS Code (or VSCodium / Open VSX).
3. **Start coding:** Click the status bar item (`LocalHost AI`) at the bottom-right to switch models, or open the Chat view and type `@localhost`.

---

## Supported Servers

| Server | Default Base URL | Notes |
| --- | --- | --- |
| **Ollama** | `http://localhost:11434/v1` | Uses Ollama's OpenAI-compatible `/v1` API. |
| **LM Studio** | `http://localhost:1234/v1` | Ensure a model is loaded in LM Studio's Local Server tab. |
| **Custom OpenAI-Compatible** | *(disabled by default)* | Works with `llama.cpp` server, vLLM, LocalAI, etc. Set `localhostAI.customServerUrl`. |

---

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `localhostAI.ollamaUrl` | `http://localhost:11434/v1` | Ollama OpenAI-compatible base URL (empty to disable). |
| `localhostAI.lmStudioUrl` | `http://localhost:1234/v1` | LM Studio OpenAI-compatible base URL (empty to disable). |
| `localhostAI.customServerName` | `Custom` | Display label for the custom server. |
| `localhostAI.customServerUrl` | `""` | Optional base URL for a third OpenAI-compatible server. |
| `localhostAI.customServerApiKey` | `""` | Optional Bearer token sent only to `customServerUrl`. |
| `localhostAI.temperature` | `0.2` | Default sampling temperature (`0`–`2`). |
| `localhostAI.contextLength` | `8192` | Token budget used to trim chat history and file context. |
| `localhostAI.maxResponseTokens` | `1024` | Maximum response tokens per generation. |
| `localhostAI.systemPrompt` | *(coding assistant prompt)* | Default system prompt sent to local models. |
| `localhostAI.modelOverrides` | `{}` | Per-model overrides keyed by `"modelId"` or `"provider:modelId"`. |
| `localhostAI.discoveryTimeoutMs` | `1500` | Startup probe timeout per server in milliseconds. |
| `localhostAI.requestTimeoutMs` | `60000` | Request timeout in milliseconds for generation. |
| `localhostAI.inlineCompletions.enabled` | `false` | Opt-in Fill-In-The-Middle inline completions. |
| `localhostAI.inlineCompletions.debounceMs` | `400` | Debounce delay before requesting inline completions. |
| `localhostAI.inlineCompletions.maxTokens` | `128` | Max tokens for each inline completion. |

### Per-Model Overrides Example

```json
"localhostAI.modelOverrides": {
  "ollama:qwen2.5-coder:7b": {
    "temperature": 0.15,
    "contextLength": 8192,
    "maxResponseTokens": 1024,
    "systemPrompt": "Be concise. Return idiomatic TypeScript."
  }
}
```

---

## Privacy Statement

- **100% local by default:** LocalHost AI sends requests **only** to the server URLs you configure (`http://localhost:11434/v1`, `http://localhost:1234/v1`, or your custom URL).
- **Zero telemetry:** No analytics, no crash reporting, no usage tracking, and no third-party cloud API calls.
- **Background context guardrails:** Automatic open-file context skips `.env*`, `*.pem`, `*.key`, and `id_rsa` files.

---

## Troubleshooting

- **Server offline:** Confirm Ollama (`ollama serve`) or LM Studio's Local Server is running, then run **LocalHost AI: Check Server Status** from the Command Palette.
- **No models found:** Run `ollama pull qwen2.5-coder:7b` (for Ollama) or download a model in LM Studio, then click **Refresh servers and models** in the model picker.
- **Model not loaded (LM Studio):** LM Studio requires loading a model in the Local Server view before `/v1/chat/completions` accepts requests.
- **Timeouts on consumer hardware:** Large files or long prompts can slow down 7B quantized models on CPU/low-VRAM GPUs. Lower `localhostAI.contextLength` (e.g., to `4096`) or raise `localhostAI.requestTimeoutMs`.
- **Inspect logs:** Run **LocalHost AI: Show Output Log** to open the `LocalHost AI` output channel.

---

## Trademark Notice

LocalHost AI is an independent project, not affiliated with or endorsed by Ollama or LM Studio. Mention them only to describe compatibility.

---

## License

[MIT](LICENSE)
