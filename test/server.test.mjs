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

async function login(username = 'antonio', password = 'senha-de-teste', extraHeaders = {}) {
  return fetch(`${base}/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...extraHeaders },
    body: new URLSearchParams({ username, password, next: '/' }).toString(),
  });
}

function sessionCookie(res) {
  const header = res.headers.get('set-cookie') ?? '';
  return header.split(';')[0];
}

test('healthz público', async () => {
  const res = await fetch(`${base}/healthz`);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), 'ok');
});

test('sem login, navegação redireciona para o formulário (sem Basic Auth)', async () => {
  const res = await fetch(`${base}/`, { redirect: 'manual', headers: { accept: 'text/html' } });
  assert.equal(res.status, 303);
  assert.match(res.headers.get('location') ?? '', /^\/login\?next=/);
  assert.equal(res.headers.get('www-authenticate'), null);
});

test('sem login, asset protegido retorna 401', async () => {
  const res = await fetch(`${base}/app.js`);
  assert.equal(res.status, 401);
});

test('página de login é pública e tem formulário Rich7', async () => {
  const res = await fetch(`${base}/login`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /Rich7/);
  assert.match(html, /method="post" action="\/login"/);
  assert.match(html, /autocomplete="current-password"/);
  assert.match(html, /SIMULADOR • CONTA REAL DESCONECTADA/);
  assert.match(res.headers.get('content-security-policy') ?? '', /form-action 'self'/);
});

test('senha errada volta ao formulário com erro amigável', async () => {
  const res = await login('antonio', 'errada');
  assert.equal(res.status, 401);
  assert.match(await res.text(), /não conferem/);
  assert.equal(res.headers.get('set-cookie'), null);
});

test('login correto cria cookie persistente HttpOnly SameSite=Lax de 180 dias', async () => {
  const res = await login();
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), '/');
  const cookie = res.headers.get('set-cookie') ?? '';
  assert.match(cookie, /^rich7_session=/);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Lax/);
  assert.match(cookie, /Path=\//);
  assert.match(cookie, new RegExp(`Max-Age=${180 * 24 * 60 * 60}`));
  assert.doesNotMatch(cookie, /Secure/); // http local
});

test('atrás de proxy HTTPS o cookie ganha Secure', async () => {
  const res = await login('antonio', 'senha-de-teste', { 'x-forwarded-proto': 'https' });
  assert.match(res.headers.get('set-cookie') ?? '', /Secure/);
});

test('com cookie serve o Rich7 com banner de simulador e logout', async () => {
  const cookie = sessionCookie(await login());
  const res = await fetch(`${base}/`, { headers: { cookie } });
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /Rich7/);
  assert.match(html, /SIMULADOR • CONTA REAL DESCONECTADA/);
  assert.match(html, /action="\/logout"/);
  assert.match(res.headers.get('content-security-policy') ?? '', /wss:\/\/api\.derivws\.com/);
});

test('cookie adulterado não entra', async () => {
  const cookie = sessionCookie(await login());
  const tampered = `${cookie.slice(0, -2)}xx`;
  const res = await fetch(`${base}/`, { redirect: 'manual', headers: { cookie: tampered, accept: 'text/html' } });
  assert.equal(res.status, 303);
});

test('logout limpa o cookie e volta ao login', async () => {
  const cookie = sessionCookie(await login());
  const res = await fetch(`${base}/logout`, { method: 'POST', redirect: 'manual', headers: { cookie } });
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), '/login');
  assert.match(res.headers.get('set-cookie') ?? '', /Max-Age=0/);
});

test('manifest, ícones e CSS do login são públicos', async () => {
  const manifest = await (await fetch(`${base}/manifest.webmanifest`)).json();
  assert.equal(manifest.name, 'Rich7');
  assert.equal(manifest.display, 'standalone');
  const icon = await fetch(`${base}/icons/apple-touch-icon.png`);
  assert.equal(icon.status, 200);
  assert.equal(icon.headers.get('content-type'), 'image/png');
  const css = await fetch(`${base}/styles.css?v=8`);
  assert.equal(css.status, 200);
});

test('path traversal é bloqueado', async () => {
  const cookie = sessionCookie(await login());
  const res = await fetch(`${base}/../server.mjs`, { headers: { cookie } });
  assert.notEqual(res.status, 200);
});
