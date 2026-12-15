# magpie-audio

简体中文 | [English](README.en.md) · [MIT](LICENSE)

面向 [Magpie](https://usemagpie.ai) 音频 API 的**通用 MCP 服务**。它通过本地 Magpie 网关，为任意 MCP 客户端提供文本转语音（TTS）和语音转文本（STT）四个工具，因此 **Magpie 中配置的每个语音合成 / 语音识别模型都可以使用，不需要硬编码任何厂商**。

零依赖：仅使用 Node.js 内置模块，通过 stdio（按行分隔的 JSON-RPC 2.0）提供 MCP 服务。

已发布到官方 MCP Registry，名称为 `io.github.ordinarykai/magpie-audio`，显示标题为 `Magpie Audio (Community)`，支持 Registry 发现的客户端可以直接搜索到；也可以继续按下方配置手动添加。

## 工具

| 工具 | 作用 |
|---|---|
| `list_speech_models` | 列出 Magpie 中配置的全部 TTS 和 STT 模型 ID |
| `list_voices` | 说明如何选择声音（Magpie 会把 `voice` 原样传给上游） |
| `synthesize_speech` | 文本 → 语音，保存到 `generated-audio/`（不覆盖已有文件） |
| `transcribe_audio` | 语音 → 文本，支持本地绝对路径音频或公网 http(s) URL（≤100 MB） |

## 运行要求

- Node.js 18+
- 正在运行的 [Magpie](https://usemagpie.ai) 网关（默认 `http://127.0.0.1:3425`），并已在 **Settings → Models → Speech** 中配置语音模型

## 使用

添加到任意 MCP 客户端。例如 OpenCode：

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

Claude Code / Cursor 等其他客户端：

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

## 配置

所有设置均通过环境变量完成（写在 MCP 服务的 `env` 中）：

| 变量 | 默认值 | 含义 |
|---|---|---|
| `MAGPIE_ADDR` | `http://127.0.0.1:3425` | Magpie 网关地址 |
| `MAGPIE_KEY` | `magpie` | 网关 API 密钥（以 `Authorization: Bearer` 发送） |
| `MAGPIE_AUDIO_OUT` | `<cwd>/generated-audio` | 合成音频的保存目录 |
| `MAGPIE_FFMPEG` | `ffmpeg`（来自 `PATH`） | 用于切分大音频文件的 ffmpeg 可执行文件 |
| `MAGPIE_AUDIO_MAX_UPLOAD_BYTES` | `2621440`（2.5 MB） | 超过该大小的上传文件会触发分片 |
| `MAGPIE_AUDIO_SEGMENT_SECONDS` | 约 70 秒 | 每个转码后 WAV 分片的长度 |
| `MAGPIE_AUDIO_MAX_CHUNKS` | `300` | 单个文件允许的最大分片数 |

通过 MCP Registry 或 Magpie 安装时不会询问网关地址和密钥，默认使用 `MAGPIE_ADDR=http://127.0.0.1:3425` 和 `MAGPIE_KEY=magpie`。如需修改，请在安装后到 MCP 服务器的环境变量中添加 `MAGPIE_ADDR` 和/或 `MAGPIE_KEY`（例如在 Magpie 资源库中打开 `magpie-audio` 的服务器设置，编辑环境变量），保存后重启 OpenCode 或新开会话。手动配置 `npx` 时可直接写入 `env`，示例如下。

自定义网关地址示例：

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

## 转写输入限制

`transcribe_audio` 对本地文件和远程 URL 使用同一套校验：

- **本地路径只接受绝对路径**：例如 `C:\audio\clip.mp3` 或 `/home/me/clip.mp3`。相对路径（如 `audio/a.mp3`）不会按 MCP 服务进程的工作目录解析，而是直接拒绝，避免因启动目录不同而找不到文件或读错同名文件；`~` 也不会展开。
- **远程 URL 只接受公网 `http(s)` 地址**：回环、私网、链路本地/云元数据、CGNAT 等内网地址（包括解析到这些地址的域名）一律拒绝。这样可防止通过 MCP 服务发起 SSRF、探测内网服务，或把仅内网可访问的音频下载后转发给上游模型服务；连接会固定使用校验通过的 DNS 解析结果，防止 DNS 重绑定。
- **输入音频最大 100 MB**：本地文件读取前按文件大小检查；远程下载若有 `Content-Length` 会先预检，没有 `Content-Length` 时也会在流式读取超过 100 MB 时中止。超过 100 MB 直接报错，不会分片。
- **必须是真实受支持的音频**：本地文件同时校验扩展名（mp3/wav/ogg/opus/flac/m4a/mp4/webm/aac/amr/wma）和文件头魔数；远程 URL 不信任服务端 `Content-Type`，按下载内容的文件头识别音频格式。仅把文本等文件改名为 `.mp3` 会被拒绝。
- 下载远程音频时不会携带 `MAGPIE_KEY`；`Authorization` 鉴权头只发送给与 `MAGPIE_ADDR` 同源的 Magpie 网关。

## 大音频文件

网关会拒绝大于约 3 MB 的 multipart 上传。当 `transcribe_audio` 收到大于 `MAGPIE_AUDIO_MAX_UPLOAD_BYTES`（默认 2.5 MB）且不超过 100 MB 上限的文件时，服务会自动：

1. 用 **ffmpeg** 将其转码为 16 kHz 单声道 WAV 分片，每片长度由 `MAGPIE_AUDIO_SEGMENT_SECONDS` 控制（默认约 70 秒，约 2.2 MB）；
2. 通过同一个网关和模型逐片转写；
3. 将结果合并为一份转写文本（`srt` / `vtt` 的时间戳会重新换算）。

如果 ffmpeg 不在 `PATH` 中，请将 `MAGPIE_FFMPEG` 设为完整路径；否则工具会返回明确错误，而不是静默失败。转写完成后会删除临时分片文件。注意：对语音识别而言，WAV 通常比 MP3 更可靠。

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

## 模型可用性

工具定义有意保持通用：描述和枚举中不嵌入任何具体模型 ID。相反，`synthesize_speech` 和 `transcribe_audio` 会在**调用时**检查 `GET /v1/models?kind=speech,transcription`。如果 Magpie 中没有所需类型的模型，工具会立即返回类似 `No speech recognition (STT) models are available in Magpie. transcribe_audio is unavailable...` 的错误——它**不会**读取文件，也不会调用音频接口。

## 模型选择方式

有可用模型时，服务会把你的 `model` **原样传给** Magpie，由网关做最终决定：传入的模型会根据网关模型目录和密钥权限进行校验；如果省略 `model`，Magpie 会使用 Settings → Models → Speech 中的默认模型（或第一个可用模型）。这与 Magpie 内置图像 MCP 的发现和路由方式一致。

## 开发与发布

发布改动从最新的 `main` 新建功能或修复分支完成。合并前先在本地运行检查：

```sh
npm test
npm pack --dry-run
```

分支合并到 `main` 后，在 `main` 的最终提交上创建与 `package.json` 版本一致的带注释 tag 并推送：

```sh
git switch main
git pull --ff-only origin main
git tag -a v1.0.5 -m "release: v1.0.5"
git push origin v1.0.5
```

推送 tag 会触发两个工作流。`.github/workflows/publish.yml` 校验 tag 与 `package.json` 版本一致、tag 提交属于 `origin/main`，然后运行测试、检查包内容，并通过 npm Trusted Publishing（OIDC）带 provenance 发布；`.github/workflows/publish-mcp.yml` 等待 npm 版本可见，校验 `server.json` 后使用 GitHub OIDC 将元数据发布到官方 MCP Registry。整个过程不需要 `NPM_TOKEN` 或 Registry token。在 npmjs.com 为 `ordinarykai/magpie-audio` 和 `publish.yml` 配置可信发布者，环境名留空。同一版本只能发布一次。

## 许可证

MIT
