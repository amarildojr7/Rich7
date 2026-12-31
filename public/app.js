// Rich7 — interface do simulador.
// Ticks públicos da Deriv via WebSocket (sem autenticação, sem ordens).
// Estado, configurações e histórico ficam no localStorage deste aparelho.
// Renderização em duas camadas: ticks atualizam só o painel ao vivo; listas,
// curva e estatísticas pesadas só são refeitas quando o histórico muda.
import { Simulator, SYMBOLS, LABELS, DECIMALS, DEFAULT_SETTINGS, digitFromQuote } from './strategy.js';

const WS_URL = 'wss://api.derivws.com/trading/v1/options/ws/public';
const STORAGE_KEY = 'rich7-simulator-v1';
const TAPE_STORAGE_KEY = 'rich7-tick-tape-v1';
const TAPE_LIMIT = 80;
const $ = (id) => document.getElementById(id);
const money = (n) => `${n < 0 ? '−' : ''}US$ ${Math.abs(Number(n) || 0).toFixed(2).replace('.', ',')}`;
const signed = (n) => `${n > 0 ? '+' : ''}${money(n)}`;
const pct = (n, digits = 1) => `${Number(n).toFixed(digits).replace('.', ',')}%`;
const pnlTone = (n) => n > 0 ? 'pos' : n < 0 ? 'neg' : '';
const time = (iso) => new Date(iso).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const dateTime = (iso) => new Date(iso).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit' });
const average = (list) => list.length ? list.reduce((a, b) => a + b, 0) / list.length : null;
const median = (list) => {
  if (!list.length) return null;
  const sorted = [...list].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};
const durationLabel = (ms) => {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60); const rest = sec % 60;
  if (min < 60) return rest ? `${min}min ${rest}s` : `${min}min`;
  return `${Math.floor(min / 60)}h ${String(min % 60).padStart(2, '0')}min`;
};
const statCards = (items) => items.map(([k, v, cls = '', attrs = '']) =>
  `<div><span class="k">${k}</span><strong class="${cls}" ${attrs}>${v}</strong></div>`).join('');
const sideLabel = (side) => side === 'over' ? 'Over 2' : side === 'under' ? 'Under 7' : 'bloqueado';
const endLabel = (reason) => reason === 'stop_win' ? 'stop win' : reason === 'stop_loss' ? 'stop loss' : 'manual';

let restored = null;
try { restored = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null'); } catch { restored = null; }
const sim = new Simulator({ restored });
const lastDigit = {};
const lastQuote = {};
let tickTape = loadTickTape();
let tapePersistTimer = null;
const seenTicks = new Set();
let ws = null;
let reconnectTimer = null;
let pingTimer = null;
let renderQueued = false;
let heavySignature = '';
const visibleLimits = { sessions: 10, trades: 20, events: 20 };

function persist() {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(sim.serialize())); } catch {}
}
function loadTickTape() {
  try {
    const parsed = JSON.parse(localStorage.getItem(TAPE_STORAGE_KEY) ?? '{}');
    return Object.fromEntries(SYMBOLS.map(({ symbol }) => [symbol,
      Array.isArray(parsed?.[symbol])
        ? parsed[symbol].filter((e) => e && Number.isInteger(e.digit)).slice(-TAPE_LIMIT) : []]));
  } catch { return Object.fromEntries(SYMBOLS.map(({ symbol }) => [symbol, []])); }
}
function persistTickTape() {
  clearTimeout(tapePersistTimer);
  tapePersistTimer = setTimeout(() => {
    try { localStorage.setItem(TAPE_STORAGE_KEY, JSON.stringify(tickTape)); } catch {}
  }, 400);
}
function seedTickTape(symbol, digits) {
  if (tickTape[symbol]?.length) return;
  tickTape[symbol] = digits.slice(-48).map((digit) => ({ digit, kind: 'seed' }));
  persistTickTape();
}
function classifyTick(symbol, digit, before) {
  const afterOpen = sim.state.openTrade;
  const settled = sim.state.trades.length > before.trades ? sim.state.trades.at(-1) : null;
  if (settled?.symbol === symbol) return settled.won ? 'final-win' : 'final-loss';
  if (!before.open && afterOpen?.symbol === symbol && afterOpen.triggerDigit === digit) return 'trigger';
  if (before.open?.symbol === symbol && afterOpen?.symbol === symbol && afterOpen.ticks.length > before.openTicks) return 'mid';
  if (digit === 0 || digit === 9) return sim.state.totalBlocked > before.blocked ? 'blocked' : 'candidate';
  return 'neutral';
}
function appendTickTape(symbol, digit, epoch, kind) {
  tickTape[symbol] = [...(tickTape[symbol] ?? []), { digit, kind, epoch }].slice(-TAPE_LIMIT);
  persistTickTape();
}
function setConn(state, label) { const el = $('connStatus'); el.dataset.state = state; el.textContent = label; }
function connect() {
  clearTimeout(reconnectTimer);
  setConn('connecting', 'conectando…');
  ws = new WebSocket(WS_URL);
  ws.addEventListener('open', () => {
    setConn('online', 'ticks ao vivo');
    SYMBOLS.forEach(({ symbol }, i) => {
      ws.send(JSON.stringify({ ticks_history: symbol, count: 1000, end: 'latest', style: 'ticks', req_id: 100 + i }));
      ws.send(JSON.stringify({ ticks: symbol, subscribe: 1, req_id: 200 + i }));
    });
    clearInterval(pingTimer);
    pingTimer = setInterval(() => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ ping: 1 })); }, 30000);
  });
  ws.addEventListener('message', (event) => {
    let msg; try { msg = JSON.parse(event.data); } catch { return; }
    if (msg.history && msg.echo_req?.ticks_history) {
      const symbol = msg.echo_req.ticks_history;
      const prices = msg.history.prices ?? [];
      sim.digits[symbol] = prices.slice(-1000).map((p) => digitFromQuote(symbol, p));
      seedTickTape(symbol, sim.digits[symbol]);
      if (prices.length) {
        lastQuote[symbol] = Number(prices.at(-1));
        lastDigit[symbol] = sim.digits[symbol].at(-1);
      }
      queueRender(); return;
    }
    if (msg.tick) {
      const { symbol, epoch, quote } = msg.tick;
      const key = `${symbol}:${epoch}:${quote}`;
      if (seenTicks.has(key)) return;
      seenTicks.add(key); if (seenTicks.size > 5000) seenTicks.clear();
      const digit = digitFromQuote(symbol, quote);
      lastDigit[symbol] = digit; lastQuote[symbol] = Number(quote);
      const before = {
        open: sim.state.openTrade ? { ...sim.state.openTrade } : null,
        openTicks: sim.state.openTrade?.ticks.length ?? 0,
        trades: sim.state.trades.length,
        blocked: sim.state.totalBlocked,
      };
      const events = sim.onTick(symbol, digit, epoch);
      appendTickTape(symbol, digit, epoch, classifyTick(symbol, digit, before));
      if (events.length) persist();
      queueRender();
    }
  });
  const retry = () => {
    clearInterval(pingTimer);
    setConn('offline', 'sem conexão — tentando de novo');
    reconnectTimer = setTimeout(connect, 5000);
  };
  ws.addEventListener('close', retry);
  ws.addEventListener('error', () => ws.close());
}
function queueRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => { renderQueued = false; render(); });
}
function pnlClass(el, value) { el.textContent = signed(value); el.className = pnlTone(value); }
function currentSymbol(analyses) {
  return sim.state.openTrade?.symbol ?? sim.state.session?.symbol
    ?? SYMBOLS.map((s) => s.symbol).find((s) => analyses[s].eligible) ?? 'R_10';
}
function bestSymbol(analyses, exclude = []) {
  return SYMBOLS.map(({ symbol }) => ({ symbol, a: analyses[symbol] }))
    .filter(({ symbol, a }) => a.eligible && !exclude.includes(symbol))
    .sort((x, y) => y.a.triggerStrength - x.a.triggerStrength)[0] ?? null;
}
function tapeDigit(entry, latest = false) {
  const labels = { trigger: 'gatilho que abriu operação', blocked: 'gatilho bloqueado pelo filtro', candidate: 'possível gatilho 0 ou 9', mid: 'tick intermediário', 'final-win': 'tick final de vitória', 'final-loss': 'tick final de derrota', seed: 'tick do histórico inicial', neutral: 'tick' };
  return `<span class="tape-digit tape-${entry.kind}${latest ? ' tape-latest' : ''}" title="${labels[entry.kind] ?? 'tick'}">${entry.digit}</span>`;
}

