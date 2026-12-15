# magpie-audio

[简体中文](README.md) | English · [MIT](LICENSE)

A **general MCP server** for [Magpie](https://usemagpie.ai)'s audio APIs. It gives any MCP client four tools for text-to-speech (TTS) and speech-to-text (STT), routing through your local Magpie gateway so **every speech / transcription model Magpie knows is usable — no vendor is hard-coded**.

Zero dependencies: it speaks MCP over stdio (newline-delimited JSON-RPC 2.0) using only Node.js built-ins.

Published in the official MCP Registry as `io.github.ordinarykai/magpie-audio` with the display title `Magpie Audio (Community)`, so clients that support registry discovery can find it there. You can still add it manually with the configuration below.

## Tools

| Tool | What it does |
|---|---|
| `list_speech_models` | List all TTS and STT model ids configured in Magpie |
| `list_voices` | Explain how to pick a voice (Magpie passes `voice` through unchanged) |
| `synthesize_speech` | Text → speech, saved to `generated-audio/` (never overwritten) |
| `transcribe_audio` | Speech → text, from an absolute local audio path or a public http(s) URL (max 100 MB) |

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
| `MAGPIE_FFMPEG` | `ffmpeg` (from `PATH`) | ffmpeg executable used to split large audio files |
| `MAGPIE_AUDIO_MAX_UPLOAD_BYTES` | `2621440` (2.5 MB) | Upload threshold above which chunking kicks in |
| `MAGPIE_AUDIO_SEGMENT_SECONDS` | ~70s | Length of each transcoded WAV chunk |
| `MAGPIE_AUDIO_MAX_CHUNKS` | `300` | Safety cap on the number of chunks per file |

Installing from the MCP Registry or Magpie does not ask for a gateway address or key; the defaults are `MAGPIE_ADDR=http://127.0.0.1:3425` and `MAGPIE_KEY=magpie`. To change them, add `MAGPIE_ADDR` and/or `MAGPIE_KEY` to the MCP server's environment variables after installation (for example, open the `magpie-audio` server settings in Magpie's library and edit its environment variables), then restart OpenCode or start a new session. Manual `npx` configurations can set them directly in `env`, as shown below.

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

## Transcription input limits

`transcribe_audio` applies the same validation to local files and remote URLs:

- **Local paths must be absolute**: for example `C:\audio\clip.mp3` or `/home/me/clip.mp3`. Relative paths such as `audio/a.mp3` are rejected instead of being resolved against the MCP server process working directory, which could otherwise fail to find the file or read a different file with the same name. `~` is not expanded either.
- **Remote URLs must be public `http(s)` addresses**: loopback, private, link-local/cloud-metadata, CGNAT and other internal-network addresses (including hostnames that resolve to them) are rejected. This prevents server-side request forgery, probing internal services, and downloading internal-only audio only to forward it to upstream model providers. Connections are pinned to the validated DNS result to prevent DNS rebinding.
- **Input audio is limited to 100 MB**: local files are checked by size before being read; remote downloads are pre-checked against `Content-Length` when present and are also aborted if the stream exceeds 100 MB when `Content-Length` is absent. Larger inputs fail immediately and are never chunked.
- **The content must really be supported audio**: local files are checked for both a supported extension (mp3/wav/ogg/opus/flac/m4a/mp4/webm/aac/amr/wma) and audio magic bytes; remote URLs do not trust the server's `Content-Type` and are identified from the downloaded bytes. Text or other files renamed to `.mp3` are rejected.
- Remote audio downloads never carry `MAGPIE_KEY`; the `Authorization` header is only sent to a Magpie gateway with the same origin as `MAGPIE_ADDR`.

## Large audio files

The gateway rejects multipart uploads above ~3 MB. When `transcribe_audio` receives a file larger than `MAGPIE_AUDIO_MAX_UPLOAD_BYTES` (2.5 MB by default) and within the 100 MB limit, the server automatically:

1. transcodes it with **ffmpeg** into 16 kHz mono WAV chunks of `MAGPIE_AUDIO_SEGMENT_SECONDS` (default ~70 s, ~2.2 MB each),
2. transcribes each chunk through the same gateway/model,
3. joins the results back into one transcript (timestamps are re-based for `srt` / `vtt`).

If ffmpeg is not on `PATH`, set `MAGPIE_FFMPEG` to its full path; otherwise the tool returns a clear error instead of silently failing. Temporary chunk files are deleted after transcription. Note that WAV transcription is generally more reliable than MP3 for speech recognition.

```json
{
  "mcpServers": {
    "magpie-audio": {
      "command": "npx",
      "args": ["-y", "@ordinarykai/magpie-audio@latest"],
      "env": {
        "MAGPIE_FFMPEG": "C:\\path\\to\\ffmpeg.exe"
      }
    }
  }
}
```

## Model availability

Tool definitions are intentionally generic: no concrete model ids are embedded in descriptions or enums. Instead, `synthesize_speech` and `transcribe_audio` check `GET /v1/models?kind=speech,transcription` **at call time**. If Magpie has no model of the required kind, the tool immediately returns an error such as `No speech recognition (STT) models are available in Magpie. transcribe_audio is unavailable...` — it does **not** read the file or call the audio endpoint at all.

## How model selection works

When models are available, the server **passes your `model` through** to Magpie and the gateway makes the final decision: a supplied model is validated against its catalog and your key's permissions; if `model` is omitted, Magpie uses the default from Settings → Models → Speech (or its first available model). This is the same discovery/routing model as Magpie's built-in image MCP.

## Development and release

Make release changes on a new feature or fix branch created from the latest `main`. Run the checks locally before merging:

```sh
npm test
npm pack --dry-run
```

After the branch is merged into `main`, create an annotated tag matching `package.json` on the final commit on `main` and push the tag:

```sh
git switch main
git pull --ff-only origin main
git tag -a v1.0.5 -m "release: v1.0.5"
git push origin v1.0.5
```

The tag push runs two workflows. `.github/workflows/publish.yml` verifies that the tag matches `package.json` and that the tagged commit belongs to `origin/main`, runs the tests, checks the package contents, and publishes to npm with Trusted Publishing (OIDC) and provenance. `.github/workflows/publish-mcp.yml` waits for the npm version, validates `server.json` and publishes the metadata to the official MCP Registry using GitHub OIDC. No `NPM_TOKEN` or Registry token is needed. Configure the npm trusted publisher on npmjs.com for `ordinarykai/magpie-audio` and `publish.yml` with no environment name. Each version can only be published once.

## License

MIT
