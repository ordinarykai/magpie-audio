#!/usr/bin/env node
// magpie-audio — a general MCP server for Magpie's audio APIs.
//
// It exposes four tools (TTS + STT) that talk to the local Magpie gateway over
// its public HTTP API, so every speech / transcription model Magpie knows is
// usable without hard-coding a vendor. Modelled after magpie-image:
//   - dynamic model discovery via GET /v1/models?kind=speech,transcription
//   - optional `model` (gateway default when omitted)
//   - gateway key / limits / usage inherited by sending Authorization: Bearer <key>
//   - files saved to generated-audio/ and never overwritten
//
// Zero dependency: speaks MCP over stdio (newline-delimited JSON-RPC 2.0).

import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';

const ADDR = process.env.MAGPIE_ADDR || 'http://127.0.0.1:3425';
const KEY = process.env.MAGPIE_KEY || 'magpie';
const OUT_DIR = process.env.MAGPIE_AUDIO_OUT || path.join(process.cwd(), 'generated-audio');

// Large-file support: the gateway rejects multipart uploads above ~3 MB.
// Keep a safety margin, and transcode chunks to 16 kHz mono WAV (~32 KB/s).
const MAX_UPLOAD_BYTES = Math.max(512 * 1024, Number(process.env.MAGPIE_AUDIO_MAX_UPLOAD_BYTES) || 2621440); // 2.5 MB
const WAV_BYTES_PER_SEC = 16000 * 2;
const SEGMENT_SECONDS = Math.max(15, Math.min(180, Number(process.env.MAGPIE_AUDIO_SEGMENT_SECONDS) || Math.floor((MAX_UPLOAD_BYTES * 0.85) / WAV_BYTES_PER_SEC)));
const MAX_CHUNKS = Math.max(1, Number(process.env.MAGPIE_AUDIO_MAX_CHUNKS) || 300);
const FFMPEG_BIN = process.env.MAGPIE_FFMPEG || 'ffmpeg';

const SERVER_INFO = {
  name: 'magpie-audio',
  title: 'Magpie Audio',
  version: '1.0.0',
};
const PROTOCOL_VERSION = '2025-06-18';

// ---------- HTTP helper ----------