function renderLive(analyses, summary) {
  const { state } = sim; const session = state.session; const open = state.openTrade;
  const symbol = currentSymbol(analyses); const analysis = analyses[symbol];
  const best = bestSymbol(analyses, session?.quarantined ?? []);
  const settings = sim.settings;
  $('sessionTitle').textContent = session ? `Sessão ${session.id}` : 'Nenhuma sessão ativa';
  $('sessionState').textContent = !session ? 'parado' : session.pendingSwitch ? 'aguardando volatilidade' : session.paused ? 'pausado' : 'rodando';
  pnlClass($('statSessionPnl'), session?.pnl ?? 0);
  pnlClass($('statDayPnl'), summary.todayPnl);
  $('statStake').textContent = money(state.stake) + (state.repeatPending ? ' (repete se ganhar)' : '');
  pnlClass($('statCycle'), state.cyclePnl);
  $('statSymbol').textContent = session?.symbol ? LABELS[session.symbol] : '—';
  $('statOps').textContent = session ? `${session.wins}W / ${session.losses}L` : '0W / 0L';
  $('openTrade').hidden = !open;
  if (open) $('openTrade').textContent = `Operação aberta: ${sideLabel(open.side)} em ${LABELS[open.symbol]} · stake ${money(open.stake)} · gatilho ${open.triggerDigit} · ticks ${open.ticks.join(' · ') || '…'} (${open.ticks.length}/3)`;
  $('btnStart').disabled = Boolean(session);
  $('btnPause').disabled = !session;
  $('btnPause').textContent = session?.paused ? 'Retomar' : 'Pausar';
  $('btnEnd').disabled = !session;
  const reduceBtn = $('btnReduceStake');
  if (reduceBtn) { reduceBtn.hidden = Boolean(session || open || state.stake <= settings.initialStake);
    reduceBtn.textContent = `Reduzir próxima stake à metade (${money(state.stake)} → ${money(Math.max(settings.initialStake, state.stake/2))})`; }
  const activeStops = session ? `Stop win +${money(session.stopWin)} · stop loss suave −${money(session.stopLoss)}` : `Stop win +${money(settings.stopWin)} · stop loss suave −${money(settings.stopLoss)}`;
  $('settingsSummary').textContent = `${activeStops} · stake inicial ${money(settings.initialStake)} · payout simulado ${pct(settings.payoutPct)} · stake máxima ${money(settings.maxStake)}. A escada atravessa sessões até voltar para a stake inicial.`;

  $('filterState').textContent = analysis.eligible ? `filtro ativo · só ${sideLabel(analysis.allowedSide)}` : 'filtro ativo · entradas bloqueadas';
  $('sessionStatusStats').innerHTML = statCards([
    ['Status', !session ? 'parado' : session.pendingSwitch ? 'aguardando volatilidade' : session.paused ? 'pausado' : 'rodando'],
    ['Sessão', session ? `#${session.id}` : '—'],
    ['Índice atual', session?.symbol ? LABELS[session.symbol] : `${LABELS[symbol]} (monitorado)`],
    ['Melhor agora', best ? `${LABELS[best.symbol]} · ${pct(best.a.triggerStrength * 100)}` : 'nenhuma elegível'],
    ['Líder do filtro', analysis.leader === null ? `empate ${analysis.leaders.join('/') || '—'}` : `${analysis.leader} · ${pct(analysis.leaderPct)}`],
    ['Lado permitido', sideLabel(analysis.allowedSide)],
    ['Bloqueados na sessão', session?.blocked ?? 0, '', 'data-blocked-session'],
    ['Bloqueados no teste', state.totalBlocked, '', 'data-blocked-total'],
    ['Quarentena', session?.quarantined?.length ? session.quarantined.map((s) => LABELS[s]).join(', ') : 'nenhuma'],
    ['Repetição', state.repeatPending ? 'armada após vitória' : state.repeatArmed ? 'repetindo agora' : 'não'],
  ]);
  $('miniRanking').innerHTML = SYMBOLS.map(({ symbol: s, label }) => {
    const a = analyses[s]; const quarantined = session?.quarantined.includes(s);
    return `<div class="mini-vol ${s === symbol ? 'current' : ''} ${quarantined ? 'quarantined' : ''}">
      <strong>${label.replace('Volatility ', 'Vol ')}</strong>
      <span>líder ${a.leader ?? a.leaders.join('/') ?? '—'} · ${pct(a.leaderPct)}</span>
      <span>${a.eligible ? `${sideLabel(a.allowedSide)} · força ${pct(a.triggerStrength * 100)}` : 'inelegível'}${quarantined ? ' · quarentena' : ''}</span>
    </div>`;
  }).join('');
  const fallbackEvent = [...state.events].reverse().find((e) => /session|rotation|quarantine|manual/.test(e.kind));
  $('lastEvaluation').textContent = state.lastEvaluation?.message ?? fallbackEvent?.message
    ?? 'Ainda sem avaliação nesta abertura. Inicie uma sessão para escolher a melhor volatilidade.';

  $('tickTapeTitle').textContent = `Ticks ao vivo — ${LABELS[symbol]}`;
  $('currentSymbol').textContent = LABELS[symbol];
  $('currentPrice').textContent = Number.isFinite(lastQuote[symbol])
    ? lastQuote[symbol].toLocaleString('pt-BR', { minimumFractionDigits: DECIMALS[symbol], maximumFractionDigits: DECIMALS[symbol] }) : '—';
  $('currentDigit').textContent = lastDigit[symbol] ?? '—';
  $('currentDigit').className = `big-digit ${lastDigit[symbol] === 0 || lastDigit[symbol] === 9 ? 'trigger-digit' : ''}`;
  $('nextStake').textContent = money(state.stake);
  $('waitingFor').textContent = open ? `tick ${Math.min(open.ticks.length + 1, 3)}/3`
    : !session ? 'iniciar sessão' : session.paused ? 'retomar sessão'
      : session.pendingSwitch ? 'volatilidade elegível'
        : analysis.allowedSide === 'over' ? 'dígito 9 → Over 2'
          : analysis.allowedSide === 'under' ? 'dígito 0 → Under 7' : 'filtro liberar';
  $('tickTapeSub').textContent = open
    ? `${sideLabel(open.side)} aberto · stake ${money(open.stake)} · aguardando tick ${Math.min(open.ticks.length + 1, 3)}/3`
    : !session ? 'Monitorando a melhor volatilidade elegível. Inicie uma sessão para operar.'
      : session.pendingSwitch ? 'Aguardando uma volatilidade elegível pelo filtro.'
        : session.paused ? 'Sessão pausada: os ticks continuam aparecendo, sem novas entradas.'
          : analysis.allowedSide ? `Filtro permite ${sideLabel(analysis.allowedSide)}: aguardando o dígito ${analysis.allowedSide === 'over' ? 9 : 0}.`
            : 'Filtro bloqueando entradas nesta volatilidade.';
  $('tickTapeState').textContent = open ? `${open.ticks.length}/3 ticks` : session?.paused ? 'pausado' : session ? 'aguardando gatilho' : 'sem sessão';
  $('tickTapeState').className = `pill ${open ? 'tape-state-open' : ''}`;
  if (open) {
    const slots = [0, 1, 2].map((i) => open.ticks[i] === undefined
      ? `<span class="trade-slot trade-slot-empty" aria-label="tick ${i + 1} aguardando">?</span>`
      : `<span class="trade-slot trade-slot-mid" aria-label="tick ${i + 1}: ${open.ticks[i]}">${open.ticks[i]}</span>`)
      .join('<span class="trade-slot-sep">·</span>');
    $('openTradeVisual').innerHTML = `<div class="open-trade-main"><span class="open-trade-label">Operação aberta</span><strong>${sideLabel(open.side)}</strong><span>${LABELS[open.symbol]} · stake ${money(open.stake)} · payout ${pct(open.payoutPct ?? settings.payoutPct)}</span></div>
      <div class="open-trade-sequence"><span class="tape-digit tape-trigger tape-sequence-digit">${open.triggerDigit}</span><span class="trade-arrow">→</span>${slots}<span class="trade-count">${open.ticks.length}/3</span></div>`;
  } else {
    const last = state.trades.at(-1);
    $('openTradeVisual').innerHTML = last ? `<div class="open-trade-main"><span class="open-trade-label">Última operação concluída</span><strong class="${last.won ? 'pos' : 'neg'}">${sideLabel(last.side)} · ${last.won ? 'vitória' : 'derrota'}</strong><span>${LABELS[last.symbol]} · stake ${money(last.stake)} · ${signed(last.pnl)} · ${time(last.settledAt)}</span></div>
      <div class="open-trade-sequence"><span class="tape-digit tape-trigger tape-sequence-digit">${last.triggerDigit}</span><span class="trade-arrow">→</span>${last.ticks.map((d, i) => `<span class="trade-slot ${i === last.ticks.length - 1 ? (last.won ? 'trade-slot-win' : 'trade-slot-loss') : 'trade-slot-mid'}">${d}</span>`).join('<span class="trade-slot-sep">·</span>')}<span class="trade-count">3/3</span></div>`
      : `<div class="open-trade-main"><span class="open-trade-label">Operação</span><strong>Nenhuma aberta</strong><span>O gatilho azul e os 3 ticks aparecerão aqui.</span></div>`;
  }
  const entries = (tickTape[symbol] ?? []).slice(-48);
  $('tickTape').innerHTML = entries.length ? entries.map((e, i) => tapeDigit(e, i === entries.length - 1)).join('') : '<span class="tape-empty">Aguardando ticks…</span>';
  const wrap = $('tickTapeWrap'); requestAnimationFrame(() => { wrap.scrollLeft = wrap.scrollWidth; });

  // Segmento + ranking + distribuição também são leves (só 4 índices/10 dígitos).
  const cleanWins = session?.segmentCleanWins ?? 0;
  const segment = session?.segmentResults ?? [];
  $('segmentStats').innerHTML = statCards([
    ['Melhor volatilidade agora', best ? LABELS[best.symbol] : 'nenhuma elegível'],
    ['Força da melhor', best ? pct(best.a.triggerStrength * 100) : '—'],
    ['Lado da melhor', best ? sideLabel(best.a.allowedSide) : 'bloqueado'],
    ['Vitórias limpas', `${cleanWins}/2`],
    ['Últimas 5 do segmento', segment.slice(-5).map((w) => w ? 'V' : 'P').join(' · ') || '—'],
    ['Quarentena', session?.quarantined?.length ? session.quarantined.map((s) => LABELS[s]).join(', ') : 'nenhuma'],
  ]);
  $('segmentResults').innerHTML = segment.slice(-5).length
    ? segment.slice(-5).map((w) => `<span class="segment-result ${w ? 'win' : 'loss'}">${w ? 'V' : 'P'}</span>`).join('')
    : '<span class="hint">Sem operações no segmento atual.</span>';
  $('rankingBody').innerHTML = SYMBOLS.map(({ symbol: s, label }) => {
    const a = analyses[s]; const quarantined = session?.quarantined.includes(s); const current = session?.symbol === s;
    const isBest = best?.symbol === s;
    const disabled = !session || Boolean(open) || current || quarantined;
    return `<tr class="${current ? 'current' : ''}"><td>${label}</td>
      <td>${a.leader ?? a.leaders.join('/') ?? '—'} (${pct(a.leaderPct)})</td><td>${sideLabel(a.allowedSide)}</td>
      <td>${a.triggerStrength === null ? '—' : pct(a.triggerStrength * 100)}</td><td>${lastDigit[s] ?? '—'}</td>
      <td>${quarantined ? '<span class="tag">quarentena</span>' : current ? '<span class="tag gold">atual</span>' : isBest ? '<span class="tag green">melhor agora</span>' : ''}</td>
      <td><button class="ghost mini-button" data-manual-symbol="${s}" ${disabled ? 'disabled' : ''}>Usar</button></td></tr>`;
  }).join('');
  $('rankingHint').textContent = !session ? 'Inicie uma sessão para habilitar a troca manual. A automática continua valendo.'
    : open ? 'Troca manual bloqueada durante operação aberta.'
      : 'A troca automática continua valendo; o botão manual só muda o índice atual, sem quarentena e sem mexer na escada.';

  const dist = analysis;
  const maxPct = Math.max(...dist.pcts); const minPct = Math.min(...dist.pcts);
  $('distTitle').textContent = `Distribuição do último dígito — ${LABELS[symbol]} (últimos ${dist.total} ticks)`;
  $('distFilterPill').textContent = dist.eligible ? `filtro ativo · só ${sideLabel(dist.allowedSide)}` : 'filtro ativo · bloqueado';
  $('distBars').innerHTML = dist.pcts.map((value, digit) => `
    <div class="bar ${value === maxPct ? 'dist-max' : ''} ${value === minPct ? 'dist-min' : ''} ${digit === 0 || digit === 9 ? 'trigger' : ''}">
      <span class="pct">${pct(value)}</span><div class="fill" style="height:${Math.max(3, (value / Math.max(maxPct, 1)) * 64)}px"></div><span class="digit">${digit}</span>
    </div>`).join('');
  $('distHint').textContent = `Maior: ${dist.pcts.indexOf(maxPct)} (${pct(maxPct)}) · menor: ${dist.pcts.indexOf(minPct)} (${pct(minPct)}) · gatilhos 0/9 em azul · bloqueados na sessão: ${session?.blocked ?? 0} · no teste: ${state.totalBlocked}.`;

  document.querySelectorAll('[data-blocked-total]').forEach((el) => { el.textContent = state.totalBlocked; });
  document.querySelectorAll('[data-blocked-session]').forEach((el) => { el.textContent = session?.blocked ?? 0; });
  $('btnResetLadder').disabled = Boolean(session || open);
  document.querySelectorAll('[data-session-duration]').forEach((el) => {
    if (session) el.textContent = durationLabel(new Date() - new Date(session.startedAt));
  });
}

