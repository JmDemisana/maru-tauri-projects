# Nami Desk

Nami Desk is a separate Tauri 2 + Rust runtime inside the OpenWork fork. It is intentionally not an Electron port and does not start `openwork-server`, Node, or Bun at runtime.

The Rust core accepts only a user-provided `nmn_` Nami Gateway key, kept in Windows Credential Manager, and it hardcodes the gateway endpoint plus its two router models: `gemini-router` and `openrouter`.

This is the v0 chat/workspace shell. Rust-native, approval-gated file, terminal, and MCP capabilities will be added before the UI exposes them as actions.
