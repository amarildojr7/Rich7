// Rich7 — interface do simulador.
// Ticks públicos da Deriv via WebSocket (sem autenticação, sem ordens).
// Estado e histórico ficam no localStorage deste aparelho.
import { Simulator, SYMBOLS, LABELS, digitFromQuote } from './strategy.js';

const WS_URL = 'wss://api.derivws.com/trading/v1/options/ws/public';
const STORAGE_KEY = 'rich7-simulator-v1';
const TAPE_STORAGE_KEY = 'rich7-tick-tape-v1';
const TAPE_LIMIT = 80;

const $ = (id) => document.getElementById(id);
const money = (n) => `${n < 0 ? '−' : ''}US$ ${Math.abs(n).toFixed(2).replace('.', ',')}`;
const signed = (n) => `${n > 0 ? '+' : ''}${money(n)}`;
const time = (iso) => new Date(iso).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const dateTime = (iso) => new Date(iso).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

let restored = null;
try {
  restored = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null');
} catch {
  restored = null;
}
const sim = new Simulator({ restored });
const lastDigit = {};
let tickTape = loadTickTape();
let tapePersistTimer = null;
const seenTicks = new Set();
let ws = null;
let reconnectTimer = null;
let pingTimer = null;
let renderQueued = false;

function persist() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(sim.serialize()));
  } catch {
    // armazenamento cheio/indisponível: o simulador segue em memória
  }
}


function loadTickTape() {
  try {
    const parsed = JSON.parse(localStorage.getItem(TAPE_STORAGE_KEY) ?? '{}');
    return Object.fromEntries(SYMBOLS.map(({ symbol }) => [
      symbol,
      Array.isArray(parsed?.[symbol])
        ? parsed[symbol].filter((entry) => entry && Number.isInteger(entry.digit)).slice(-TAPE_LIMIT)
        : [],
    ]));
  } catch {
    return Object.fromEntries(SYMBOLS.map(({ symbol }) => [symbol, []]));
  }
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
  if (settled && settled.symbol === symbol) return settled.won ? 'final-win' : 'final-loss';
  if (!before.open && afterOpen?.symbol === symbol && afterOpen.triggerDigit === digit) return 'trigger';
  if (before.open?.symbol === symbol && afterOpen?.symbol === symbol && afterOpen.ticks.length > before.openTicks) {
    return 'mid';
  }
  if (digit === 0 || digit === 9) {
    if (sim.state.totalBlocked > before.blocked) return 'blocked';
    return 'candidate';
  }
  return 'neutral';
}

function appendTickTape(symbol, digit, epoch, kind) {
  tickTape[symbol] = [...(tickTape[symbol] ?? []), { digit, kind, epoch }].slice(-TAPE_LIMIT);
  persistTickTape();
}

