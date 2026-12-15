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
import net from 'node:net';
import { lookup as dnsLookup } from 'node:dns';
import { spawnSync } from 'node:child_process';

const ADDR = process.env.MAGPIE_ADDR || 'http://127.0.0.1:3425';
const KEY = process.env.MAGPIE_KEY || 'magpie';
const OUT_DIR = process.env.MAGPIE_AUDIO_OUT || path.join(process.cwd(), 'generated-audio');

// Hard limit for every transcription input, local or remote. Remote downloads
// are checked against Content-Length first (when present) and are also capped
// while streaming; local files are checked with stat() before being read.
const MAX_AUDIO_BYTES = 100 * 1024 * 1024; // 100 MB
const MAX_AUDIO_LABEL = '100 MB';

const AUDIO_EXTENSIONS = new Map([
  ['.mp3', 'audio/mpeg'],
  ['.wav', 'audio/wav'],
  ['.ogg', 'audio/ogg'],
  ['.opus', 'audio/ogg'],
  ['.flac', 'audio/flac'],
  ['.m4a', 'audio/mp4'],
  ['.mp4', 'audio/mp4'],
  ['.webm', 'audio/webm'],
  ['.aac', 'audio/aac'],
  ['.amr', 'audio/amr'],
  ['.wma', 'audio/x-ms-wma'],
]);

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

// ---------- HTTP helpers ----------

const GATEWAY_ORIGIN = (() => {
  try { return new URL(ADDR).origin; } catch { return null; }
})();

function isGatewayOrigin(url) {
  return GATEWAY_ORIGIN !== null && url.origin === GATEWAY_ORIGIN;
}

// Gateway API calls only. The Authorization header is attached only when the
// target has the same origin as MAGPIE_ADDR, so an absolute URL can never
// receive the gateway key by accident.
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
    const parsed = new URL(urlPath.startsWith('http') ? urlPath : ADDR + urlPath);
    if (isGatewayOrigin(parsed)) {
      h['Authorization'] = `Bearer ${KEY}`;
    }
    h['Accept'] = '*/*';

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

// ---------- Public-URL validation (SSRF guard) ----------

const BLOCKED_ADDRESSES = new net.BlockList();
for (const [subnet, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) {
  BLOCKED_ADDRESSES.addSubnet(subnet, prefix, 'ipv4');
}
for (const [subnet, prefix] of [
  ['::', 128], ['::1', 128], ['::', 96], ['64:ff9b::', 96], ['64:ff9b:1::', 48],
  ['100::', 64], ['2001:db8::', 32], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8],
]) {
  BLOCKED_ADDRESSES.addSubnet(subnet, prefix, 'ipv6');
}

// Expand an IPv6 literal into eight 16-bit words, handling :: compression and
// a trailing dotted IPv4 part. Returns null when the address cannot be parsed.
function ipv6Words(address) {
  let s = String(address).toLowerCase();
  const zone = s.indexOf('%');
  if (zone !== -1) s = s.slice(0, zone);
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1);
  let v4 = null;
  const lastColon = s.lastIndexOf(':');
  if (lastColon !== -1) {
    const tail = s.slice(lastColon + 1);
    if (tail.includes('.')) {
      if (net.isIP(tail) !== 4) return null;
      const octets = tail.split('.').map(Number);
      v4 = [(octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]];
      s = s.slice(0, lastColon + 1) + '0:0';
    }
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  if (v4) {
    const holder = halves.length === 2 ? right : left;
    holder.splice(holder.length - 2, 2, v4[0].toString(16), v4[1].toString(16));
  }
  const missing = 8 - left.length - right.length;
  if (halves.length === 1 && missing !== 0) return null;
  if (missing < 0) return null;
  const parts = [...left, ...Array(missing).fill('0'), ...right];
  if (parts.length !== 8) return null;
  const words = [];
  for (const part of parts) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    words.push(parseInt(part, 16));
  }
  return words;
}

