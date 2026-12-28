// Rich7 — interface do simulador.
// Ticks públicos da Deriv via WebSocket (sem autenticação, sem ordens).
// Estado e histórico ficam no localStorage deste aparelho.
import { Simulator, SYMBOLS, LABELS, digitFromQuote } from './strategy.js';

const WS_URL = 'wss://api.derivws.com/trading/v1/options/ws/public';
const STORAGE_KEY = 'rich7-simulator-v1';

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
      const events = sim.onTick(symbol, digit, epoch);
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

  // Resumo
  const winRate = summary.ops ? `${((summary.wins / summary.ops) * 100).toFixed(1).replace('.', ',')}%` : '—';
  $('summaryStats').innerHTML = [
    ['Sessões fechadas', summary.sessions],
    ['Stop win / loss', `${summary.stopWins} / ${summary.stopLosses}`],
    ['Operações', `${summary.ops} (${summary.wins}W/${summary.losses}L)`],
    ['Acerto', winRate],
    ['PnL total', signed(summary.pnl)],
    ['Total apostado', money(summary.wagered)],
    ['Stake máxima', money(summary.maxStake)],
    ['Gatilhos bloqueados', summary.blocked],
  ].map(([k, v]) => `<div><span class="k">${k}</span><strong>${v}</strong></div>`).join('');

  const breakdownRows = [
    ...SYMBOLS.map(({ symbol, label }) => [label, summary.bySymbol[symbol]]),
    ['Over 2', summary.bySide.over],
    ['Under 7', summary.bySide.under],
  ];
  $('breakdownBody').innerHTML = breakdownRows.map(([label, b]) => `
    <tr><td>${label}</td><td>${b?.ops ?? 0}</td>
    <td>${b?.ops ? `${((b.wins / b.ops) * 100).toFixed(1).replace('.', ',')}%` : '—'}</td>
    <td class="${(b?.pnl ?? 0) > 0 ? 'pos' : (b?.pnl ?? 0) < 0 ? 'neg' : ''}">${signed(b?.pnl ?? 0)}</td></tr>`).join('');

  // Sessões
  $('sessionsEmpty').hidden = state.sessions.length > 0;
  $('sessionsBody').innerHTML = [...state.sessions].reverse().slice(0, 50).map((s) => `
    <tr><td>${s.id}</td><td>${dateTime(s.startedAt)}</td>
    <td>${s.startSymbol ? LABELS[s.startSymbol] : '—'}${s.symbol && s.symbol !== s.startSymbol ? ` → ${LABELS[s.symbol]}` : ''}</td>
    <td>${s.ops} (${s.wins}W/${s.losses}L)</td><td>${money(s.maxStake)}</td>
    <td class="${s.pnl > 0 ? 'pos' : s.pnl < 0 ? 'neg' : ''}">${signed(s.pnl)}</td>
    <td>${s.endReason === 'stop_win' ? 'stop win' : s.endReason === 'stop_loss' ? 'stop loss' : 'manual'}</td></tr>`).join('');

  // Operações recentes
  $('tradesBody').innerHTML = [...state.trades].reverse().slice(0, 30).map((t) => `
    <tr><td>${time(t.settledAt)}</td><td>${LABELS[t.symbol]}</td>
    <td>${t.side === 'over' ? 'Over 2' : 'Under 7'}</td><td>${money(t.stake)}</td>
    <td>${t.triggerDigit} → ${t.ticks.join(' · ')}</td><td>${t.finalDigit}</td>
    <td class="${t.pnl > 0 ? 'pos' : 'neg'}">${signed(t.pnl)}</td></tr>`).join('');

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
