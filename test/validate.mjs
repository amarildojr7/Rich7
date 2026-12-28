// Validação estática do pacote Rich7: manifest, ícones, meta iOS,
// banner e ausência de qualquer caminho de conta real/token.
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pub = join(root, 'public');
let failures = 0;
const check = (name, ok) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  if (!ok) failures += 1;
};

const manifest = JSON.parse(readFileSync(join(pub, 'manifest.webmanifest'), 'utf8'));
check('manifest name/short_name Rich7', manifest.name === 'Rich7' && manifest.short_name === 'Rich7');
check('manifest display standalone', manifest.display === 'standalone');
check('manifest start_url/scope', manifest.start_url === './' && manifest.scope === './');
check('manifest lang pt-BR', manifest.lang === 'pt-BR');
check('manifest tem ícone maskable', manifest.icons.some((i) => i.purpose === 'maskable'));

function pngSize(path) {
  const buf = existsSync(path) ? readFileSync(path) : Buffer.from(readFileSync(path + '.b64', 'utf8'), 'base64');
  const signature = buf.subarray(0, 8).toString('hex');
  if (signature !== '89504e470d0a1a0a') return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}
for (const [file, size] of [
  ['icons/icon-192.png', 192],
  ['icons/icon-512.png', 512],
  ['icons/icon-maskable-512.png', 512],
  ['icons/apple-touch-icon.png', 180],
]) {
  const dims = pngSize(join(pub, file));
  check(`${file} é PNG ${size}x${size}`, dims?.width === size && dims?.height === size);
}

const index = readFileSync(join(pub, 'index.html'), 'utf8');
check('index título Rich7', index.includes('<title>Rich7'));
check('index banner SIMULADOR • CONTA REAL DESCONECTADA', index.includes('SIMULADOR • CONTA REAL DESCONECTADA'));
check('index meta apple-mobile-web-app-title Rich7', index.includes('apple-mobile-web-app-title" content="Rich7"'));
check('index apple-touch-icon', index.includes('rel="apple-touch-icon"'));
check('index viewport-fit=cover', index.includes('viewport-fit=cover'));
check('index instruções Adicionar à Tela de Início', index.includes('Adicionar à Tela de Início'));

const app = readFileSync(join(pub, 'app.js'), 'utf8');
check('app usa WebSocket público da Deriv', app.includes('wss://api.derivws.com/trading/v1/options/ws/public'));
check('app não usa authorize/token', !/authorize|api_token|oauth/i.test(app));

const strategy = readFileSync(join(pub, 'strategy.js'), 'utf8');
check('estratégia sem rede/DOM', !/WebSocket|fetch\(|document\./.test(strategy));

const sw = readFileSync(join(pub, 'sw.js'), 'utf8');
check('service worker só same-origin', sw.includes('url.origin !== self.location.origin'));

for (const id of ['qualityStats','qualityProgressBar','profitCurve','sideStatsBody','symbolStatsBody','stakeLadder','winrateBar','tickTape','openTradeVisual','tickTapeTitle']) {
  check(`index painel ${id}`, index.includes(`id="${id}"`));
}
check('index cache bust v6', index.includes('styles.css?v=6') && index.includes('app.js?v=6'));
check('index fita de ticks ao vivo', index.includes('Ticks ao vivo') && index.includes('tick-legend'));
check('app curva/qualidade/escada', ['renderProfitCurve','sessionDrawdowns','stakeLadder','71,2%'].every((x) => app.includes(x)));
check('service worker cache v6', sw.includes('rich7-shell-v6'));
check('app classifica ticks da fita', ['classifyTick','final-win','final-loss','blocked','TAPE_STORAGE_KEY'].every((x) => app.includes(x)));

const server = readFileSync(join(root, 'server.mjs'), 'utf8');
check('servidor exige RICH7_PASSWORD', server.includes('RICH7_PASSWORD'));
check('servidor sem senha hardcoded', !/password\s*=\s*['"][^'"]+['"]/.test(server));

for (const file of ['README.md', 'package.json', '.env.example', 'Dockerfile']) {
  check(`arquivo ${file} existe`, existsSync(join(root, file)));
}

check('ranking volatilidades logo após ticks', index.indexOf('Ticks ao vivo') < index.indexOf('Volatilidades agora') && index.indexOf('Volatilidades agora') < index.indexOf('Distribuição (últimos 1.000 ticks)') && index.indexOf('Distribuição (últimos 1.000 ticks)') < index.indexOf('Resumo do teste'));

if (failures) {
  console.error(`\n${failures} validação(ões) falharam`);
  process.exit(1);
}
console.log('\nTODAS AS VALIDAÇÕES PASSARAM');