// True for loopback, private, link-local/cloud-metadata, CGNAT, multicast,
// documentation and other non-public ranges, including IPv4-mapped IPv6.
function isBlockedAddress(address, family) {
  let addr = String(address).trim();
  if (addr.startsWith('[') && addr.endsWith(']')) addr = addr.slice(1, -1);
  if (family === 4) return BLOCKED_ADDRESSES.check(addr, 'ipv4');
  if (family !== 6) return true;
  const words = ipv6Words(addr);
  if (!words) return true;
  const normalized = words.map((word) => word.toString(16)).join(':');
  if (BLOCKED_ADDRESSES.check(normalized, 'ipv6')) return true;
  if (words[0] === 0 && words[1] === 0 && words[2] === 0 && words[3] === 0 && words[4] === 0 &&
      (words[5] === 0xffff || words[5] === 0)) {
    const v4 = `${(words[6] >> 8) & 255}.${words[6] & 255}.${(words[7] >> 8) & 255}.${words[7] & 255}`;
    if (BLOCKED_ADDRESSES.check(v4, 'ipv4')) return true;
  }
  return false;
}

function blockedAudioUrlError(hostname) {
  return new Error(
    `refusing to download audio from a private, loopback or internal network address (${hostname}). ` +
    'transcribe_audio only accepts public http(s) URLs; this prevents server-side request forgery, ' +
    'internal network probing, and sending internal audio to upstream model providers. ' +
    'Download the audio locally and pass an absolute file path instead.'
  );
}

function lookupHost(hostname) {
  return new Promise((resolve, reject) => {
    dnsLookup(hostname, { all: true, verbatim: true }, (err, addresses) => {
      if (err) return reject(new Error(`could not resolve audio URL host ${hostname}: ${err.message}`));
      resolve(addresses || []);
    });
  });
}

// Validate the URL and every resolved address before any connection is made.
async function resolvePublicAudioUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error('invalid audio URL'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('only http(s) audio URLs are supported');
  }
  if (url.username || url.password) {
    throw new Error('audio URL must not contain embedded credentials');
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!hostname || hostname.includes('%')) throw new Error('invalid audio URL host');
  if (hostname === 'localhost' || hostname.endsWith('.localhost')) throw blockedAudioUrlError(hostname);

  const literalFamily = net.isIP(hostname);
  let addresses;
  if (literalFamily) {
    if (isBlockedAddress(hostname, literalFamily)) throw blockedAudioUrlError(hostname);
    addresses = [{ address: hostname, family: literalFamily }];
  } else {
    addresses = await lookupHost(hostname);
    if (!addresses.length) throw new Error(`could not resolve audio URL host ${hostname}`);
    if (addresses.some((entry) => isBlockedAddress(entry.address, entry.family))) {
      throw blockedAudioUrlError(hostname);
    }
  }
  return { url, address: addresses[0].address, family: addresses[0].family };
}

// Pin the connection to the already validated address so DNS rebinding cannot
// swap in a private address between validation and connect.
function createPinnedLookup(address, family) {
  return (_hostname, options, callback) => {
    let opts = options;
    let cb = callback;
    if (typeof opts === 'function') { cb = opts; opts = {}; }
    if (typeof opts === 'number') opts = { family: opts };
    if (opts && opts.all) return cb(null, [{ address, family }]);
    return cb(null, address, family);
  };
}

