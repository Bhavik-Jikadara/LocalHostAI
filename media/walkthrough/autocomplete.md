# Turn on autocomplete

Inline completions are off by default. When on, they use their own model, so a large chat model never slows your typing:

1. `ollama pull qwen2.5-coder:1.5b` (or use **Pull a Model**).
2. Turn completions on from the **Inline** item in the status bar.
3. Optional: **Select Autocomplete Model** to pin one.

For predictions of your *next* edit, turn on `localhostAI.nextEdit.enabled`.