function groupedTradeStats(trades, keyOf) {
  const groups = new Map();
  for (const t of trades) {
    const key = keyOf(t);
    const g = groups.get(key) ?? { ops: 0, wins: 0, losses: 0, wagered: 0, pnl: 0, maxStake: 0 };
    g.ops += 1; g.wins += t.won ? 1 : 0; g.losses += t.won ? 0 : 1;
    g.wagered += t.stake; g.pnl += t.pnl; g.maxStake = Math.max(g.maxStake, t.stake);
    groups.set(key, g);
  }
  return groups;
}
function tradesBySession(trades) {
  const map = new Map();
  for (const t of trades) { if (!map.has(t.sessionId)) map.set(t.sessionId, []); map.get(t.sessionId).push(t); }
  return map;
}
function sessionMetrics(sessions, trades) {
  const bySession = tradesBySession(trades);
  return sessions.map((session) => {
    const list = bySession.get(session.id) ?? [];
    let cumulative = 0; let peak = 0; let drawdown = 0;
    for (const t of list) { cumulative += t.pnl; peak = Math.max(peak, cumulative); drawdown = Math.min(drawdown, cumulative - peak, cumulative); }
    const ladderPath = [];
    for (const t of list) if (ladderPath.at(-1) !== t.stake) ladderPath.push(t.stake);
    const firstStrength = session.firstTriggerStrength ?? list[0]?.triggerStrength ?? null;
    return { session, trades: list, drawdown, ladderPath, firstStrength,
      durationMs: new Date(session.endedAt) - new Date(session.startedAt) };
  });
}
function sessionGroupRows(metrics, keyOf, order) {
  const groups = new Map(order.map((key) => [key, []]));
  for (const m of metrics) { const key = keyOf(m); if (!groups.has(key)) groups.set(key, []); groups.get(key).push(m); }
  return [...groups.entries()].map(([key, list]) => {
    const wins = list.filter((m) => m.session.endReason === 'stop_win').length;
    const losses = list.filter((m) => m.session.endReason === 'stop_loss').length;
    const pnl = list.reduce((a, m) => a + m.session.pnl, 0);
    return `<tr><td>${key}</td><td>${list.length}</td><td>${wins}W/${losses}L</td><td class="${pnlTone(pnl)}">${signed(pnl)}</td><td class="${list.length ? pnlTone(pnl / list.length) : ''}">${list.length ? signed(pnl / list.length) : '—'}</td></tr>`;
  }).join('');
}
function renderProfitCurve(trades) {
  const el = $('profitCurve');
  if (!trades.length) {
    el.innerHTML = '<p class="hint curve-empty">A curva aparece após a primeira operação fechada.</p>';
    $('curveLabel').textContent = 'sem operações'; $('curveMin').textContent = 'mín. US$ 0,00'; $('curveMax').textContent = 'máx. US$ 0,00'; return;
  }
  let cumulative = 0; const all = [0, ...trades.map((t) => (cumulative += t.pnl))];
  const min = Math.min(...all); const max = Math.max(...all); const last = all.at(-1);
  // Amostra no máximo ~320 pontos para o SVG não pesar em históricos longos.
  const stride = Math.max(1, Math.ceil(all.length / 320));
  const points = all.filter((_, i) => i % stride === 0 || i === all.length - 1);
  const range = Math.max(max - min, 1); const width = 640; const height = 190; const pad = 14;
  const x = (i) => pad + (i / Math.max(points.length - 1, 1)) * (width - pad * 2);
  const y = (v) => pad + ((max - v) / range) * (height - pad * 2);
  const line = points.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
  const area = `${pad},${y(0).toFixed(1)} ${line} ${x(points.length - 1).toFixed(1)},${y(0).toFixed(1)}`;
  el.innerHTML = `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="Curva de lucro acumulado terminando em ${signed(last)}">
    <polygon points="${area}" class="curve-area"></polygon><line x1="${pad}" x2="${width - pad}" y1="${y(0)}" y2="${y(0)}" class="curve-zero"></line>
    <polyline points="${line}" class="curve-line ${last >= 0 ? 'curve-pos' : 'curve-neg'}"></polyline>
    <circle cx="${x(points.length - 1)}" cy="${y(last)}" r="4" class="curve-dot ${last >= 0 ? 'curve-pos' : 'curve-neg'}"></circle></svg>`;
  $('curveLabel').textContent = signed(last); $('curveLabel').className = `pill ${pnlTone(last)}`;
  $('curveMin').textContent = `mín. ${signed(min)}`; $('curveMax').textContent = `máx. ${signed(max)}`;
}

