// Rich7 — servidor estático privado (Node, sem dependências).
//
// Login: formulário próprio com cookie de sessão assinado, pensado para
// funcionar bem no PWA instalado do iPhone (onde o prompt de HTTP Basic
// Auth não aparece de forma utilizável). Usuário/senha vêm de variáveis
// de ambiente do host (nunca do código, nunca do repositório):
//   RICH7_USER       usuário do login (ex.: antonio)
//   RICH7_PASSWORD   senha forte, definida só no painel do host
// O cookie é HttpOnly + SameSite=Lax, dura 180 dias, ganha Secure atrás
// de HTTPS/proxy e é assinado com chave derivada da senha — trocar a
// senha no host invalida todas as sessões. Sem RICH7_PASSWORD o servidor
// se recusa a servir o site, exceto se RICH7_ALLOW_NO_AUTH=1 (só local).
//
// Uso:  RICH7_USER=antonio RICH7_PASSWORD='...' npm start
// Porta: PORT (padrão 4173). HTTPS é responsabilidade do host/proxy.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const root = join(fileURLToPath(new URL('.', import.meta.url)), 'public');
const port = Number(process.env.PORT || 4173);
const user = process.env.RICH7_USER || 'antonio';
const password = process.env.RICH7_PASSWORD || '';
const allowNoAuth = process.env.RICH7_ALLOW_NO_AUTH === '1';

if (!password && !allowNoAuth) {
  console.error('RICH7_PASSWORD não definida. Defina a senha no host ou use RICH7_ALLOW_NO_AUTH=1 só para teste local.');
  process.exit(1);
}
if (!password && allowNoAuth) {
  console.warn('AVISO: rodando SEM login (RICH7_ALLOW_NO_AUTH=1). Não exponha assim na internet.');
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

const CSP = "default-src 'self'; connect-src 'self' wss://api.derivws.com; img-src 'self' data:; style-src 'self'; script-src 'self'; manifest-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";
const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'content-security-policy': CSP,
};

// --- Sessão (cookie assinado, sem estado no servidor) -------------------
const COOKIE_NAME = 'rich7_session';
const SESSION_MAX_AGE = 180 * 24 * 60 * 60; // 180 dias, em segundos
const sessionKey = createHash('sha256').update(`rich7-session\0${user}\0${password}`).digest();

function sign(payload) {
  return createHmac('sha256', sessionKey).update(payload).digest('base64url');
}

function makeSessionCookieValue() {
  const exp = Math.floor(Date.now() / 1000) + SESSION_MAX_AGE;
  const payload = Buffer.from(JSON.stringify({ v: 1, exp, jti: randomBytes(12).toString('base64url') })).toString('base64url');
  return `${payload}.${sign(payload)}`;
}

function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0) out[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
  }
  return out;
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

function authorized(req) {
  if (!password) return true; // só chega aqui com ALLOW_NO_AUTH
  const value = parseCookies(req)[COOKIE_NAME] || '';
  const dot = value.lastIndexOf('.');
  if (dot < 1) return false;
  const payload = value.slice(0, dot);
  if (!safeEqual(value.slice(dot + 1), sign(payload))) return false;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return data.v === 1 && Number.isFinite(data.exp) && data.exp > Date.now() / 1000;
  } catch {
    return false;
  }
}

function isHttps(req) {
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return proto === 'https' || req.socket?.encrypted === true || process.env.RICH7_COOKIE_SECURE === '1';
}

function sessionCookieHeader(req, value, maxAge) {
  const parts = [
    `${COOKIE_NAME}=${value}`,
    'Path=/',
    `Max-Age=${maxAge}`,
    `Expires=${new Date(Date.now() + maxAge * 1000).toUTCString()}`,
    'HttpOnly',
    'SameSite=Lax',
  ];
  if (isHttps(req)) parts.push('Secure');
  return parts.join('; ');
}

// --- Login ---------------------------------------------------------------
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function safeNext(next) {
  if (typeof next !== 'string') return '/';
  if (!next.startsWith('/') || next.startsWith('//') || next.includes('\\')) return '/';
  if (next === '/login' || next.startsWith('/login?') || next === '/logout') return '/';
  return next;
}

