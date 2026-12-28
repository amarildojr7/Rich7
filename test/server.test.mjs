import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 43177;
const base = `http://127.0.0.1:${PORT}`;
let child;

before(async () => {
  child = spawn('node', ['server.mjs'], {
    cwd: root,
    env: { ...process.env, PORT: String(PORT), RICH7_USER: 'antonio', RICH7_PASSWORD: 'senha-de-teste' },
    stdio: 'ignore',
  });
  for (let i = 0; i < 50; i += 1) {
    try {
      const res = await fetch(`${base}/healthz`);
      if (res.ok) return;
    } catch { /* ainda subindo */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('servidor não subiu');
});

after(() => child?.kill());

const auth = { authorization: `Basic ${Buffer.from('antonio:senha-de-teste').toString('base64')}` };

test('sem login retorna 401', async () => {
  const res = await fetch(`${base}/`);
  assert.equal(res.status, 401);
  assert.match(res.headers.get('www-authenticate') ?? '', /Basic/);
});

test('senha errada retorna 401', async () => {
  const res = await fetch(`${base}/`, {
    headers: { authorization: `Basic ${Buffer.from('antonio:errada').toString('base64')}` },
  });
  assert.equal(res.status, 401);
});

test('com login serve o Rich7 com banner de simulador', async () => {
  const res = await fetch(`${base}/`, { headers: auth });
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /Rich7/);
  assert.match(html, /SIMULADOR • CONTA REAL DESCONECTADA/);
  assert.match(res.headers.get('content-security-policy') ?? '', /wss:\/\/api\.derivws\.com/);
});

test('manifest e ícones são servidos', async () => {
  const manifest = await (await fetch(`${base}/manifest.webmanifest`, { headers: auth })).json();
  assert.equal(manifest.name, 'Rich7');
  assert.equal(manifest.display, 'standalone');
  const icon = await fetch(`${base}/icons/apple-touch-icon.png`, { headers: auth });
  assert.equal(icon.status, 200);
  assert.equal(icon.headers.get('content-type'), 'image/png');
});

test('path traversal é bloqueado', async () => {
  const res = await fetch(`${base}/../server.mjs`, { headers: auth });
  assert.notEqual(res.status, 200);
});

test('ícone público para tela inicial do iPhone', async () => { const r = await fetch(`${base}/icons/apple-touch-icon.png`); assert.equal(r.status, 200); assert.equal(r.headers.get('content-type'), 'image/png'); });