function request(method, urlPath, { json, form, headers = {}, raw = false, timeout = 120000 } = {}) {
  return new Promise((resolve, reject) => {
    let body = null;
    const h = { ...headers };
    if (json !== undefined) {
      body = Buffer.from(JSON.stringify(json), 'utf8');
      h['Content-Type'] = 'application/json';
      h['Content-Length'] = body.length;
    } else if (form) {
      body = form.buffer;
      h['Content-Type'] = form.contentType;
      h['Content-Length'] = body.length;
    }
    h['Authorization'] = `Bearer ${KEY}`;
    h['Accept'] = '*/*';

    const parsed = new URL(urlPath.startsWith('http') ? urlPath : ADDR + urlPath);
    const mod = parsed.protocol === 'https:' ? https : http;
    const req = mod.request(
      parsed,
      { method, headers: h, timeout },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          resolve({ status: res.statusCode, headers: res.headers, buf });
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('request timeout')));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function getJSON(urlPath) {
  const r = await request('GET', urlPath);
  const text = r.buf.toString('utf8');
  let data;
  try { data = JSON.parse(text); } catch { throw new Error(`magpie returned non-JSON (${r.status}): ${text.slice(0, 200)}`); }
  if (r.status < 200 || r.status >= 300) {
    throw new Error(data?.error?.message || `magpie error ${r.status}`);
  }
  return data;
}

// ---------- Model discovery ----------

async function discoverModels() {
  const data = await getJSON('/v1/models?kind=speech,transcription');
  const all = data.data || [];
  return {
    speech: all.filter((m) => m.kind === 'speech'),
    transcription: all.filter((m) => m.kind === 'transcription'),
  };
}

// ---------- File helpers ----------

function uniquePath(dir, base, ext) {
  fs.mkdirSync(dir, { recursive: true });
  const clean = base.replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'audio';
  let p = path.join(dir, `${clean}${ext}`);
  let i = 1;
  while (fs.existsSync(p)) {
    p = path.join(dir, `${clean}-${i}${ext}`);
    i += 1;
  }
  return p;
}

function extForFormat(format) {
  return {
    mp3: '.mp3', opus: '.opus', aac: '.aac', flac: '.flac', wav: '.wav', pcm: '.pcm',
    webm: '.webm', ogg: '.ogg', m4a: '.m4a',
  }[format] || '.audio';
}

function mimeForFormat(format) {
  return {
    mp3: 'audio/mpeg', opus: 'audio/opus', aac: 'audio/aac', flac: 'audio/flac', wav: 'audio/wav',
    pcm: 'audio/pcm', webm: 'audio/webm', ogg: 'audio/ogg', m4a: 'audio/mp4',
  }[format] || 'application/octet-stream';
}

// ---------- Large-file / ffmpeg helpers ----------

function ffmpegAvailable() {
  try {
    const r = spawnSync(FFMPEG_BIN, ['-version'], { encoding: 'utf8', timeout: 10000 });
    return !r.error && r.status === 0;
  } catch { return false; }
}

function runFfmpeg(args) {
  const r = spawnSync(FFMPEG_BIN, args, {
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
    timeout: 10 * 60 * 1000,
  });
  if (r.error) throw r.error;
  if (r.status !== 0) {
    throw new Error((r.stderr || r.stdout || '').trim().slice(-1200) || `ffmpeg exited with ${r.status}`);
  }
}

function formFields(args) {
  const fields = [];
  const boundary = '----magpieaudio' + Math.random().toString(16).slice(2);
  const addField = (name, value) => {
    fields.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`, 'utf8'));
  };
  for (const key of ['model', 'language', 'prompt', 'response_format']) {
    if (args[key] !== undefined && args[key] !== null && args[key] !== '') addField(key, String(args[key]));
  }
  return { fields, boundary };
}

// POST one audio buffer to the gateway. Returns the raw response text.
async function postTranscription(args, fileBuf, fileName, contentType) {
  const { fields, boundary } = formFields(args);
  const safeName = String(fileName).replace(/"/g, '');
  fields.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${safeName}"\r\nContent-Type: ${contentType}\r\n\r\n`, 'utf8'));
  fields.push(fileBuf);
  fields.push(Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'));
  let r;
  try {
    r = await request('POST', '/v1/audio/transcriptions', {
      form: { buffer: Buffer.concat(fields), contentType: `multipart/form-data; boundary=${boundary}` },
    });
  } catch (e) {
    throw new Error(`transcription request failed: ${e.message}`);
  }
  const text = r.buf.toString('utf8');
  if (r.status < 200 || r.status >= 300) {
    throw new Error(`magpie transcription error (${r.status}): ${text.slice(0, 1000)}`);
  }
  return text;
}

function shiftStamp(line, offsetSec) {
  return line.replace(/(\d{2}):(\d{2}):(\d{2})([,.])(\d{3})/g, (_m, h, m, s, sep, ms) => {
    let total = Number(h) * 3600 + Number(m) * 60 + Number(s) + offsetSec;
    const hh = Math.floor(total / 3600); total %= 3600;
    const mm = Math.floor(total / 60);
    const ss = total % 60;
    return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}${sep}${ms}`;
  });
}

function mergeSubtitleChunks(raws, format) {
  const out = [];
  let offset = 0;
  let index = 0;
  for (const raw of raws) {
    for (const block of raw.trim().split(/\n\s*\n/).filter(Boolean)) {
      const lines = block.split(/\r?\n/);
      const ti = lines.findIndex((l) => /\d{2}:\d{2}:\d{2}/.test(l));
      if (ti === -1) continue;
      lines[ti] = shiftStamp(lines[ti], offset);
      if (format === 'srt') { index += 1; lines[0] = String(index); }
      out.push(lines.join('\n'));
    }
    offset += SEGMENT_SECONDS;
  }
  return out.join('\n\n');
}

function mergeChunkResults(raws, format) {
  if (format === 'srt' || format === 'vtt') return mergeSubtitleChunks(raws, format);
  const texts = raws.map((raw) => {
    if (format === 'json' || format === 'verbose_json') {
      try {
        const j = JSON.parse(raw);
        return typeof j.text === 'string' ? j.text : '';
      } catch { return raw.trim(); }
    }
    return raw.trim();
  }).filter(Boolean);
  const joined = texts.join('\n');
  if (format === 'json' || format === 'verbose_json') return JSON.stringify({ text: joined });
  return joined;
}

// ---------- Tool implementations ----------

// Audio operations are only allowed when the gateway actually has a model of
// the right kind. Return an error early — before touching the file or the
// gateway endpoint — when none is configured.
async function requireModels(kind, toolName) {
  let models;
  try {
    const found = await discoverModels();
    models = kind === 'speech' ? found.speech : found.transcription;
  } catch (e) {
    return errorResult(`Could not discover Magpie models: ${e.message}. ${toolName} is unavailable.`);
  }
  if (!models.length) {
    const label = kind === 'speech' ? 'speech synthesis (TTS)' : 'speech recognition (STT)';
    return errorResult(
      `No ${label} models are available in Magpie. ${toolName} is unavailable; ` +
      'configure a model in Magpie Settings → Models → Speech and try again.'
    );
  }
  return null;
}

async function toolListSpeechModels() {
  const { speech, transcription } = await discoverModels();
  const lines = ['Speech synthesis (TTS) models:'];
  for (const m of speech) {
    lines.push(`- ${m.id}${m.magpie_label ? `  (${m.magpie_label})` : ''}`);
  }
  lines.push('', 'Speech recognition (STT) models:');
  for (const m of transcription) {
    lines.push(`- ${m.id}${m.magpie_label ? `  (${m.magpie_label})` : ''}`);
  }
  if (!speech.length && !transcription.length) {
    lines.push('(none configured — set a speech model in Magpie Settings → Models → Speech)');
  }
  return textResult(lines.join('\n') + '\n\nPass any id as `model` to synthesize_speech / transcribe_audio; omit it to use Magpie\'s default.');
}

async function toolListVoices(args) {
  const model = (args.model || '').trim();
  // Magpie's gateway passes `voice` through unchanged and exposes no voice
  // catalog API, so we cannot enumerate vendor voices here. Be explicit.
  let msg =
    'Magpie has no public voice-catalog API: voices are vendor-specific and passed through unchanged. ' +
    'Pass the exact voice id/name your model expects in synthesize_speech\'s `voice` field.\n';
  if (model) msg += `\nRequested model: ${model}\n`;
  msg +=
    '\nCommon OpenAI-compatible voice names: alloy, ash, echo, fable, onyx, nova, shimmer.\n' +
    'Vendor examples: ElevenLabs uses a 20-char voice id; MiniMax uses system voice names or a voice_id; ' +
    'Gemini uses its own prebuilt voices. Check your model vendor for the exact list.\n' +
    'Tip: call list_speech_models to see which models are configured.';
  return textResult(msg);
}

async function toolSynthesizeSpeech(args) {
  const unavailable = await requireModels('speech', 'synthesize_speech');
  if (unavailable) return unavailable;

  const text = typeof args.text === 'string' ? args.text : '';
  if (!text.trim()) return errorResult('synthesize_speech needs `text`.');

  const body = { input: text };
  for (const key of ['model', 'voice', 'speed', 'instructions']) {
    if (args[key] !== undefined && args[key] !== null && args[key] !== '') body[key] = args[key];
  }
  const format = (args.format || 'mp3').trim().toLowerCase();
  body.response_format = format;

  let r;
  try {
    r = await request('POST', '/v1/audio/speech', { json: body });
  } catch (e) {
    return errorResult(`speech request failed: ${e.message}`);
  }
  if (r.status < 200 || r.status >= 300) {
    const msg = r.buf.toString('utf8').slice(0, 1000);
    return errorResult(`magpie speech error (${r.status}): ${msg}`);
  }

  let outPath;
  try {
    if (args.path) {
      outPath = path.resolve(String(args.path));
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      if (fs.existsSync(outPath)) {
        const ext = path.extname(outPath);
        const stem = path.basename(outPath, ext);
        let i = 1;
        let p = outPath;
        while (fs.existsSync(p)) { p = path.join(path.dirname(outPath), `${stem}-${i}${ext}`); i += 1; }
        outPath = p;
      }
    } else {
      outPath = uniquePath(OUT_DIR, 'speech', extForFormat(format));
    }
    fs.writeFileSync(outPath, r.buf);
  } catch (e) {
    return errorResult(`audio came back but could not be saved: ${e.message}`);
  }

  const mime = r.headers['content-type'] || mimeForFormat(format);
  const content = [
    { type: 'text', text: `Synthesized ${r.buf.length} bytes of ${mime} with model ${body.model || '(Magpie default)'}, voice ${body.voice || '(default)'}, format ${format}.\nSaved to: ${outPath}\n` },
  ];
  // Inline small audio for agents that can consume it.
  if (r.buf.length <= 5 * 1024 * 1024) {
    content.push({ type: 'resource', resource: { uri: `file://${outPath}`, mimeType: mime, blob: r.buf.toString('base64') } });
  }
  return { content, isError: false };
}

async function toolTranscribeAudio(args) {
  const unavailable = await requireModels('transcription', 'transcribe_audio');
  if (unavailable) return unavailable;

  let filePath = typeof args.file === 'string' ? args.file.trim() : '';
  if (!filePath) return errorResult('transcribe_audio needs `file` (a local path or an http(s) URL).');

  let fileBuf, fileName, contentType;
  if (/^https?:\/\//i.test(filePath)) {
    const r = await request('GET', filePath, { raw: true });
    if (r.status < 200 || r.status >= 300) return errorResult(`could not download audio URL (${r.status})`);
    fileBuf = r.buf;
    fileName = path.basename(new URL(filePath).pathname) || 'audio';
    contentType = r.headers['content-type'] || 'application/octet-stream';
  } else {
    let p = filePath.startsWith('~') ? path.join(process.env.USERPROFILE || '', filePath.slice(1)) : path.resolve(filePath);
    try {
      fileBuf = fs.readFileSync(p);
    } catch (e) {
      return errorResult(`could not read file ${p}: ${e.message}`);
    }
    fileName = path.basename(p);
    contentType = mimeFromExt(path.extname(p));
  }

  const sizeMB = (fileBuf.length / 1024 / 1024).toFixed(1);

  // Small enough: send as-is (original behaviour).
  if (fileBuf.length <= MAX_UPLOAD_BYTES) {
    try {
      return textResult(await postTranscription(args, fileBuf, fileName, contentType));
    } catch (e) {
      return errorResult(e.message);
    }
  }

  // Large file: transcode + split into WAV chunks, transcribe each, then join.
  if (!ffmpegAvailable()) {
    return errorResult(
      `audio file is ${sizeMB} MB, above the gateway's ~3 MB upload limit. ` +
      `Set MAGPIE_FFMPEG to an ffmpeg executable (or add ffmpeg to PATH) to enable automatic chunking.`
    );
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'magpie-audio-'));
  try {
    const inputPath = path.join(tmpDir, `input${path.extname(fileName) || '.audio'}`);
    fs.writeFileSync(inputPath, fileBuf);
    const pattern = path.join(tmpDir, 'chunk_%04d.wav');
    try {
      runFfmpeg([
        '-hide_banner', '-loglevel', 'error', '-y', '-i', inputPath,
        '-f', 'segment', '-segment_time', String(SEGMENT_SECONDS), '-reset_timestamps', '1',
        '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', pattern,
      ]);
    } catch (e) {
      return errorResult(`ffmpeg could not split the audio: ${e.message}`);
    }

    const chunks = fs.readdirSync(tmpDir).filter((n) => /^chunk_\d+\.wav$/.test(n)).sort();
    if (!chunks.length) return errorResult('ffmpeg produced no audio chunks; nothing to transcribe.');
    if (chunks.length > MAX_CHUNKS) {
      return errorResult(`audio needs ${chunks.length} chunks (limit ${MAX_CHUNKS}). Use a shorter file or raise MAGPIE_AUDIO_MAX_CHUNKS.`);
    }

    const format = typeof args.response_format === 'string' ? args.response_format : 'json';
    const raws = [];
    for (const name of chunks) {
      const buf = fs.readFileSync(path.join(tmpDir, name));
      raws.push(await postTranscription(args, buf, name, 'audio/wav'));
    }
    const note = `Transcribed ${chunks.length} chunks (${SEGMENT_SECONDS}s each, 16 kHz mono WAV) from a ${sizeMB} MB file.\n\n`;
    return textResult(note + mergeChunkResults(raws, format));
  } catch (e) {
    return errorResult(`large-file transcription failed: ${e.message}`);
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

function mimeFromExt(ext) {
  return {
    '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.opus': 'audio/opus',
    '.flac': 'audio/flac', '.m4a': 'audio/mp4', '.mp4': 'audio/mp4', '.webm': 'audio/webm',
    '.aac': 'audio/aac',
  }[ext.toLowerCase()] || 'application/octet-stream';
}

// ---------- MCP plumbing ----------

function textResult(text) {
  return { content: [{ type: 'text', text }], isError: false };
}
function errorResult(text) {
  return { content: [{ type: 'text', text }], isError: true };
}

const TOOLS = [
  {
    name: 'list_speech_models',
    title: 'List speech models',
    description:
      'List all speech synthesis (TTS) and speech recognition (STT) models configured in Magpie. ' +
      'Use an id as the `model` argument of synthesize_speech / transcribe_audio. Omit `model` there to use Magpie\'s default.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: 'list_voices',
    title: 'List voices',
    description:
      'Explain how to pick a voice for a speech model. Magpie has no voice-catalog API: voices are vendor-specific ' +
      'and passed through unchanged by `voice`. Optionally pass `model` to focus the guidance.',
    inputSchema: {
      type: 'object',
      properties: { model: { type: 'string', description: 'Model id to give voice guidance for (from list_speech_models).' } },
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: 'synthesize_speech',
    title: 'Synthesize speech',
    description:
      'Turn text into speech using a Magpie TTS model. The audio is saved to generated-audio/ ' +
      '(or `path`) and never overwrites an existing file. Requires at least one TTS model in Magpie; ' +
      'if none is configured the tool returns an error instead of calling the gateway.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'The text to speak (required).' },
        model: { type: 'string', description: 'Speech model id, e.g. provider/model. Default: Magpie\'s configured TTS model.' },
        voice: { type: 'string', description: 'Voice id/name for the model. Vendor-specific; passed through unchanged.' },
        format: { type: 'string', enum: ['mp3', 'opus', 'aac', 'flac', 'wav', 'pcm'], description: 'Output format (default mp3). Only formats the model supports will work.' },
        speed: { type: 'number', minimum: 0.25, maximum: 4, description: 'Speaking speed (model permitting).' },
        instructions: { type: 'string', description: 'Style instructions for models that support them (e.g. gpt-4o-mini-tts).' },
        path: { type: 'string', description: 'Where to save the audio file. Default: generated-audio/ in the working directory.' },
      },
      required: ['text'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  {
    name: 'transcribe_audio',
    title: 'Transcribe audio',
    description:
      'Transcribe speech to text using a Magpie STT model. `file` is a local path or http(s) URL. ' +
      'Requires at least one STT model in Magpie; if none is configured the tool returns an error ' +
      'instead of calling the gateway. Files above the upload limit are split into chunks automatically.',
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string', description: 'Local audio file path or http(s) URL to transcribe (required).' },
        model: { type: 'string', description: 'Transcription model id, e.g. provider/model. Default: Magpie\'s configured STT model.' },
        language: { type: 'string', description: 'Language hint (e.g. zh, en). Model permitting.' },
        prompt: { type: 'string', description: 'Optional text to guide the transcription.' },
        response_format: { type: 'string', enum: ['json', 'text', 'verbose_json', 'srt', 'vtt'], description: 'Result format (default json; some vendors refuse srt/vtt).' },
      },
      required: ['file'],
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
];

async function handle(method, params) {
  switch (method) {
    case 'initialize':
      return {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions:
          'Use list_speech_models to find TTS/STT model ids, synthesize_speech to make audio, and transcribe_audio to read audio. ' +
          'All calls route through the local Magpie gateway (models, keys and limits are handled there).',
      };
    case 'ping':
      return {};
    case 'tools/list': {
      // Tool definitions stay generic: no model ids are embedded in the
      // description or enum. Availability is checked at call time instead.
      return { tools: TOOLS };
    }
    case 'tools/call': {
      const name = params?.name;
      const args = params?.arguments || {};
      switch (name) {
        case 'list_speech_models': return await toolListSpeechModels();
        case 'list_voices': return await toolListVoices(args);
        case 'synthesize_speech': return await toolSynthesizeSpeech(args);
        case 'transcribe_audio': return await toolTranscribeAudio(args);
        default: return errorResult(`unknown tool ${name}`);
      }
    }
    default:
      throw Object.assign(new Error(`Method not found: ${method}`), { code: -32601 });
  }
}

// ---------- stdio transport ----------

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    void processLine(line);
  }
});

async function processLine(line) {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;
  try {
    const result = await handle(method, params);
    if (!isNotification) send({ jsonrpc: '2.0', id, result });
  } catch (e) {
    if (!isNotification) {
      send({ jsonrpc: '2.0', id, error: { code: e.code || -32603, message: e.message || String(e) } });
    }
  }
}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

// Ignore unhandled rejections so one failed tool call cannot kill the server.
process.on('unhandledRejection', () => {});
