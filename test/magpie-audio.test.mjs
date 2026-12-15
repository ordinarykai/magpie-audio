import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const binPath = path.join(repoRoot, 'bin', 'magpie-audio.mjs');

function startGateway(handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      requests.push({ method: req.method, url: req.url, headers: req.headers, body });
      handler(req, res, body);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolve({
        url: `http://127.0.0.1:${address.port}`,
        requests,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

function startServer(env) {
  const child = spawn(process.execPath, [binPath], {
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let buffer = '';
  let nextId = 1;
  let stderr = '';
  const pending = new Map();

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      const message = JSON.parse(line);
      const waiter = pending.get(message.id);
      if (!waiter) continue;
      pending.delete(message.id);
      clearTimeout(waiter.timer);
      if (message.error) waiter.reject(new Error(message.error.message));
      else waiter.resolve(message.result);
    }
  });

  return {
    request(method, params) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`Timed out waiting for ${method}; stderr: ${stderr}`));
        }, 5000);
        pending.set(id, { resolve, reject, timer });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
    },
    notify(method, params) {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
    },
    async close() {
      for (const waiter of pending.values()) clearTimeout(waiter.timer);
      pending.clear();
      child.stdin.end();
      if (child.exitCode === null) {
        await new Promise((resolve) => {
          const timer = setTimeout(() => {
            child.kill();
            resolve();
          }, 1000);
          child.once('exit', () => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
    },
  };
}

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'magpie-audio-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('lists tools and proxies speech synthesis through the Magpie gateway', async (t) => {
  const outDir = tempDir(t);
  const gateway = await startGateway((req, res, body) => {
    if (req.method === 'GET' && req.url === '/v1/models?kind=speech,transcription') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        data: [
          { id: 'acme/tts-1', kind: 'speech', magpie_label: 'Test TTS' },
          { id: 'acme/stt-1', kind: 'transcription' },
        ],
      }));
      return;
    }
    if (req.method === 'POST' && req.url === '/v1/audio/speech') {
      const payload = JSON.parse(body.toString('utf8'));
      assert.equal(payload.input, 'hello from the test');
      assert.equal(payload.model, 'acme/tts-1');
      assert.equal(payload.voice, 'alloy');
      assert.equal(payload.response_format, 'mp3');
      res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
      res.end(Buffer.from('ID3-test-audio'));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'not found' } }));
  });
  t.after(() => gateway.close());

  const server = startServer({
    MAGPIE_ADDR: gateway.url,
    MAGPIE_KEY: 'test-key',
    MAGPIE_AUDIO_OUT: outDir,
  });
  t.after(() => server.close());

  const initialized = await server.request('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'magpie-audio-test', version: '1.0.0' },
  });
  assert.equal(initialized.serverInfo.name, 'magpie-audio');
  assert.equal(initialized.capabilities.tools.listChanged, false);
  server.notify('notifications/initialized');

  const listed = await server.request('tools/list');
  assert.deepEqual(
    listed.tools.map((tool) => tool.name).sort(),
    ['list_speech_models', 'list_voices', 'synthesize_speech', 'transcribe_audio'],
  );
  const synthTool = listed.tools.find((tool) => tool.name === 'synthesize_speech');
  const transcribeTool = listed.tools.find((tool) => tool.name === 'transcribe_audio');
  assert.deepEqual(synthTool.inputSchema.required, ['text']);
  assert.deepEqual(transcribeTool.inputSchema.required, ['file']);
  assert.match(initialized.instructions, /absolute local audio file path/i);
  assert.match(initialized.instructions, /100 MB/);
  assert.match(transcribeTool.description, /absolute local audio path/i);
  assert.match(transcribeTool.description, /100 MB/);
  assert.match(transcribeTool.inputSchema.properties.file.description, /Absolute local audio file path/);

  const models = await server.request('tools/call', { name: 'list_speech_models', arguments: {} });
  assert.equal(models.isError, false);
  assert.match(models.content[0].text, /acme\/tts-1/);
  assert.match(models.content[0].text, /acme\/stt-1/);

  const outputPath = path.join(outDir, 'speech.mp3');
  const synthesized = await server.request('tools/call', {
    name: 'synthesize_speech',
    arguments: {
      text: 'hello from the test',
      model: 'acme/tts-1',
      voice: 'alloy',
      format: 'mp3',
      path: outputPath,
    },
  });
  assert.equal(synthesized.isError, false);
  assert.match(synthesized.content[0].text, /Synthesized 14 bytes/);
  assert.ok(synthesized.content[0].text.includes(outputPath));
  assert.equal(synthesized.content[1].resource.blob, Buffer.from('ID3-test-audio').toString('base64'));
  assert.deepEqual(fs.readFileSync(outputPath), Buffer.from('ID3-test-audio'));
  assert.equal(gateway.requests[0].headers.authorization, 'Bearer test-key');
  assert.equal(gateway.requests.filter((entry) => entry.url === '/v1/audio/speech').length, 1);
});

test('fails fast without calling the speech endpoint when no TTS model is configured', async (t) => {
  const gateway = await startGateway((req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models?kind=speech,transcription') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'acme/stt-1', kind: 'transcription' }] }));
      return;
    }
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'unexpected request' } }));
  });
  t.after(() => gateway.close());

  const server = startServer({ MAGPIE_ADDR: gateway.url, MAGPIE_AUDIO_OUT: tempDir(t) });
  t.after(() => server.close());

  const result = await server.request('tools/call', {
    name: 'synthesize_speech',
    arguments: { text: 'should not be sent' },
  });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /No speech synthesis \(TTS\) models are available/);
  assert.match(result.content[0].text, /synthesize_speech is unavailable/);
  assert.equal(gateway.requests.some((entry) => entry.url === '/v1/audio/speech'), false);
});

