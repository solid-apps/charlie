# charlie

A pod-resident bot you can talk to. Reads its persona from `SKILL.md` on your pod, uses your pod's MCP server as its tool surface, calls an LLM for the brain. Bring-your-own API key.

## Install

```bash
jss install charlie
```

Open `http://<your-pod>/public/apps/charlie/` and:

1. Login via xlogin (bottom-right)
2. Click ⚙ → paste your Anthropic API key + pod URL, save
3. Charlie reads `<pod>/SKILL.md` (or `<pod>/private/bots/charlie/SKILL.md`) as the system prompt
4. Charlie reads `<pod>/mcp` for available tools (CRUD on resources, skills, docs, federation)
5. Chat. Charlie can read and write to your pod through MCP, with WAC enforcing what it's allowed to do.

## How it works

- **Persona** = a markdown file on your pod. Edit `SKILL.md`, Charlie reads it next session, behavior changes. No retraining.
- **Tools** = MCP server tools exposed by JSS (`--mcp` flag). Charlie sees `list_resources`, `read_resource`, `write_resource`, etc.; it chooses when to call them.
- **Identity** = your xlogin identity (Solid OIDC or Nostr). All Charlie's MCP calls are authenticated as you, so it inherits your WAC permissions.
- **Brain** = Anthropic API (Claude). Direct browser calls with `anthropic-dangerous-direct-browser-access: true`. Your key stays in this browser's `localStorage`.

## Status

MVP, in progress.

- [x] **v1** — chat UI, SKILL.md as system prompt, MCP tool integration, BYO Anthropic key, conversation in localStorage
- [ ] **v2** — conversation persisted on pod as JSON-LD resources (resumable, multi-device)
- [ ] **v3** — multi-LLM backends (OpenAI, local Ollama, etc.)
- [ ] **v4** — agent identity as `did:nostr:<charlie-pubkey>` for cross-pod calls via `call_remote_pod`
- [ ] **v5** — voice + streaming responses

## Security notes

- Your API key is stored in `localStorage` in this browser. Clearing browser data clears the key.
- LLM calls go direct from your browser to `api.anthropic.com`. Your pod doesn't see them.
- All MCP calls are WAC-gated by your pod's ACL. Charlie cannot do anything you can't do.

## License

[AGPL-3.0-or-later](./LICENSE)
