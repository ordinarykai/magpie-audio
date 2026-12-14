# magpie-audio

A **general MCP server** for [Magpie](https://usemagpie.ai)'s audio APIs. It gives any MCP client four tools for text-to-speech (TTS) and speech-to-text (STT), routing through your local Magpie gateway so **every speech / transcription model Magpie knows is usable — no vendor is hard-coded**.

Zero dependencies: it speaks MCP over stdio (newline-delimited JSON-RPC 2.0) using only Node.js built-ins.

## Tools

| Tool | What it does |
|---|---|
| `list_speech_models` | List all TTS and STT model ids configured in Magpie |
| `list_voices` | Explain how to pick a voice (Magpie passes `voice` through unchanged) |
| `synthesize_speech` | Text → speech, saved to `generated-audio/` (never overwritten) |
| `transcribe_audio` | Speech → text, from a local file or an http(s) URL |

## Requirements

- Node.js 18+
- A running [Magpie](https://usemagpie.ai) gateway (default `http://127.0.0.1:3425`) with a speech model configured in **Settings → Models → Speech**

## Usage

Add to any MCP client. For example, OpenCode:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "magpie-audio": {
      "type": "local",
      "command": ["npx", "-y", "@ordinarykai/magpie-audio@latest"]
    }
  }
}
```

Claude Code / Cursor / others:

```json
{
  "mcpServers": {
    "magpie-audio": {
      "command": "npx",
      "args": ["-y", "@ordinarykai/magpie-audio@latest"]
    }
  }
}
```

## Configuration

All settings are environment variables (set them in the MCP server's `env` block):

| Variable | Default | Meaning |
|---|---|---|
| `MAGPIE_ADDR` | `http://127.0.0.1:3425` | Magpie gateway address |
| `MAGPIE_KEY` | `magpie` | Gateway API key (sent as `Authorization: Bearer`) |
| `MAGPIE_AUDIO_OUT` | `<cwd>/generated-audio` | Where synthesized audio is saved |

Example with a custom gateway address:

```json
{
  "mcpServers": {
    "magpie-audio": {
      "command": "npx",
      "args": ["-y", "@ordinarykai/magpie-audio@latest"],
      "env": {
        "MAGPIE_ADDR": "http://192.168.1.10:3425",
        "MAGPIE_KEY": "my-gateway-key"
      }
    }
  }
}
```

## How model selection works

The MCP server **discovers** model ids (`GET /v1/models?kind=speech,transcription`) and **passes your `model` through** to Magpie. The gateway makes the final decision: a supplied model is validated against its catalog and your key's permissions; if `model` is omitted, Magpie uses the default from Settings → Models → Speech (or its first available model). This is the same discovery/routing model as Magpie's built-in image MCP.

## License

MIT
