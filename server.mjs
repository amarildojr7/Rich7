// Rich7 — servidor estático privado (Node, sem dependências).
//
// Login: HTTP Basic Auth com usuário/senha vindos de variáveis de ambiente
// do host (nunca do código, nunca do repositório):
//   RICH7_USER       usuário do login (ex.: antonio)
//   RICH7_PASSWORD   senha forte, definida só no painel do host
// Sem RICH7_PASSWORD o servidor se recusa a servir o site, exceto se
// RICH7_ALLOW_NO_AUTH=1 (somente para teste local).
//
// Uso:  RICH7_USER=antonio RICH7_PASSWORD='...' npm start
// Porta: PORT (padrão 4173). HTTPS é responsabilidade do host/proxy.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { timingSafeEqual } from 'node:crypto';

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

function safeEqual(a, b) {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

function authorized(req) {
  if (!password) return true; // só chega aqui com ALLOW_NO_AUTH
  const header = req.headers.authorization || '';
  if (!header.startsWith('Basic ')) return false;
  let decoded;
  try {
    decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
  } catch {
    return false;
  }
  const sep = decoded.indexOf(':');
  if (sep < 0) return false;
  return safeEqual(decoded.slice(0, sep), user) && safeEqual(decoded.slice(sep + 1), password);
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');

  if (url.pathname === '/healthz') {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok');
    return;
  }

  const publicAsset = url.pathname.startsWith('/icons/') || url.pathname === '/manifest.webmanifest';
  if (!publicAsset && !authorized(req)) {
    res.writeHead(401, {
      'www-authenticate': 'Basic realm="Rich7", charset="UTF-8"',
      'content-type': 'text/plain; charset=utf-8',
    });
    res.end('Login necessário.');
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
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
      'referrer-policy': 'no-referrer',
      // O simulador só fala com o WebSocket público da Deriv.
      'content-security-policy': "default-src 'self'; connect-src 'self' wss://api.derivws.com; img-src 'self' data:; style-src 'self'; script-src 'self'; manifest-src 'self'; base-uri 'none'; frame-ancestors 'none'",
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