function loginPage({ error = '', username = '', next = '/' } = {}) {
  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <title>Rich7 — Entrar</title>
  <meta name="theme-color" content="#0a0a0a">
  <link rel="manifest" href="manifest.webmanifest">
  <link rel="icon" type="image/png" sizes="192x192" href="icons/icon-192.png">
  <link rel="apple-touch-icon" sizes="180x180" href="icons/apple-touch-icon.png">
  <meta name="apple-mobile-web-app-capable" content="yes">
  <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
  <meta name="apple-mobile-web-app-title" content="Rich7">
  <link rel="stylesheet" href="styles.css?v=10">
</head>
<body>
  <div class="banner" role="status">SIMULADOR • CONTA REAL DESCONECTADA</div>
  <main class="login-wrap">
    <section class="card login-card" aria-label="Entrar no Rich7">
      <img class="logo login-logo" src="icons/icon-192.png" alt="Ícone Rich7: número 7 preto e dourado sobre notas de dólar">
      <h1 class="login-title">Rich7</h1>
      <p class="sub login-sub">Entre para abrir o simulador neste aparelho. O login fica salvo por 180 dias.</p>
      ${error ? `<p class="login-error" role="alert">${escapeHtml(error)}</p>` : ''}
      <form class="login-form" method="post" action="/login">
        <input type="hidden" name="next" value="${escapeHtml(safeNext(next))}">
        <label for="loginUser">Usuário</label>
        <input id="loginUser" name="username" type="text" autocomplete="username" autocapitalize="none" autocorrect="off" spellcheck="false" required value="${escapeHtml(username)}">
        <label for="loginPassword">Senha</label>
        <input id="loginPassword" name="password" type="password" autocomplete="current-password" required>
        <button class="primary login-button" type="submit">Entrar</button>
      </form>
    </section>
  </main>
</body>
</html>`;
}

function sendLogin(res, status, opts) {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    ...SECURITY_HEADERS,
  });
  res.end(loginPage(opts));
}

function redirect(res, location, extraHeaders = {}) {
  res.writeHead(303, { location, 'cache-control': 'no-store', ...SECURITY_HEADERS, ...extraHeaders });
  res.end();
}

async function readForm(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 4096) throw new Error('body-too-large');
    chunks.push(chunk);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
}

// Proteção CSRF dos POSTs de login/logout. Atrás do proxy do Render/
// Cloudflare, o Host que chega aqui pode ser um host interno, enquanto o
// navegador manda Origin com o host público (rich7.onrender.com). Por isso
// o host público vem de x-forwarded-host (primeiro valor, definido pelo
// proxy — o navegador da vítima não o controla num POST cross-site) e
// também aceitamos Sec-Fetch-Site: same-origin/none, que o navegador
// define e um site externo não consegue forjar. Origem externa com
// Sec-Fetch-Site cross-site/same-site continua bloqueada.
function allowedHosts(req) {
  const hosts = new Set();
  const forwarded = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim().toLowerCase();
  if (forwarded) hosts.add(forwarded);
  const host = String(req.headers.host || '').trim().toLowerCase();
  if (host) hosts.add(host);
  return hosts;
}

function urlHost(value) {
  try {
    return new URL(value).host.toLowerCase();
  } catch {
    return '';
  }
}

function sameOrigin(req) {
  const fetchSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
  const browserSameOrigin = fetchSite === 'same-origin' || fetchSite === 'none';
  const hosts = allowedHosts(req);
  const origin = req.headers.origin;
  if (origin && origin !== 'null') {
    const originHost = urlHost(origin);
    if (originHost && hosts.has(originHost)) return true;
    return browserSameOrigin;
  }
  // Origin "null" (contexto opaco de PWA) cai para a checagem do Referer.
  const referer = req.headers.referer || req.headers.referrer;
  if (referer) {
    const refererHost = urlHost(referer);
    if (refererHost && hosts.has(refererHost)) return true;
    return browserSameOrigin;
  }
  return true;
}

// Limite simples de tentativas: 10 falhas por IP em 15 minutos.
const loginFailures = new Map();
function loginBlocked(ip) {
  const now = Date.now();
  const list = (loginFailures.get(ip) || []).filter((t) => now - t < 15 * 60 * 1000);
  loginFailures.set(ip, list);
  return list.length >= 10;
}
function recordLoginFailure(ip) {
  const list = loginFailures.get(ip) || [];
  list.push(Date.now());
  loginFailures.set(ip, list);
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');

  if (url.pathname === '/healthz') {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok');
    return;
  }

  if (url.pathname === '/login' && req.method === 'GET') {
    if (authorized(req)) { redirect(res, safeNext(url.searchParams.get('next'))); return; }
    sendLogin(res, 200, { next: url.searchParams.get('next') || '/' });
    return;
  }

  if (url.pathname === '/login' && req.method === 'POST') {
    if (!sameOrigin(req)) {
      sendLogin(res, 403, { error: 'Não foi possível confirmar a origem do login. Feche e abra o Rich7 e tente de novo.' });
      return;
    }
    const ip = req.socket?.remoteAddress || 'unknown';
    let form;
    try { form = await readForm(req); } catch { res.writeHead(413, { 'content-type': 'text/plain; charset=utf-8' }); res.end('Requisição grande demais.'); return; }
    const username = form.get('username') || '';
    const next = safeNext(form.get('next'));
    if (loginBlocked(ip)) {
      sendLogin(res, 429, { error: 'Muitas tentativas. Aguarde alguns minutos e tente de novo.', username, next });
      return;
    }
    const ok = !password || (safeEqual(username, user) && safeEqual(form.get('password') || '', password));
    if (!ok) {
      recordLoginFailure(ip);
      sendLogin(res, 401, { error: 'Usuário ou senha não conferem. Confira e tente de novo.', username, next });
      return;
    }
    loginFailures.delete(ip);
    redirect(res, next, { 'set-cookie': sessionCookieHeader(req, makeSessionCookieValue(), SESSION_MAX_AGE) });
    return;
  }

  if (url.pathname === '/logout' && req.method === 'POST') {
    if (!sameOrigin(req)) { res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' }); res.end('Proibido.'); return; }
    redirect(res, '/login', { 'set-cookie': sessionCookieHeader(req, '', 0) });
    return;
  }

  // Ícones, manifest e CSS do login precisam abrir sem sessão: o iOS busca
  // o apple-touch-icon sem credenciais e a página de login usa o CSS.
  const publicAsset = url.pathname.startsWith('/icons/')
    || url.pathname === '/manifest.webmanifest'
    || url.pathname === '/styles.css';
  if (!publicAsset && !authorized(req)) {
    const wantsHtml = req.method === 'GET' && String(req.headers.accept || '').includes('text/html');
    if (wantsHtml) {
      redirect(res, `/login?next=${encodeURIComponent(url.pathname + url.search)}`);
    } else {
      res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      res.end('Login necessário.');
    }
    return;
  }

  let pathname = decodeURIComponent(url.pathname);
  if (pathname === '/') pathname = '/index.html';
  const filePath = normalize(join(root, pathname));
  if (!filePath.startsWith(root)) {
    res.writeHead(403, { 'content-type': 'text/plain' });
    res.end('Proibido.');
    return;
  }

  try {
    let body;
    try { body = await readFile(filePath); } catch (e) { if (!filePath.endsWith('.png')) throw e; body = Buffer.from(await readFile(filePath + '.b64', 'utf8'), 'base64'); }
    res.writeHead(200, {
      'content-type': MIME[extname(filePath)] || 'application/octet-stream',
      'cache-control': pathname.endsWith('.html') || pathname.endsWith('sw.js') ? 'no-cache' : 'public, max-age=86400',
      ...SECURITY_HEADERS,
    });
    res.end(body);
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Não encontrado.');
  }
});

server.listen(port, () => {
  console.log(`Rich7 em http://localhost:${port} (login ${password ? 'ativo' : 'DESLIGADO — só teste local'})`);
});
