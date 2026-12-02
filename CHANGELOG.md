# Changelog

All notable changes to **LocalHost AI** will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-12-01

### Added
- Zero-config startup auto-detection for Ollama (`http://localhost:11434/v1`) and LM Studio (`http://localhost:1234/v1`), plus custom OpenAI-compatible endpoints.
- Unified model picker (`LocalHost AI: Select Model`) and status bar item (`$(hubot) Provider: model`).
- `@localhost` chat participant with conversation history, active selection, open-file context trimming, and `/explain`, `/refactor`, `/docstring` commands.
- Editor selection commands and context menu actions: Explain Selection, Refactor Selection, and Add Docstring.
- Opt-in Fill-In-The-Middle (FIM) inline completions (off by default, debounced, cancellable).
- Dedicated `LocalHost AI` Output Channel logging and actionable error messages.
