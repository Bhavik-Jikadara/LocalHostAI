# Hand a task to the agent

In **Agent** mode the model works in steps: it lists and reads files, searches, checks the Problems panel, proposes edits as diffs, and runs commands in the **LocalHost AI Agent** terminal.

- Edits and commands wait for your approval (unless you turn on auto-approve).
- **Undo** under each turn restores every file it changed.
- **MCP servers** add tools such as databases, browsers and issue trackers. Configure them in `localhostAI.mcp.servers`.