function renderHeavy(summary) {
  const { state } = sim; const closed = state.sessions; const trades = state.trades;
  const metrics = sessionMetrics(closed, trades);
  const today = new Date().toDateString();
  const todayClosed = closed.filter((s) => new Date(s.startedAt).toDateString() === today);
  const closedPnl = closed.reduce((a, s) => a + s.pnl, 0);
  const bestSession = closed.length ? closed.reduce((a, b) => b.pnl > a.pnl ? b : a) : null;
  const worstSession = closed.length ? closed.reduce((a, b) => b.pnl < a.pnl ? b : a) : null;
  { // Operações e ciclos — leitura principal
    const wr = summary.ops ? (summary.wins/summary.ops)*100 : 0;
    const be = 100/(1+sim.settings.payoutPct/100);
    const avgWinStake = average(trades.filter(t=>t.won).map(t=>t.stake));
    const avgLossStake = average(trades.filter(t=>!t.won).map(t=>t.stake));
    const roi2 = summary.wagered ? (summary.pnl/summary.wagered)*100 : null;
    $('opsWinBar').style.width = `${wr}%`;
    $('opsBreakevenMark').style.left = `${Math.min(100,be)}%`;
    $('opsWinLabel').textContent = `${summary.wins} positivas (${summary.ops?pct(wr):'—'})`;
    $('opsLossLabel').textContent = `${summary.losses} negativas`;
    $('opsBreakevenLabel').textContent = `equilíbrio ${pct(be)} · payout ${pct(sim.settings.payoutPct)}`;
    $('opsCyclesPill').textContent = `${summary.ops} operações · ciclo ${state.cyclePnl===0 && state.stake<=sim.settings.initialStake ? 'fechado' : signed(state.cyclePnl)}`;
    $('opsCyclesStats').innerHTML = statCards([
      ['Operações', `${summary.ops} (${summary.wins}V/${summary.losses}P)`],
      ['Acerto vs equilíbrio', summary.ops ? `${pct(wr)} vs ${pct(be)}` : '—', summary.ops ? (wr>=be?'pos':'neg') : ''],
      ['Lucro líquido', signed(summary.pnl), pnlTone(summary.pnl)],
      ['ROI / apostado', roi2===null?'—':`${pct(roi2)} · ${money(summary.wagered)}`, roi2===null?'':pnlTone(roi2)],
      ['Ciclo atual', signed(state.cyclePnl), pnlTone(state.cyclePnl)],
      ['Próxima stake', money(state.stake)],
      ['Ciclos de recuperação fechados', summary.cycles?.recoveryClosed ?? 0],
      ['Ciclos limpos fechados', summary.cycles?.cleanClosed ?? 0],
      ['Pior ponto de ciclo', signed(summary.cycles?.worstCyclePnl ?? 0), pnlTone(summary.cycles?.worstCyclePnl ?? 0)],
      ['Maior stake', money(summary.maxStake)],
      ['Stake média V × P', `${avgWinStake===null?'—':money(avgWinStake)} × ${avgLossStake===null?'—':money(avgLossStake)}`],
      ['Bloqueados pelo filtro', state.totalBlocked, '', 'data-blocked-total'],
    ]);
    const target = summary.ops < 500 ? 500 : 1000;
    $('opsProgressLabel').textContent = `${summary.ops} / ${target}`;
    $('opsProgressBar').style.width = `${Math.min(100,(summary.ops/target)*100)}%`;
  }
  $('sessionsCountPill').textContent = `${closed.length} fechadas${state.session ? ` · #${state.session.id} ativa` : ''}`;
  $('sessionsSummary').innerHTML = statCards([
    ['Sessões hoje / no teste', `${todayClosed.length} / ${closed.length}`],
    ['Stop win × stop loss', `${summary.stopWins} × ${summary.stopLosses}`],
    ['Manuais', summary.manualSessions ?? 0],
    ['PnL das sessões fechadas', signed(closedPnl), pnlTone(closedPnl)],
    ['PnL hoje (operações)', signed(summary.todayPnl), pnlTone(summary.todayPnl)],
    ['Melhor sessão', bestSession ? `#${bestSession.id} · ${signed(bestSession.pnl)}` : '—', bestSession ? pnlTone(bestSession.pnl) : ''],
    ['Pior sessão', worstSession ? `#${worstSession.id} · ${signed(worstSession.pnl)}` : '—', worstSession ? pnlTone(worstSession.pnl) : ''],
    ['Bloqueados no teste', state.totalBlocked, '', 'data-blocked-total'],
  ]);
  $('sessionsEmpty').hidden = closed.length > 0;
  $('sessionsBody').innerHTML = [...closed].reverse().slice(0, visibleLimits.sessions).map((s) => {
    const ms = new Date(s.endedAt) - new Date(s.startedAt);
    return `<tr><td>${s.id}</td><td>${dateTime(s.startedAt)}</td><td>${durationLabel(ms)}</td>
      <td>${s.ops} (${s.wins}V/${s.losses}P)</td><td>${money(s.staked ?? 0)}</td>
      <td>${money(s.startStake ?? sim.settings.initialStake)} / ${money(s.maxStake ?? 0)} / ${money(s.nextStake ?? sim.settings.initialStake)}</td>
      <td>${s.startSymbol ? LABELS[s.startSymbol] : '—'} → ${s.symbol ? LABELS[s.symbol] : '—'}</td>
      <td class="${pnlTone(s.cyclePnlAtEnd ?? 0)}">${signed(s.cyclePnlAtEnd ?? 0)}</td><td>${s.blocked ?? 0}</td>
      <td>${s.quarantined?.length ? s.quarantined.map((x) => LABELS[x]).join(', ') : '—'}</td>
      <td class="${pnlTone(s.pnl)}">${signed(s.pnl)}</td><td>${endLabel(s.endReason)}</td></tr>`;
  }).join('');
  $('btnMoreSessions').hidden = closed.length <= visibleLimits.sessions;
  $('btnMoreSessions').textContent = `Mostrar mais sessões (${Math.min(visibleLimits.sessions, closed.length)}/${closed.length})`;

  // Qualidade e risco detalhado
  const durations = metrics.filter((m) => Number.isFinite(m.durationMs) && m.durationMs >= 0);
  const durationValues = durations.map((m) => m.durationMs);
  const decisive = summary.stopWins + summary.stopLosses;
  const stopWinRate = decisive ? (summary.stopWins / decisive) * 100 : null;
  const avgStopWin = average(closed.filter((s) => s.endReason === 'stop_win').map((s) => s.pnl));
  const avgStopLoss = average(closed.filter((s) => s.endReason === 'stop_loss').map((s) => Math.abs(s.pnl)));
  const breakevenStopWinRate = avgStopWin !== null && avgStopLoss !== null && avgStopWin + avgStopLoss > 0
    ? (avgStopLoss / (avgStopWin + avgStopLoss)) * 100 : null;
  const worstDrawdown = metrics.length ? metrics.reduce((a, b) => b.drawdown < a.drawdown ? b : a) : null;
  const recoverySessions = closed.filter((s) => (s.startStake ?? sim.settings.initialStake) > (s.initialStake ?? sim.settings.initialStake)).length;
  const exposureHours = durationValues.reduce((a, b) => a + b, 0) / 3600000;
  const pnlPerHour = exposureHours > 0 ? closedPnl / exposureHours : null;
  const maxDoublings = summary.maxStake > sim.settings.initialStake
    ? Math.max(0, Math.round(Math.log2(summary.maxStake / sim.settings.initialStake))) : 0;
  const demanding = [...metrics].sort((a, b) => (b.session.maxStake - a.session.maxStake) || (a.drawdown - b.drawdown) || (a.session.pnl - b.session.pnl)).slice(0, 5);
  $('qualityProgressLabel').textContent = `${closed.length} / 30–50`;
  $('qualityProgressBar').style.width = `${Math.min(100, (closed.length / 50) * 100)}%`;
  $('qualityProgressHint').textContent = closed.length >= 50 ? 'Amostra de 50 sessões atingida.'
    : closed.length >= 30 ? `Meta inicial atingida; faltam ${50 - closed.length} para 50.`
      : `Faltam ${30 - closed.length} sessões para a meta inicial de 30.`;
  $('qualityStats').innerHTML = statCards([
    ['Amostra fechada', `${closed.length}/30 · ${closed.length}/50`],
    ['Taxa stop win', stopWinRate === null ? '—' : pct(stopWinRate)],
    ['Equilíbrio stop win*', breakevenStopWinRate === null ? '—' : pct(breakevenStopWinRate)],
    ['Tempo médio p/ encerrar', durationLabel(average(durationValues))],
    ['Tempo mediano', durationLabel(median(durationValues))],
    ['Média stop win', durationLabel(average(durations.filter((m) => m.session.endReason === 'stop_win').map((m) => m.durationMs)))],
    ['Média stop loss', durationLabel(average(durations.filter((m) => m.session.endReason === 'stop_loss').map((m) => m.durationMs)))],
    ['Pior mergulho intra-sessão', worstDrawdown ? signed(worstDrawdown.drawdown) : '—', worstDrawdown ? pnlTone(worstDrawdown.drawdown) : ''],
    ['Sessão do pior mergulho', worstDrawdown ? `#${worstDrawdown.session.id}` : '—'],
    ['Stake máxima', money(summary.maxStake)],
    ['Dobras acima da inicial', maxDoublings],
    ['Sessões de recuperação', recoverySessions],
    ['Gatilhos bloqueados', state.totalBlocked, '', 'data-blocked-total'],
    ['Bloqueados / sessão', closed.length ? (closed.reduce((a, s) => a + (s.blocked ?? 0), 0) / closed.length).toFixed(1).replace('.', ',') : '—'],
    ['PnL / hora de exposição', pnlPerHour === null ? '—' : `${signed(pnlPerHour)}/h`, pnlPerHour === null ? '' : pnlTone(pnlPerHour)],
    ['Sessão mais exigente', demanding[0] ? `#${demanding[0].session.id} · ${money(demanding[0].session.maxStake)}` : '—'],
  ]);
  $('qualityNote').textContent = breakevenStopWinRate === null
    ? '* Equilíbrio de stop win aparece quando houver pelo menos um stop win e um stop loss fechados. Sessões antigas sem força da 1ª entrada entram como “sem registro”.'
    : '* Equilíbrio estimado pelos valores médios atuais de stop win e stop loss; muda conforme a amostra cresce.';
  $('qualityStrengthBody').innerHTML = sessionGroupRows(metrics, (m) => {
    if (m.firstStrength === null || m.firstStrength === undefined) return 'sem registro';
    const v = m.firstStrength * 100;
    return v < 70 ? '< 70%' : v < 71.2 ? '70–71,2%' : v < 72 ? '71,2–72%' : '≥ 72%';
  }, ['< 70%', '70–71,2%', '71,2–72%', '≥ 72%', 'sem registro']);
  $('qualityInitialSymbolBody').innerHTML = sessionGroupRows(metrics,
    (m) => m.session.startSymbol ? LABELS[m.session.startSymbol] : 'sem registro',
    [...SYMBOLS.map((s) => s.label), 'sem registro']);
  $('qualityPeriodBody').innerHTML = sessionGroupRows(metrics, (m) => {
    const h = new Date(m.session.startedAt).getHours();
    return h < 6 ? 'madrugada (0–5h)' : h < 12 ? 'manhã (6–11h)' : h < 18 ? 'tarde (12–17h)' : 'noite (18–23h)';
  }, ['madrugada (0–5h)', 'manhã (6–11h)', 'tarde (12–17h)', 'noite (18–23h)']);
  $('qualityDemandingBody').innerHTML = demanding.length ? demanding.map((m) => `<tr><td>#${m.session.id}</td><td>${money(m.session.maxStake ?? 0)}</td><td class="${pnlTone(m.drawdown)}">${signed(m.drawdown)}</td><td class="${pnlTone(m.session.pnl)}">${signed(m.session.pnl)}</td><td>${m.ladderPath.length ? m.ladderPath.map(money).join(' → ') : '—'}</td></tr>`).join('')
    : '<tr><td colspan="5">Sem sessões fechadas.</td></tr>';

  // Dia × sessão
  const dayTrades = trades.filter((t) => new Date(t.settledAt).toDateString() === today);
  $('dayHistoryStats').innerHTML = statCards([
    ['Sessões fechadas hoje', todayClosed.length],
    ['Operações hoje', `${dayTrades.length} (${summary.todayWins}V/${summary.todayLosses}P)`],
    ['Acerto hoje', dayTrades.length ? pct((summary.todayWins / dayTrades.length) * 100) : '—'],
    ['Apostado hoje', money(summary.todayWagered)],
    ['PnL do dia', signed(summary.todayPnl), pnlTone(summary.todayPnl)],
    ['Bloqueados hoje*', todayClosed.reduce((a, s) => a + (s.blocked ?? 0), 0) + (state.session && new Date(state.session.startedAt).toDateString() === today ? state.session.blocked : 0)],
  ]);
  const shownSession = state.session ?? closed.at(-1) ?? null;
  $('sessionHistoryTitle').textContent = state.session ? `Sessão atual #${state.session.id}` : shownSession ? `Última sessão #${shownSession.id}` : 'Sessão atual / última';
  $('sessionHistoryStats').innerHTML = shownSession ? statCards([
    ['Status', state.session ? (shownSession.paused ? 'pausada' : shownSession.pendingSwitch ? 'aguardando volatilidade' : 'rodando') : endLabel(shownSession.endReason)],
    ['Início', dateTime(shownSession.startedAt)],
    ['Duração', durationLabel((shownSession.endedAt ? new Date(shownSession.endedAt) : new Date()) - new Date(shownSession.startedAt)), '', state.session ? 'data-session-duration' : ''],
    ['Operações', `${shownSession.ops} (${shownSession.wins}V/${shownSession.losses}P)`],
    ['Apostado', money(shownSession.staked ?? 0)],
    ['Stake inicial/máx.', `${money(shownSession.startStake ?? sim.settings.initialStake)} / ${money(shownSession.maxStake ?? 0)}`],
    ['Volatilidade', `${shownSession.startSymbol ? LABELS[shownSession.startSymbol] : '—'} → ${shownSession.symbol ? LABELS[shownSession.symbol] : '—'}`],
    ['Bloqueados', shownSession.blocked ?? 0, '', state.session ? 'data-blocked-session' : ''],
    ['PnL da sessão', signed(shownSession.pnl), pnlTone(shownSession.pnl)],
    ['Ciclo', signed(state.session ? state.cyclePnl : shownSession.cyclePnlAtEnd ?? 0), pnlTone(state.session ? state.cyclePnl : shownSession.cyclePnlAtEnd ?? 0)],
  ]) : statCards([['Status', 'sem sessão'], ['PnL', signed(0)]]);
  $('tradesEmpty').hidden = trades.length > 0;
  $('tradesBody').innerHTML = [...trades].reverse().slice(0, visibleLimits.trades).map((t) => {
    const ticks = t.ticks.map((d, i) => `<span class="tick ${i === t.ticks.length - 1 ? (t.won ? 'tick-win' : 'tick-loss') : 'tick-mid'}">${d}</span>`).join('<span class="tick-sep">·</span>');
    return `<tr><td>${time(t.settledAt)}</td><td>#${t.sessionId}</td><td>${LABELS[t.symbol]}</td><td>${sideLabel(t.side)}</td><td>${money(t.stake)}</td>
      <td><span class="tick tick-trigger">${t.triggerDigit}</span><span class="tick-arrow">→</span>${ticks}</td>
      <td class="${t.won ? 'pos' : 'neg'}">${t.won ? 'vitória' : 'derrota'} (${t.finalDigit})</td><td class="${pnlTone(t.pnl)}">${signed(t.pnl)}</td></tr>`;
  }).join('');
  $('btnMoreTrades').hidden = trades.length <= visibleLimits.trades;
  $('btnMoreTrades').textContent = `Mostrar mais operações (${Math.min(visibleLimits.trades, trades.length)}/${trades.length})`;

  // Total do teste
  const winRate = summary.ops ? (summary.wins / summary.ops) * 100 : null;
  const breakeven = 100 / (1 + sim.settings.payoutPct / 100);
  const roi = summary.wagered ? (summary.pnl / summary.wagered) * 100 : null;
  let cumulative = 0; let peak = 0; let maxDrawdown = 0;
  let longestWin = 0; let longestLoss = 0; let runWin = 0; let runLoss = 0;
  for (const t of trades) {
    cumulative += t.pnl; peak = Math.max(peak, cumulative); maxDrawdown = Math.min(maxDrawdown, cumulative - peak);
    runWin = t.won ? runWin + 1 : 0; runLoss = t.won ? 0 : runLoss + 1;
    longestWin = Math.max(longestWin, runWin); longestLoss = Math.max(longestLoss, runLoss);
  }
  $('summaryStats').innerHTML = statCards([
    ['Operações', `${summary.ops} (${summary.wins}V/${summary.losses}P)`],
    ['Taxa de acerto', winRate === null ? '—' : pct(winRate), winRate === null ? '' : winRate >= breakeven ? 'pos' : 'neg'],
    ['Equilíbrio', pct(breakeven)],
    ['Lucro líquido', signed(summary.pnl), pnlTone(summary.pnl)],
    ['ROI / apostado', roi === null ? '—' : pct(roi), roi === null ? '' : pnlTone(roi)],
    ['Total apostado', money(summary.wagered)],
    ['Stake atual', money(state.stake)],
    ['Maior stake', money(summary.maxStake)],
    ['Maior sequência V/P', `${longestWin}V / ${longestLoss}P`],
    ['Drawdown máximo', signed(maxDrawdown), pnlTone(maxDrawdown)],
    ['Sessões fechadas', closed.length],
    ['Bloqueados pelo filtro', state.totalBlocked, '', 'data-blocked-total'],
  ]);
  $('winrateLabel').textContent = winRate === null ? `— vs ${pct(breakeven)}` : `${pct(winRate)} vs ${pct(breakeven)}`;
  $('winrateBar').style.width = `${Math.min(100, winRate ?? 0)}%`;
  $('winrateBar').className = winRate !== null && winRate >= breakeven ? 'above' : 'below';
  $('breakevenMark').style.left = `${Math.min(100, breakeven)}%`;
  $('breakevenHint').textContent = `Equilíbrio com payout de ${pct(sim.settings.payoutPct)}: ${pct(breakeven)} de acertos.`;
  $('sampleStatsBody').innerHTML = [100, 200, 300].map((n) => {
    const sample = trades.slice(-n); const wins = sample.filter((t) => t.won).length;
    const pnl = sample.reduce((a, t) => a + t.pnl, 0);
    return `<tr><td>últimas ${n}</td><td>${sample.length}/${n}</td><td>${wins}V/${sample.length - wins}P</td><td>${sample.length ? pct((wins / sample.length) * 100) : '—'}</td><td class="${pnlTone(pnl)}">${signed(pnl)}</td></tr>`;
  }).join('');

  // Escada dinâmica conforme configurações
  const ladderSteps = [];
  let step = sim.settings.initialStake;
  while (ladderSteps.length < 10) {
    ladderSteps.push(step);
    if (step >= sim.settings.maxStake || step >= Math.max(state.stake * 2, sim.settings.repeatThresholdStake)) break;
    step = Math.min(step * 2, sim.settings.maxStake);
  }
  if (!ladderSteps.includes(state.stake)) ladderSteps.push(state.stake);
  ladderSteps.sort((a, b) => a - b);
  $('stakeLadder').innerHTML = ladderSteps.map((stake) => `<span class="ladder-step ${stake === state.stake ? 'active' : ''} ${stake < state.stake ? 'passed' : ''}">${money(stake)}</span>`).join('<span class="ladder-arrow">→</span>');
  $('ladderStats').innerHTML = statCards([
    ['Stake atual', money(state.stake)],
    ['PnL do ciclo', signed(state.cyclePnl), pnlTone(state.cyclePnl)],
    ['Se ganhar', signed(state.stake * sim.settings.payoutPct / 100), 'pos'],
    ['Se perder', signed(-state.stake), 'neg'],
    ['Próxima se perder', money(Math.min(state.stake * 2, sim.settings.maxStake))],
    ['Repetição', state.repeatPending ? 'armada após vitória' : state.repeatArmed ? 'repetindo agora' : `a partir de ${money(sim.settings.repeatThresholdStake)}`],
    ['Stake máxima', money(sim.settings.maxStake)],
    ['Stop win / loss', `+${money(sim.settings.stopWin)} / −${money(sim.settings.stopLoss)}`],
  ]);
  renderProfitCurve(trades);

  const symbolGroups = groupedTradeStats(trades, (t) => t.symbol);
  $('symbolStatsBody').innerHTML = SYMBOLS.map(({ symbol, label }) => {
    const g = symbolGroups.get(symbol) ?? { ops: 0, wins: 0, losses: 0, wagered: 0, pnl: 0 };
    return `<tr><td>${label}</td><td>${g.ops}</td><td>${g.wins}V/${g.losses}P</td><td>${g.ops ? pct((g.wins / g.ops) * 100) : '—'}</td><td>${money(g.wagered)}</td><td class="${pnlTone(g.pnl)}">${signed(g.pnl)}</td></tr>`;
  }).join('');
  const sideGroups = groupedTradeStats(trades, (t) => t.side);
  $('sideStatsBody').innerHTML = [['over', 'Over 2'], ['under', 'Under 7']].map(([side, label]) => {
    const g = sideGroups.get(side) ?? { ops: 0, wins: 0, losses: 0, wagered: 0, pnl: 0 };
    return `<tr><td>${label}</td><td>${g.ops}</td><td>${g.wins}V/${g.losses}P</td><td>${g.ops ? pct((g.wins / g.ops) * 100) : '—'}</td><td>${money(g.wagered)}</td><td class="${pnlTone(g.pnl)}">${signed(g.pnl)}</td></tr>`;
  }).join('');

  $('historyControlStats').innerHTML = statCards([
    ['Stake / ciclo', `${money(state.stake)} · ${signed(state.cyclePnl)}`],
    ['Sessões salvas', closed.length],
    ['Operações salvas', trades.length],
    ['Eventos salvos', state.events.length],
  ]);
  $('eventsList').innerHTML = [...state.events].reverse().slice(0, visibleLimits.events)
    .map((e) => `<li><time>${dateTime(e.at)}</time>${e.message}</li>`).join('');
  $('btnMoreEvents').hidden = state.events.length <= visibleLimits.events;
  $('btnMoreEvents').textContent = `Mostrar mais eventos (${Math.min(visibleLimits.events, state.events.length)}/${state.events.length})`;
}

