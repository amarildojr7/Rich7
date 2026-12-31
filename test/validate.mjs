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

for (const id of ['sessionStatusStats','miniRanking','lastEvaluation','currentPrice','currentDigit','sessionsSummary','qualityStats','qualityStrengthBody','qualityInitialSymbolBody','qualityPeriodBody','qualityDemandingBody','dayHistoryStats','sessionHistoryStats','summaryStats','sampleStatsBody','profitCurve','segmentStats','rankingBody','distBars','sideStatsBody','symbolStatsBody','settingsForm','btnResetLadder','btnCsvTrades','btnCsvSessions','stakeLadder','winrateBar','tickTape','openTradeVisual','tickTapeTitle']) {
  check(`index painel ${id}`, index.includes(`id="${id}"`));
}
check('index cache bust v11', index.includes('styles.css?v=11') && index.includes('app.js?v=11'));
check('index fita de ticks ao vivo', index.includes('Ticks ao vivo') && index.includes('tick-legend'));
check('app curva/qualidade/escada', ['renderProfitCurve','sessionMetrics','stakeLadder','breakeven'].every((x) => app.includes(x)));
check('service worker cache v11', sw.includes('rich7-shell-v11') && sw.includes('styles.css?v=11') && sw.includes('app.js?v=11'));
check('app classifica ticks da fita', ['classifyTick','final-win','final-loss','blocked','TAPE_STORAGE_KEY'].every((x) => app.includes(x)));

const server = readFileSync(join(root, 'server.mjs'), 'utf8');
check('servidor exige RICH7_PASSWORD', server.includes('RICH7_PASSWORD'));
check('login por formulário com cookie HttpOnly SameSite=Lax', ['/login','rich7_session','HttpOnly','SameSite=Lax'].every((x) => server.includes(x)));
check('sem Basic Auth (PWA iPhone)', !server.includes('www-authenticate') && !server.includes('Basic realm'));
check('index tem logout discreto', index.includes('action="/logout"'));
const css = readFileSync(join(pub, 'styles.css'), 'utf8');
check('login responsivo tablet/desktop fora do grid de 2 colunas', css.includes('@media (min-width:768px)') && css.includes('@media (min-width:1024px)') && css.includes('main.login-wrap') && css.includes('grid-template-columns: minmax(0, 1fr)') && css.includes('width: min(760px, 92vw)') && css.includes('width: min(820px, 92vw)'));
check('servidor sem senha hardcoded', !/password\s*=\s*['"][^'"]+['"]/.test(server));

for (const file of ['README.md', 'package.json', '.env.example', 'Dockerfile']) {
  check(`arquivo ${file} existe`, existsSync(join(root, file)));
}

check('operações/ciclos antes do detalhe de sessões', index.indexOf('Operações e ciclos') < index.indexOf('Detalhe das sessões') && index.indexOf('Ticks ao vivo') < index.indexOf('Melhor volatilidade agora') && index.indexOf('Melhor volatilidade agora') < index.indexOf('Operações e ciclos'));
check('ordem layout protótipo', ['Painel da sessão','Ticks ao vivo','Melhor volatilidade agora','Operações e ciclos','Curva de lucro','Escada de stakes','Histórico — dia × sessão','Total do teste','Melhor volatilidade / segmento','Distribuição do último dígito','aria-label="Estatísticas por volatilidade"','aria-label="Estatísticas por tipo Over e Under"','Detalhe das sessões','Configurações da estratégia A','Escada / histórico','Eventos'].every((label, i, arr) => i === 0 || index.indexOf(arr[i - 1]) < index.indexOf(label)));
check('configurações editáveis no index', ['settingInitialStake','settingPayoutPct','settingStopWin','settingStopLoss','settingMaxStake','settingRepeatThreshold'].every((id) => index.includes(`id="${id}"`)));
check('app renderização leve/pesada e listas limitadas', ['renderLive','renderHeavy','visibleLimits','btnMoreSessions','btnMoreTrades','btnMoreEvents'].every((x) => app.includes(x)));
check('app CSV operações/sessões e troca manual', ['rich7-operacoes.csv','rich7-sessoes.csv','data-manual-symbol','changeSymbol','resetLadder'].every((x) => app.includes(x)));
check('estratégia configurações seguras', ['normalizeSettings','updateSettings','maxStake','firstTriggerStrength','lastEvaluation'].every((x) => strategy.includes(x)));

if (failures) {
  console.error(`\n${failures} validação(ões) falharam`);
  process.exit(1);
}
console.log('\nTODAS AS VALIDAÇÕES PASSARAM');