function startTranscriptionGateway() {
  return startGateway((req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models?kind=speech,transcription') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'acme/stt-1', kind: 'transcription' }] }));
      return;
    }
    if (req.method === 'POST' && req.url === '/v1/audio/transcriptions') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ text: 'recognized speech' }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'not found' } }));
  });
}

async function transcribeWith(server, file) {
  return server.request('tools/call', {
    name: 'transcribe_audio',
    arguments: { file, response_format: 'text' },
  });
}

test('transcribe_audio accepts absolute local audio and sends auth only to the gateway', async (t) => {
  const outDir = tempDir(t);
  const audioPath = path.join(outDir, 'clip.mp3');
  fs.writeFileSync(audioPath, Buffer.from('ID3-test-audio'));
  const gateway = await startTranscriptionGateway();
  t.after(() => gateway.close());
  const server = startServer({ MAGPIE_ADDR: gateway.url, MAGPIE_KEY: 'test-key', MAGPIE_AUDIO_OUT: outDir });
  t.after(() => server.close());

  const result = await transcribeWith(server, audioPath);
  assert.equal(result.isError, false);
  assert.match(result.content[0].text, /recognized speech/);
  const uploads = gateway.requests.filter((entry) => entry.url === '/v1/audio/transcriptions');
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].headers.authorization, 'Bearer test-key');
  assert.match(uploads[0].body.toString('utf8'), /filename="clip\.mp3"/);
  assert.match(uploads[0].body.toString('utf8'), /Content-Type: audio\/mpeg/);
});

test('transcribe_audio rejects relative local paths and ~ paths without reading files', async (t) => {
  const gateway = await startTranscriptionGateway();
  t.after(() => gateway.close());
  const server = startServer({ MAGPIE_ADDR: gateway.url, MAGPIE_AUDIO_OUT: tempDir(t) });
  t.after(() => server.close());

  for (const file of ['audio/a.mp3', './clip.wav', '~/.ssh/id_rsa']) {
    const result = await transcribeWith(server, file);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /must be an absolute local path/i);
  }
  assert.equal(gateway.requests.some((entry) => entry.url === '/v1/audio/transcriptions'), false);
});

test('transcribe_audio rejects private, loopback and metadata URLs before connecting', async (t) => {
  const gateway = await startTranscriptionGateway();
  t.after(() => gateway.close());
  const server = startServer({ MAGPIE_ADDR: gateway.url, MAGPIE_AUDIO_OUT: tempDir(t) });
  t.after(() => server.close());

  const hits = [];
  const audioHost = http.createServer((req, res) => {
    hits.push(req);
    res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
    res.end(Buffer.from('ID3-test-audio'));
  });
  await new Promise((resolve) => audioHost.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => audioHost.close(resolve)));
  const port = audioHost.address().port;

  const blocked = [
    `http://127.0.0.1:${port}/audio.mp3`,
    `http://localhost:${port}/audio.mp3`,
    `http://[::1]:${port}/audio.mp3`,
    'http://169.254.169.254/latest/meta-data/',
    'http://10.0.0.1/audio.mp3',
    'http://192.168.1.10/audio.mp3',
    'http://[::ffff:127.0.0.1]/audio.mp3',
    'file:///etc/passwd',
  ];
  for (const file of blocked) {
    const result = await transcribeWith(server, file);
    assert.equal(result.isError, true, `${file} should be rejected`);
    assert.match(result.content[0].text, /private, loopback or internal network|only http\(s\) audio URLs|must be an absolute local path/);
  }
  assert.equal(hits.length, 0);
  assert.equal(gateway.requests.some((entry) => entry.url === '/v1/audio/transcriptions'), false);
});

test('transcribe_audio rejects non-audio local files and inputs over 100 MB', async (t) => {
  const outDir = tempDir(t);
  const gateway = await startTranscriptionGateway();
  t.after(() => gateway.close());
  const server = startServer({ MAGPIE_ADDR: gateway.url, MAGPIE_AUDIO_OUT: outDir });
  t.after(() => server.close());

  const fakeMp3 = path.join(outDir, 'fake.mp3');
  fs.writeFileSync(fakeMp3, 'this is plain text, not audio');
  const fake = await transcribeWith(server, fakeMp3);
  assert.equal(fake.isError, true);
  assert.match(fake.content[0].text, /not a supported audio file/i);

  const wrongExt = path.join(outDir, 'clip.txt');
  fs.writeFileSync(wrongExt, Buffer.from('ID3-test-audio'));
  const extResult = await transcribeWith(server, wrongExt);
  assert.equal(extResult.isError, true);
  assert.match(extResult.content[0].text, /unsupported audio file extension/i);

  const huge = path.join(outDir, 'huge.mp3');
  const fd = fs.openSync(huge, 'w');
  try {
    fs.ftruncateSync(fd, 100 * 1024 * 1024 + 1);
  } finally {
    fs.closeSync(fd);
  }
  const oversized = await transcribeWith(server, huge);
  assert.equal(oversized.isError, true);
  assert.match(oversized.content[0].text, /exceeding the 100 MB limit/i);

  assert.equal(gateway.requests.some((entry) => entry.url === '/v1/audio/transcriptions'), false);
});