function mbText(bytes) {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

// Download a remote audio URL with no Authorization header, no redirects,
// Content-Length pre-check (when present) and a hard streaming cap.
async function downloadRemoteAudio(urlString) {
  const { url, address, family } = await resolvePublicAudioUrl(urlString);
  return new Promise((resolve, reject) => {
    let settled = false;
    let req;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      try { req?.destroy(); } catch { /* ignore */ }
      reject(err);
    };
    const mod = url.protocol === 'https:' ? https : http;
    req = mod.request(
      url,
      {
        method: 'GET',
        headers: { Accept: '*/*' },
        timeout: 120000,
        lookup: createPinnedLookup(address, family),
      },
      (res) => {
        const status = res.statusCode || 0;
        if (status < 200 || status >= 300) {
          res.resume();
          fail(new Error(`could not download audio URL (${status})`));
          return;
        }
        const lengthHeader = res.headers['content-length'];
        let expected = null;
        if (lengthHeader !== undefined) {
          const raw = Array.isArray(lengthHeader) ? lengthHeader.join(',') : String(lengthHeader).trim();
          if (!/^\d+$/.test(raw)) {
            res.resume();
            fail(new Error('remote audio has an invalid Content-Length header'));
            return;
          }
          expected = Number(raw);
          if (!Number.isSafeInteger(expected)) {
            res.resume();
            fail(new Error('remote audio has an invalid Content-Length header'));
            return;
          }
          if (expected > MAX_AUDIO_BYTES) {
            res.resume();
            fail(new Error(`remote audio is ${mbText(expected)}, exceeding the ${MAX_AUDIO_LABEL} limit supported by transcribe_audio`));
            return;
          }
        }
        const chunks = [];
        let total = 0;
        res.on('data', (chunk) => {
          if (settled) return;
          total += chunk.length;
          if (total > MAX_AUDIO_BYTES) {
            fail(new Error(`remote audio exceeds the ${MAX_AUDIO_LABEL} limit supported by transcribe_audio`));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          if (settled) return;
          if (expected !== null && total !== expected) {
            fail(new Error('remote audio ended before the declared Content-Length'));
            return;
          }
          settled = true;
          resolve({
            buffer: Buffer.concat(chunks),
            fileName: path.basename(url.pathname) || 'audio',
          });
        });
        res.on('aborted', () => fail(new Error('remote audio download was aborted')));
        res.on('error', fail);
      }
    );
    req.on('timeout', () => fail(new Error('remote audio download timed out')));
    req.on('error', (err) => fail(new Error(`could not download audio URL: ${err.message}`)));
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

const MIME_FOR_DETECTED_AUDIO = {
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  flac: 'audio/flac',
  mp4: 'audio/mp4',
  webm: 'audio/webm',
  aac: 'audio/aac',
  amr: 'audio/amr',
  wma: 'audio/x-ms-wma',
};

const ASF_MAGIC = Buffer.from([
  0x30, 0x26, 0xb2, 0x75, 0x8e, 0x66, 0xcf, 0x11,
  0xa6, 0xd9, 0x00, 0xaa, 0x00, 0x62, 0xce, 0x6c,
]);

function asciiAt(buf, offset, text) {
  if (buf.length < offset + text.length) return false;
  for (let i = 0; i < text.length; i += 1) {
    if (buf[offset + i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

// Lightweight magic-byte check. An extension or an upstream Content-Type can
// be forged or missing, so the actual bytes must identify an audio container.
function sniffAudioFormat(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 2) return null;
  if (buf.length >= 12 && asciiAt(buf, 0, 'RIFF') && asciiAt(buf, 8, 'WAVE')) return 'wav';
  if (asciiAt(buf, 0, 'OggS')) return 'ogg';
  if (asciiAt(buf, 0, 'fLaC')) return 'flac';
  if (buf.length >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return 'webm';
  if (buf.length >= 12 && asciiAt(buf, 4, 'ftyp')) return 'mp4';
  if (asciiAt(buf, 0, '#!AMR')) return 'amr';
  if (buf.length >= 16 && buf.subarray(0, 16).equals(ASF_MAGIC)) return 'wma';
  if (asciiAt(buf, 0, 'ID3')) return 'mp3';
  if (buf[0] === 0xff) {
    const version = (buf[1] >> 3) & 0x03;
    const layer = (buf[1] >> 1) & 0x03;
    if ((buf[1] & 0xe0) === 0xe0 && version !== 0x01 && layer !== 0x00) {
      if (buf.length < 3) return 'mp3';
      const bitrate = (buf[2] >> 4) & 0x0f;
      const sampleRate = (buf[2] >> 2) & 0x03;
      if (bitrate !== 0 && bitrate !== 15 && sampleRate !== 3) return 'mp3';
    }
    // ADTS AAC: 12-bit syncword 0xFFF followed by layer bits 00.
    if ((buf[1] & 0xf6) === 0xf0) return 'aac';
  }
  return null;
}

function unsupportedAudioError(fileName) {
  return errorResult(
    `${fileName} is not a supported audio file: its content does not match a recognized audio format. ` +
    'Supported formats: mp3, wav, ogg/opus, flac, m4a/mp4, webm, aac, amr, wma.'
  );
}

async function toolTranscribeAudio(args) {
  const unavailable = await requireModels('transcription', 'transcribe_audio');
  if (unavailable) return unavailable;

  const filePath = typeof args.file === 'string' ? args.file.trim() : '';
  if (!filePath) {
    return errorResult('transcribe_audio needs `file` (an absolute local audio path or a public http(s) URL).');
  }

  let fileBuf, fileName;
  if (/^https?:\/\//i.test(filePath)) {
    let downloaded;
    try {
      downloaded = await downloadRemoteAudio(filePath);
    } catch (e) {
      return errorResult(e.message);
    }
    fileBuf = downloaded.buffer;
    fileName = downloaded.fileName;
  } else {
    if (!path.isAbsolute(filePath)) {
      return errorResult(
        '`file` must be an absolute local path (for example C:\\audio\\clip.mp3 or /home/me/clip.mp3) ' +
        'or a public http(s) URL. Relative paths are not resolved against the server process working directory and are rejected.'
      );
    }
    const ext = path.extname(filePath).toLowerCase();
    if (!AUDIO_EXTENSIONS.has(ext)) {
      return errorResult(
        `unsupported audio file extension "${ext || '(none)'}"; supported extensions: ${[...AUDIO_EXTENSIONS.keys()].join(', ')}.`
      );
    }
    let info;
    try {
      info = fs.statSync(filePath);
    } catch (e) {
      return errorResult(`could not read file ${filePath}: ${e.message}`);
    }
    if (!info.isFile()) {
      return errorResult(`could not read file ${filePath}: not a regular file.`);
    }
    if (info.size > MAX_AUDIO_BYTES) {
      return errorResult(
        `audio file is ${mbText(info.size)}, exceeding the ${MAX_AUDIO_LABEL} limit supported by transcribe_audio.`
      );
    }
    try {
      fileBuf = fs.readFileSync(filePath);
    } catch (e) {
      return errorResult(`could not read file ${filePath}: ${e.message}`);
    }
    fileName = path.basename(filePath);
  }

  if (fileBuf.length > MAX_AUDIO_BYTES) {
    return errorResult(`audio input exceeds the ${MAX_AUDIO_LABEL} limit supported by transcribe_audio.`);
  }
  const detected = sniffAudioFormat(fileBuf);
  if (!detected) return unsupportedAudioError(fileName);
  const contentType = MIME_FOR_DETECTED_AUDIO[detected];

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
      'Transcribe speech to text using a Magpie STT model. `file` must be an absolute local audio path ' +
      '(relative paths are rejected) or a public http(s) URL; loopback, private, link-local and other ' +
      'internal-network URLs are rejected. Audio input is limited to 100 MB and must be a real supported ' +
      'audio file (verified by content, not just extension). Requires at least one STT model in Magpie; ' +
      'if none is configured the tool returns an error instead of calling the gateway. Files above the ' +
      'upload limit are split into chunks automatically.',
    inputSchema: {
      type: 'object',
      properties: {
        file: {
          type: 'string',
          description:
            'Absolute local audio file path (e.g. C:\\audio\\clip.mp3 or /home/me/clip.mp3) or a public http(s) URL (required). ' +
            'Relative paths, private/internal/loopback network URLs, non-audio files, and inputs over 100 MB are rejected.',
        },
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
          'transcribe_audio accepts an absolute local audio file path or a public http(s) URL only: relative paths, ' +
          'loopback/private/internal network URLs, non-audio files, and inputs over 100 MB are rejected. ' +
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