function setConn(state, label) {
  const el = $('connStatus');
  el.dataset.state = state;
  el.textContent = label;
}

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
    pingTimer = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ ping: 1 }));
    }, 30000);
  });

  ws.addEventListener('message', (event) => {
    let msg;
    try { msg = JSON.parse(event.data); } catch { return; }
    if (msg.history && msg.echo_req?.ticks_history) {
      const symbol = msg.echo_req.ticks_history;
      const prices = msg.history.prices ?? [];
      sim.digits[symbol] = prices.slice(-1000).map((p) => digitFromQuote(symbol, p));
      seedTickTape(symbol, sim.digits[symbol]);
      if (sim.digits[symbol].length) lastDigit[symbol] = sim.digits[symbol].at(-1);
      queueRender();
      return;
    }
    if (msg.tick) {
      const { symbol, epoch, quote } = msg.tick;
      const key = `${symbol}:${epoch}:${quote}`;
      if (seenTicks.has(key)) return;
      seenTicks.add(key);
      if (seenTicks.size > 5000) seenTicks.clear();
      const digit = digitFromQuote(symbol, quote);
      lastDigit[symbol] = digit;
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
  requestAnimationFrame(() => {
    renderQueued = false;
    render();
  });
}

function pnlClass(el, value) {
  el.textContent = signed(value);
  el.className = value > 0 ? 'pos' : value < 0 ? 'neg' : '';
}

const pct = (n, digits = 1) => `${n.toFixed(digits).replace('.', ',')}%`;
const durationLabel = (ms) => {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rest = sec % 60;
  if (min < 60) return rest ? `${min}min ${rest}s` : `${min}min`;
  return `${Math.floor(min / 60)}h ${String(min % 60).padStart(2, '0')}min`;
};
const average = (list) => list.length ? list.reduce((a, b) => a + b, 0) / list.length : null;
const median = (list) => {
  if (!list.length) return null;
  const sorted = [...list].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};
const statCards = (items) => items.map(([k, v, cls = '']) =>
  `<div><span class="k">${k}</span><strong class="${cls}">${v}</strong></div>`).join('');
const pnlTone = (n) => n > 0 ? 'pos' : n < 0 ? 'neg' : '';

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

function sessionDrawdowns(sessions, trades) {
  return sessions.map((session) => {
    let cumulative = 0;
    let peak = 0;
    let worst = 0;
    for (const t of trades.filter((trade) => trade.sessionId === session.id)) {
      cumulative += t.pnl;
      peak = Math.max(peak, cumulative);
      worst = Math.min(worst, cumulative - peak, cumulative);
    }
    return { session, drawdown: worst };
  });
}

function renderProfitCurve(trades) {
  const el = $('profitCurve');
  if (!trades.length) {
    el.innerHTML = '<p class="hint curve-empty">A curva aparece após a primeira operação fechada.</p>';
    $('curveLabel').textContent = 'sem operações';
    $('curveMin').textContent = 'mín. US$ 0,00';
    $('curveMax').textContent = 'máx. US$ 0,00';
    return;
  }
  let cumulative = 0;
  const points = [0, ...trades.map((t) => (cumulative += t.pnl))];
  const min = Math.min(...points);
  const max = Math.max(...points);
  const range = Math.max(max - min, 1);
  const width = 640;
  const height = 190;
  const pad = 14;
  const x = (i) => pad + (i / Math.max(points.length - 1, 1)) * (width - pad * 2);
  const y = (v) => pad + ((max - v) / range) * (height - pad * 2);
  const line = points.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
  const area = `${pad},${y(0).toFixed(1)} ${line} ${x(points.length - 1).toFixed(1)},${y(0).toFixed(1)}`;
  const last = points.at(-1);
  el.innerHTML = `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="Curva de lucro acumulado terminando em ${signed(last)}">
    <polygon points="${area}" class="curve-area"></polygon>
    <line x1="${pad}" x2="${width - pad}" y1="${y(0)}" y2="${y(0)}" class="curve-zero"></line>
    <polyline points="${line}" class="curve-line ${last >= 0 ? 'curve-pos' : 'curve-neg'}"></polyline>
    <circle cx="${x(points.length - 1)}" cy="${y(last)}" r="4" class="curve-dot ${last >= 0 ? 'curve-pos' : 'curve-neg'}"></circle>
  </svg>`;
  $('curveLabel').textContent = signed(last);
  $('curveLabel').className = `pill ${pnlTone(last)}`;
  $('curveMin').textContent = `mín. ${signed(min)}`;
  $('curveMax').textContent = `máx. ${signed(max)}`;
}


function tapeDigit(entry, isLatest = false) {
  const labels = {
    trigger: 'gatilho que abriu operação',
    blocked: 'gatilho bloqueado pelo filtro',
    candidate: 'possível gatilho 0 ou 9',
    mid: 'tick intermediário da operação',
    'final-win': 'tick final de vitória',
    'final-loss': 'tick final de derrota',
    seed: 'tick do histórico inicial',
    neutral: 'tick',
  };
  return `<span class="tape-digit tape-${entry.kind}${isLatest ? ' tape-latest' : ''}" title="${labels[entry.kind] ?? 'tick'}">${entry.digit}</span>`;
}

function renderTickTape(analyses) {
  const session = sim.state.session;
  const open = sim.state.openTrade;
  const symbol = open?.symbol
    ?? session?.symbol
    ?? SYMBOLS.map((item) => item.symbol).find((item) => analyses[item].eligible)
    ?? 'R_10';
  const analysis = analyses[symbol];
  const entries = (tickTape[symbol] ?? []).slice(-48);
  $('tickTapeTitle').textContent = `Ticks ao vivo — ${LABELS[symbol]}`;
  $('tickTapeSub').textContent = open
    ? `${open.side === 'over' ? 'Over 2' : 'Under 7'} aberto · stake ${money(open.stake)} · aguardando tick ${Math.min(open.ticks.length + 1, 3)}/3`
    : !session
      ? 'Monitorando a melhor volatilidade elegível. Inicie uma sessão para operar.'
      : session.pendingSwitch
        ? 'Aguardando uma volatilidade elegível pelo filtro.'
        : session.paused
          ? 'Sessão pausada: os ticks continuam aparecendo, sem novas entradas.'
          : analysis.allowedSide === 'over'
            ? 'Filtro permite Over 2: aguardando o dígito 9.'
            : analysis.allowedSide === 'under'
              ? 'Filtro permite Under 7: aguardando o dígito 0.'
              : 'Filtro bloqueando entradas nesta volatilidade.';
  $('tickTapeState').textContent = open
    ? `${open.ticks.length}/3 ticks`
    : session?.paused ? 'pausado' : session ? 'aguardando gatilho' : 'sem sessão';
  $('tickTapeState').className = `pill ${open ? 'tape-state-open' : ''}`;

  if (open) {
    const slots = [0, 1, 2].map((index) => {
      const digit = open.ticks[index];
      return digit === undefined
        ? `<span class="trade-slot trade-slot-empty" aria-label="tick ${index + 1} aguardando">?</span>`
        : `<span class="trade-slot trade-slot-mid" aria-label="tick ${index + 1}: ${digit}">${digit}</span>`;
    }).join('<span class="trade-slot-sep">·</span>');
    $('openTradeVisual').innerHTML = `
      <div class="open-trade-main">
        <span class="open-trade-label">Operação aberta</span>
        <strong>${open.side === 'over' ? 'Over 2' : 'Under 7'}</strong>
        <span>${LABELS[open.symbol]} · stake ${money(open.stake)}</span>
      </div>
      <div class="open-trade-sequence" aria-label="Gatilho ${open.triggerDigit}, ${open.ticks.length} de 3 ticks recebidos">
        <span class="tape-digit tape-trigger tape-sequence-digit">${open.triggerDigit}</span>
        <span class="trade-arrow">→</span>${slots}
        <span class="trade-count">${open.ticks.length}/3</span>
      </div>`;
  } else {
    const last = sim.state.trades.at(-1);
    $('openTradeVisual').innerHTML = last ? `
      <div class="open-trade-main">
        <span class="open-trade-label">Última operação</span>
        <strong class="${last.won ? 'pos' : 'neg'}">${last.side === 'over' ? 'Over 2' : 'Under 7'} · ${last.won ? 'vitória' : 'derrota'}</strong>
        <span>${LABELS[last.symbol]} · stake ${money(last.stake)} · ${signed(last.pnl)}</span>
      </div>
      <div class="open-trade-sequence">
        <span class="tape-digit tape-trigger tape-sequence-digit">${last.triggerDigit}</span>
        <span class="trade-arrow">→</span>
        ${last.ticks.map((digit, index) => `<span class="trade-slot ${index === last.ticks.length - 1 ? (last.won ? 'trade-slot-win' : 'trade-slot-loss') : 'trade-slot-mid'}">${digit}</span>`).join('<span class="trade-slot-sep">·</span>')}
        <span class="trade-count">3/3</span>
      </div>` : `
      <div class="open-trade-main">
        <span class="open-trade-label">Operação</span>
        <strong>Nenhuma aberta</strong>
        <span>O gatilho azul e os 3 ticks aparecerão aqui.</span>
      </div>`;
  }

  $('tickTape').innerHTML = entries.length
    ? entries.map((entry, index) => tapeDigit(entry, index === entries.length - 1)).join('')
    : '<span class="tape-empty">Aguardando ticks…</span>';
  const wrap = $('tickTapeWrap');
  requestAnimationFrame(() => { wrap.scrollLeft = wrap.scrollWidth; });
}

function render() {
  const { state } = sim;
  const session = state.session;
  const summary = sim.summary();
  const analyses = sim.analyses();

  $('sessionTitle').textContent = session ? `Sessão ${session.id}` : 'Nenhuma sessão ativa';
  $('sessionState').textContent = !session
    ? 'parado'
    : session.pendingSwitch
      ? 'aguardando volatilidade'
      : session.paused
        ? 'pausado'
        : 'rodando';
  pnlClass($('statSessionPnl'), session ? session.pnl : 0);
  pnlClass($('statDayPnl'), summary.todayPnl);
  $('statStake').textContent = money(state.stake) + (state.repeatPending ? ' (repete se ganhar)' : '');
  pnlClass($('statCycle'), state.cyclePnl);
  $('statSymbol').textContent = session?.symbol ? LABELS[session.symbol] : '—';
  $('statOps').textContent = session ? `${session.wins}W / ${session.losses}L` : '0W / 0L';

  const open = state.openTrade;
  $('openTrade').hidden = !open;
  if (open) {
    $('openTrade').textContent =
      `Operação aberta: ${open.side === 'over' ? 'Over 2' : 'Under 7'} em ${LABELS[open.symbol]} · stake ${money(open.stake)} · gatilho ${open.triggerDigit} · ticks ${open.ticks.join(' · ') || '…'} (${open.ticks.length}/3)`;
  }

  $('btnStart').disabled = Boolean(session);
  $('btnPause').disabled = !session;
  $('btnPause').textContent = session?.paused ? 'Retomar' : 'Pausar';
  $('btnEnd').disabled = !session;

  renderTickTape(analyses);

  // Ranking das volatilidades
  $('rankingBody').innerHTML = SYMBOLS.map(({ symbol, label }) => {
    const a = analyses[symbol];
    const quarantined = session?.quarantined.includes(symbol);
    const current = session?.symbol === symbol;
    return `<tr class="${current ? 'current' : ''}">
      <td>${label}</td>
      <td>${a.leader ?? a.leaders.join('/') ?? '—'} (${a.leaderPct.toFixed(1).replace('.', ',')}%)</td>
      <td>${a.allowedSide === 'over' ? 'Over 2' : a.allowedSide === 'under' ? 'Under 7' : 'bloqueado'}</td>
      <td>${a.triggerStrength === null ? '—' : `${(a.triggerStrength * 100).toFixed(1).replace('.', ',')}%`}</td>
      <td>${lastDigit[symbol] ?? '—'}</td>
      <td>${quarantined ? '<span class="tag">quarentena</span>' : current ? '<span class="tag gold">atual</span>' : ''}</td>
    </tr>`;
  }).join('');

  // Distribuição da volatilidade atual (ou da melhor elegível)
  const distSymbol = session?.symbol
    ?? SYMBOLS.map((s) => s.symbol).find((s) => analyses[s].eligible)
    ?? 'R_10';
  const dist = analyses[distSymbol];
  $('distTitle').textContent = `Distribuição — ${LABELS[distSymbol]} (últimos ${dist.total} ticks)`;
  const maxPct = Math.max(...dist.pcts, 1);
  $('distBars').innerHTML = dist.pcts.map((pct, digit) => `
    <div class="bar ${dist.leader === digit ? 'leader' : ''} ${digit === 0 || digit === 9 ? 'trigger' : ''}">
      <span class="pct">${pct.toFixed(1).replace('.', ',')}%</span>
      <div class="fill" style="height:${Math.max(3, (pct / maxPct) * 64)}px"></div>
      <span class="digit">${digit}</span>
    </div>`).join('');

  // Resumo do teste
  const winRateValue = summary.ops ? (summary.wins / summary.ops) * 100 : null;
  const breakeven = 100 / 1.405;
  const returnOnWagered = summary.wagered ? (summary.pnl / summary.wagered) * 100 : null;
  $('summaryStats').innerHTML = statCards([
    ['Sessões fechadas', summary.sessions],
    ['Stop win / loss', `${summary.stopWins} / ${summary.stopLosses}`],
    ['Operações', `${summary.ops} (${summary.wins}W/${summary.losses}L)`],
    ['Acerto', winRateValue === null ? '—' : pct(winRateValue), winRateValue === null ? '' : winRateValue >= breakeven ? 'pos' : 'neg'],
    ['PnL total', signed(summary.pnl), pnlTone(summary.pnl)],
    ['Total apostado', money(summary.wagered)],
    ['Retorno / apostado', returnOnWagered === null ? '—' : pct(returnOnWagered), returnOnWagered === null ? '' : pnlTone(returnOnWagered)],
    ['Stake máxima', money(summary.maxStake)],
    ['Bloqueados pelo filtro', summary.blocked],
    ['PnL hoje', signed(summary.todayPnl), pnlTone(summary.todayPnl)],
  ]);
  $('winrateLabel').textContent = winRateValue === null ? '— vs 71,2%' : `${pct(winRateValue)} vs 71,2%`;
  $('winrateBar').style.width = `${Math.min(100, winRateValue ?? 0)}%`;
  $('winrateBar').className = winRateValue !== null && winRateValue >= breakeven ? 'above' : 'below';

  // Qualidade e risco
  const closed = state.sessions;
  const durations = closed
    .map((item) => ({ item, ms: new Date(item.endedAt) - new Date(item.startedAt) }))
    .filter(({ ms }) => Number.isFinite(ms) && ms >= 0);
  const durationValues = durations.map(({ ms }) => ms);
  const stopWinDurations = durations.filter(({ item }) => item.endReason === 'stop_win').map(({ ms }) => ms);
  const stopLossDurations = durations.filter(({ item }) => item.endReason === 'stop_loss').map(({ ms }) => ms);
  const decisive = summary.stopWins + summary.stopLosses;
  const stopWinRate = decisive ? (summary.stopWins / decisive) * 100 : null;
  const avgStopWin = average(closed.filter((item) => item.endReason === 'stop_win').map((item) => item.pnl));
  const avgStopLoss = average(closed.filter((item) => item.endReason === 'stop_loss').map((item) => Math.abs(item.pnl)));
  const breakevenStopWinRate = avgStopWin !== null && avgStopLoss !== null && avgStopWin + avgStopLoss > 0
    ? (avgStopLoss / (avgStopWin + avgStopLoss)) * 100 : null;
  const drawdowns = sessionDrawdowns(closed, state.trades);
  const worstDrawdown = drawdowns.length ? drawdowns.reduce((a, b) => b.drawdown < a.drawdown ? b : a) : null;
  const recoverySessions = closed.filter((item) => (item.startStake ?? 3) > 3).length;
  const exposureHours = durationValues.reduce((a, b) => a + b, 0) / 3600000;
  const pnlPerHour = exposureHours > 0 ? summary.pnl / exposureHours : null;
  const maxDoublings = summary.maxStake > 3 ? Math.round(Math.log2(summary.maxStake / 3)) : 0;
  const mostDemanding = closed.length ? [...closed].sort((a, b) =>
    (b.maxStake - a.maxStake) || (a.pnl - b.pnl))[0] : null;
  $('qualityProgressLabel').textContent = `${closed.length} / 30–50`;
  $('qualityProgressBar').style.width = `${Math.min(100, (closed.length / 50) * 100)}%`;
  $('qualityProgressHint').textContent = closed.length >= 50
    ? 'Amostra de 50 sessões atingida.'
    : closed.length >= 30
      ? `Meta inicial atingida; faltam ${50 - closed.length} para 50.`
      : `Faltam ${30 - closed.length} sessões para a meta inicial de 30.`;
  $('qualityStats').innerHTML = statCards([
    ['Taxa stop win', stopWinRate === null ? '—' : pct(stopWinRate)],
    ['Equilíbrio stop win*', breakevenStopWinRate === null ? '—' : pct(breakevenStopWinRate)],
    ['Tempo médio', durationLabel(average(durationValues))],
    ['Tempo mediano', durationLabel(median(durationValues))],
    ['Média stop win', durationLabel(average(stopWinDurations))],
    ['Média stop loss', durationLabel(average(stopLossDurations))],
    ['Pior mergulho', worstDrawdown ? signed(worstDrawdown.drawdown) : '—', worstDrawdown ? pnlTone(worstDrawdown.drawdown) : ''],
    ['Sessão do mergulho', worstDrawdown ? `#${worstDrawdown.session.id}` : '—'],
    ['Sessões recuperação', recoverySessions],
    ['PnL / hora exposta', pnlPerHour === null ? '—' : `${signed(pnlPerHour)}/h`, pnlPerHour === null ? '' : pnlTone(pnlPerHour)],
    ['Dobras acima de US$ 3', maxDoublings],
    ['Sessão mais exigente', mostDemanding ? `#${mostDemanding.id} · ${money(mostDemanding.maxStake)}` : '—'],
  ]);
  $('qualityNote').textContent = breakevenStopWinRate === null
    ? '* Equilíbrio de stop win aparece quando houver pelo menos um stop win e um stop loss fechados.'
    : '* Equilíbrio estimado pelos valores médios atuais de stop win e stop loss; muda conforme a amostra cresce.';

  renderProfitCurve(state.trades);

  // Estatísticas detalhadas
  const sideGroups = groupedTradeStats(state.trades, (t) => t.side);
  $('sideStatsBody').innerHTML = [['over', 'Over 2'], ['under', 'Under 7']].map(([side, label]) => {
    const g = sideGroups.get(side) ?? { ops: 0, wins: 0, losses: 0, wagered: 0, pnl: 0 };
    return `<tr><td>${label}</td><td>${g.ops}</td><td>${g.wins}W/${g.losses}L</td>
      <td>${g.ops ? pct((g.wins / g.ops) * 100) : '—'}</td><td>${money(g.wagered)}</td>
      <td class="${pnlTone(g.pnl)}">${signed(g.pnl)}</td></tr>`;
  }).join('');
  const symbolGroups = groupedTradeStats(state.trades, (t) => t.symbol);
  $('symbolStatsBody').innerHTML = SYMBOLS.map(({ symbol, label }) => {
    const g = symbolGroups.get(symbol) ?? { ops: 0, wins: 0, losses: 0, wagered: 0, pnl: 0 };
    return `<tr><td>${label}</td><td>${g.ops}</td><td>${g.wins}W/${g.losses}L</td>
      <td>${g.ops ? pct((g.wins / g.ops) * 100) : '—'}</td><td>${money(g.wagered)}</td>
      <td class="${pnlTone(g.pnl)}">${signed(g.pnl)}</td></tr>`;
  }).join('');

  // Escada visual e cenários imediatos
  const ladderSteps = [3, 6, 12, 24, 48, 96, 192];
  if (!ladderSteps.includes(state.stake)) ladderSteps.push(state.stake);
  ladderSteps.sort((a, b) => a - b);
  $('stakeLadder').innerHTML = ladderSteps.map((stake) => `
    <span class="ladder-step ${stake === state.stake ? 'active' : ''} ${stake < state.stake ? 'passed' : ''}">${money(stake)}</span>`).join('<span class="ladder-arrow">→</span>');
  const winPnl = state.stake * 0.405;
  $('ladderStats').innerHTML = statCards([
    ['Stake atual', money(state.stake)],
    ['PnL do ciclo', signed(state.cyclePnl), pnlTone(state.cyclePnl)],
    ['Se ganhar', signed(winPnl), 'pos'],
    ['Se perder', signed(-state.stake), 'neg'],
    ['Repetição', state.repeatPending ? 'armada após vitória' : state.repeatArmed ? 'repetindo agora' : 'não'],
    ['Stop win / loss', '+US$ 2,00 / −US$ 15,00'],
  ]);

  // Sessões recentes
  $('sessionsEmpty').hidden = state.sessions.length > 0;
  $('sessionsBody').innerHTML = [...state.sessions].reverse().slice(0, 50).map((item) => {
    const ms = new Date(item.endedAt) - new Date(item.startedAt);
    return `<tr><td>${item.id}</td><td>${dateTime(item.startedAt)}</td><td>${durationLabel(ms)}</td>
    <td>${item.startSymbol ? LABELS[item.startSymbol] : '—'}${item.symbol && item.symbol !== item.startSymbol ? ` → ${LABELS[item.symbol]}` : ''}</td>
    <td>${item.ops} (${item.wins}W/${item.losses}L)</td><td>${item.blocked ?? 0}</td>
    <td>${money(item.startStake ?? 3)} / ${money(item.maxStake)}</td>
    <td class="${pnlTone(item.cyclePnlAtEnd ?? 0)}">${signed(item.cyclePnlAtEnd ?? 0)}</td>
    <td>${item.quarantined?.length ? item.quarantined.map((symbol) => LABELS[symbol]).join(', ') : '—'}</td>
    <td class="${pnlTone(item.pnl)}">${signed(item.pnl)}</td>
    <td>${item.endReason === 'stop_win' ? 'stop win' : item.endReason === 'stop_loss' ? 'stop loss' : 'manual'}</td></tr>`;
  }).join('');

  // Operações recentes com semântica de cores do protótipo
  $('tradesBody').innerHTML = [...state.trades].reverse().slice(0, 50).map((t) => {
    const ticks = t.ticks.map((digit, index) => {
      const cls = index === t.ticks.length - 1 ? (t.won ? 'tick-win' : 'tick-loss') : 'tick-mid';
      return `<span class="tick ${cls}">${digit}</span>`;
    }).join('<span class="tick-sep">·</span>');
    return `<tr><td>${time(t.settledAt)}</td><td>#${t.sessionId}</td><td>${LABELS[t.symbol]}</td>
    <td>${t.side === 'over' ? 'Over 2' : 'Under 7'}</td><td>${money(t.stake)}</td>
    <td><span class="tick tick-trigger">${t.triggerDigit}</span><span class="tick-arrow">→</span>${ticks}</td>
    <td class="${t.won ? 'pos' : 'neg'}">${t.won ? 'vitória' : 'derrota'} (${t.finalDigit})</td>
    <td class="${pnlTone(t.pnl)}">${signed(t.pnl)}</td></tr>`;
  }).join('');

  // Eventos
  $('eventsList').innerHTML = [...state.events].reverse().slice(0, 30).map((e) => `
    <li><time>${dateTime(e.at)}</time>${e.message}</li>`).join('');
}

$('btnStart').addEventListener('click', () => { sim.startSession(); persist(); render(); });
$('btnPause').addEventListener('click', () => {
  sim.setPaused(!sim.state.session?.paused);
  persist();
  render();
});
$('btnEnd').addEventListener('click', () => { sim.endSessionManually(); persist(); render(); });
$('btnReset').addEventListener('click', () => {
  if (sim.state.session) { alert('Encerre a sessão atual antes de zerar o histórico.'); return; }
  if (!confirm('Zerar sessões, operações e escada salvos neste aparelho?')) return;
  sim.resetAll();
  tickTape = Object.fromEntries(SYMBOLS.map(({ symbol }) => [symbol, []]));
  try { localStorage.removeItem(TAPE_STORAGE_KEY); } catch {}
  persist();
  render();
});
$('btnCsv').addEventListener('click', () => {
  const header = 'sessao;inicio;fim;indice_inicial;indice_final;operacoes;vitorias;derrotas;bloqueados;stake_maxima;apostado;pnl;motivo;proxima_stake;ciclo_fim;quarentena';
  const lines = sim.state.sessions.map((s) => [
    s.id, s.startedAt, s.endedAt ?? '', s.startSymbol ?? '', s.symbol ?? '',
    s.ops, s.wins, s.losses, s.blocked, s.maxStake, s.staked, s.pnl,
    s.endReason ?? '', s.nextStake ?? '', s.cyclePnlAtEnd ?? '', (s.quarantined ?? []).join('|'),
  ].join(';'));
  const blob = new Blob([[header, ...lines].join('\n')], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'rich7-sessoes.csv';
  a.click();
  URL.revokeObjectURL(a.href);
});

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}

persist();
render();
connect();