function render(forceHeavy = false) {
  const analyses = sim.analyses(); const summary = sim.summary();
  renderLive(analyses, summary);
  const signature = JSON.stringify([
    sim.state.trades.length, sim.state.trades.at(-1)?.id ?? 0,
    sim.state.sessions.length, sim.state.sessions.at(-1)?.id ?? 0,
    sim.state.events.length, sim.state.events.at(-1)?.at ?? '',
    sim.settings, visibleLimits, sim.state.session?.id ?? 0,
    sim.state.session?.paused ?? false, sim.state.session?.pendingSwitch ?? '',
    new Date().toDateString(),
  ]);
  if (forceHeavy || signature !== heavySignature) {
    heavySignature = signature;
    renderHeavy(summary);
    // Reaplica contadores leves que podem ter mudado sem novo histórico.
    document.querySelectorAll('[data-blocked-total]').forEach((el) => { el.textContent = sim.state.totalBlocked; });
    document.querySelectorAll('[data-blocked-session]').forEach((el) => { el.textContent = sim.state.session?.blocked ?? 0; });
  }
}

function fillSettings() {
  $('settingInitialStake').value = sim.settings.initialStake;
  $('settingPayoutPct').value = sim.settings.payoutPct;
  $('settingStopWin').value = sim.settings.stopWin;
  $('settingStopLoss').value = sim.settings.stopLoss;
  $('settingMaxStake').value = sim.settings.maxStake;
  $('settingRepeatThreshold').value = sim.settings.repeatThresholdStake;
}
function downloadCsv(filename, header, lines) {
  const blob = new Blob([['\ufeff' + header, ...lines].join('\n')], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = filename; a.click();
  URL.revokeObjectURL(a.href);
}

$('btnStart').addEventListener('click', () => { sim.startSession(); persist(); render(true); });
$('btnPause').addEventListener('click', () => { sim.setPaused(!sim.state.session?.paused); persist(); render(true); });
$('btnEnd').addEventListener('click', () => { sim.endSessionManually(); persist(); render(true); });
$('btnReduceStake')?.addEventListener('click', () => {
  if (!confirm(`Reduzir a próxima stake de ${money(sim.state.stake)} para ${money(Math.max(sim.settings.initialStake, sim.state.stake/2))}, sem mexer no ciclo nem no histórico?`)) return;
  sim.reduceNextStake(); persist(); render(true);
});
$('rankingBody').addEventListener('click', (event) => {
  const button = event.target.closest('[data-manual-symbol]');
  if (!button || button.disabled) return;
  sim.changeSymbol(button.dataset.manualSymbol); persist(); render(true);
});
$('btnMoreSessions').addEventListener('click', () => { visibleLimits.sessions += 20; render(true); });
$('btnMoreTrades').addEventListener('click', () => { visibleLimits.trades += 30; render(true); });
$('btnMoreEvents').addEventListener('click', () => { visibleLimits.events += 30; render(true); });
$('settingsForm').addEventListener('submit', (event) => {
  event.preventDefault();
  const data = new FormData(event.currentTarget);
  const patch = Object.fromEntries([...data.entries()].map(([k, v]) => [k, Number(String(v).replace(',', '.'))]));
  if (Object.values(patch).some((v) => !Number.isFinite(v) || v <= 0)) {
    $('settingsMessage').textContent = 'Confira os valores: todos precisam ser maiores que zero.'; return;
  }
  if (patch.maxStake < patch.initialStake) { $('settingsMessage').textContent = 'A stake máxima precisa ser maior ou igual à stake inicial.'; return; }
  if (patch.repeatThresholdStake < patch.initialStake) { $('settingsMessage').textContent = 'O limiar de repetição precisa ser maior ou igual à stake inicial.'; return; }
  sim.updateSettings(patch); fillSettings(); persist(); render(true);
  $('settingsMessage').textContent = sim.state.session
    ? 'Configurações salvas. Payout vale na próxima entrada; stake inicial e stops valem na próxima sessão.'
    : 'Configurações salvas e aplicadas com segurança.';
});
$('btnSettingsDefaults').addEventListener('click', () => {
  sim.updateSettings({ ...DEFAULT_SETTINGS }); fillSettings(); persist(); render(true);
  $('settingsMessage').textContent = 'Padrões restaurados: US$ 3, payout 40,5%, stop win +US$ 2, stop loss −US$ 15 e repetição a partir de US$ 24.';
});
$('btnResetLadder').addEventListener('click', () => {
  if (sim.state.session || sim.state.openTrade) { alert('Encerre a sessão/operação atual antes de reiniciar a escada.'); return; }
  if (!confirm(`Reiniciar a escada para ${money(sim.settings.initialStake)} e zerar o ciclo, preservando o histórico?`)) return;
  sim.resetLadder(); persist(); render(true);
});
$('btnReset').addEventListener('click', () => {
  if (sim.state.session) { alert('Encerre a sessão atual antes de limpar o histórico.'); return; }
  if (!confirm('Limpar sessões, operações, eventos e escada salvos neste aparelho? As configurações serão mantidas.')) return;
  sim.resetAll();
  tickTape = Object.fromEntries(SYMBOLS.map(({ symbol }) => [symbol, []]));
  try { localStorage.removeItem(TAPE_STORAGE_KEY); } catch {}
  visibleLimits.sessions = 10; visibleLimits.trades = 20; visibleLimits.events = 20;
  persist(); render(true);
});
$('btnCsvSessions').addEventListener('click', () => {
  const header = 'sessao;inicio;fim;duracao_seg;indice_inicial;indice_final;operacoes;vitorias;derrotas;bloqueados;stake_inicial;stake_maxima;proxima_stake;apostado;pnl;ciclo_inicio;ciclo_fim;motivo;quarentena;forca_primeira_entrada;stake_manual_de;stake_manual_para;descidas_automaticas';
  const lines = sim.state.sessions.map((s) => [s.id, s.startedAt, s.endedAt ?? '',
    s.endedAt ? Math.round((new Date(s.endedAt) - new Date(s.startedAt)) / 1000) : '',
    s.startSymbol ?? '', s.symbol ?? '', s.ops, s.wins, s.losses, s.blocked ?? 0,
    s.startStake ?? '', s.maxStake ?? '', s.nextStake ?? '', s.staked ?? '', s.pnl,
    s.cyclePnlAtStart ?? '', s.cyclePnlAtEnd ?? '', s.endReason ?? '', (s.quarantined ?? []).join('|'),
    s.firstTriggerStrength ?? '', s.manualStakeFrom ?? '', s.manualStakeTo ?? '', (s.autoDescents??[]).length].join(';'));
  downloadCsv('rich7-sessoes.csv', header, lines);
});
$('btnCsvTrades').addEventListener('click', () => {
  const header = 'operacao;sessao;abertura;fechamento;indice;lado;barreira;stake;payout_pct;gatilho;tick1;tick2;tick3;digito_final;vitoria;pnl;forca_gatilho;lider_filtro;lider_pct;descida_automatica';
  const lines = sim.state.trades.map((t) => [t.id, t.sessionId, t.openedAt ?? '', t.settledAt,
    t.symbol, t.side, t.barrier, t.stake, t.payoutPct ?? sim.settings.payoutPct, t.triggerDigit,
    t.ticks[0] ?? '', t.ticks[1] ?? '', t.ticks[2] ?? '', t.finalDigit, t.won ? 1 : 0, t.pnl,
    t.triggerStrength ?? '', t.filterLeader ?? '', t.filterLeaderPct ?? '', t.autoDescent ? `${t.autoDescent.fromStake}->${t.autoDescent.firstStake}->${t.autoDescent.secondStake}` : ''].join(';'));
  downloadCsv('rich7-operacoes.csv', header, lines);
});

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
fillSettings();
persist();
render(true);
connect();
