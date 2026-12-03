# Start a local model server

LocalHost AI never calls a cloud API. It talks to a model server running on your computer.

| Server | Install | Default address |
| --- | --- | --- |
| **Ollama** | [ollama.com/download](https://ollama.com/download), then it runs in the background | `http://localhost:11434/v1` |
| **LM Studio** | [lmstudio.ai](https://lmstudio.ai), then start the server in the Developer tab | `http://localhost:1234/v1` |
| **Other** (llama.cpp, vLLM, …) | Any OpenAI-compatible server | set `localhostAI.customServerUrl` |

**Check Servers** shows which ones LocalHost AI can reach.
