// Rich7 — núcleo puro da estratégia A (simulador).
// Sem rede, sem DOM, sem credenciais: recebe dígitos e devolve eventos.
// Regras: filtro percentual, rotação, quarentena só na sessão, troca após
// 2 derrotas seguidas ou 2+ derrotas nas últimas 5, sessões com stop win
// +US$ 2 / stop loss suave -US$ 15, stake inicial US$ 3, payout 40,5%,
// Volatility 10/25/50/75, Over 2 após o 9 / Under 7 após o 0, 3 ticks,
// dobra após derrota / divide por dois após vitória, repetição de
// recuperação a partir de US$ 24.

export const SYMBOLS = [
  { symbol: 'R_10', label: 'Volatility 10', decimals: 3 },
  { symbol: 'R_25', label: 'Volatility 25', decimals: 3 },
  { symbol: 'R_50', label: 'Volatility 50', decimals: 4 },
  { symbol: 'R_75', label: 'Volatility 75', decimals: 4 },
];
export const SYMBOL_ORDER = SYMBOLS.map((s) => s.symbol);
export const DECIMALS = Object.fromEntries(SYMBOLS.map((s) => [s.symbol, s.decimals]));
export const LABELS = Object.fromEntries(SYMBOLS.map((s) => [s.symbol, s.label]));

export const DEFAULT_SETTINGS = Object.freeze({
  initialStake: 3,
  payoutPct: 40.5,
  stopWin: 2,
  stopLoss: 15, // suave: a operação pode fechar abaixo de -15
  repeatThresholdStake: 24, // vitória a partir daqui arma a repetição
  distributionWindow: 1000,
});

export function digitFromQuote(symbol, quote) {
  const decimals = DECIMALS[symbol];
  if (decimals === undefined) throw new Error(`símbolo desconhecido: ${symbol}`);
  const numeric = typeof quote === 'string' ? Number(quote) : quote;
  if (!Number.isFinite(numeric)) throw new Error(`quote inválida: ${quote}`);
  return Number(numeric.toFixed(decimals).slice(-1));
}

// Distribuição dos últimos N dígitos. Líder único 0/1/2 => só Under;
// líder único 7/8/9 => só Over; líder 3-6 ou empate => nenhum lado.
export function analyzeDistribution(digits) {
  const counts = Array(10).fill(0);
  for (const d of digits) counts[d] += 1;
  const total = digits.length;
  const max = total ? Math.max(...counts) : 0;
  const leaders = total ? counts.flatMap((c, d) => (c === max ? [d] : [])) : [];
  const leader = leaders.length === 1 ? leaders[0] : null;
  let allowedSide = null;
  if (leader !== null && leader <= 2) allowedSide = 'under';
  if (leader !== null && leader >= 7) allowedSide = 'over';
  let triggerStrength = null;
  if (allowedSide === 'under') triggerStrength = counts.slice(0, 7).reduce((a, b) => a + b, 0) / total;
  if (allowedSide === 'over') triggerStrength = counts.slice(3, 10).reduce((a, b) => a + b, 0) / total;
  return {
    counts,
    pcts: counts.map((c) => (total ? (c / total) * 100 : 0)),
    total,
    leaders,
    leader,
    leaderPct: total ? (max / total) * 100 : 0,
    allowedSide,
    triggerStrength,
    eligible: allowedSide !== null && total > 0,
  };
}

// Melhor volatilidade elegível fora da lista de exclusão (quarentena).
// Critério: maior força do gatilho; empate resolve pela ordem 10/25/50/75.
export function chooseBestSymbol(digitsBySymbol, { exclude = [] } = {}) {
  const blocked = new Set(exclude);
  const candidates = SYMBOL_ORDER
    .filter((symbol) => !blocked.has(symbol))
    .map((symbol, index) => ({ symbol, index, analysis: analyzeDistribution(digitsBySymbol[symbol] ?? []) }))
    .filter(({ analysis }) => analysis.eligible)
    .sort((a, b) => (b.analysis.triggerStrength - a.analysis.triggerStrength) || (a.index - b.index));
  return candidates[0] ?? null;
}

export function triggerForDigit(digit) {
  if (digit === 9) return { side: 'over', barrier: 2 };
  if (digit === 0) return { side: 'under', barrier: 7 };
  return null;
}

// Sequência ruim: 2 derrotas seguidas (imediato, mesmo logo após uma
// reavaliação zerar o segmento) OU 2+ derrotas nas últimas 5 operações
// do segmento (só avalia com o segmento completo de 5).
export function isBadSequence(segmentResults) {
  const lastTwo = segmentResults.slice(-2);
  if (lastTwo.length === 2 && lastTwo.every((won) => !won)) return true;
  if (segmentResults.length >= 5) {
    return segmentResults.slice(-5).filter((won) => !won).length >= 2;
  }
  return false;
}

// Escada: derrota dobra (cancela repetição); vitória divide por dois.
// Vitória com stake >= US$ 24: desce e arma repetição — a próxima vitória
// repete a stake uma vez antes de retomar a descida normal.
export function nextLadderAfterResult(ladder, won, stakeUsed, settings = DEFAULT_SETTINGS) {
  if (!won) {
    return { stake: stakeUsed * 2, repeatPending: false, repeatArmed: false };
  }
  if (stakeUsed >= settings.repeatThresholdStake) {
    return { stake: stakeUsed / 2, repeatPending: true, repeatArmed: false };
  }
  if (ladder.repeatPending) {
    // Primeira vitória depois da descida da recuperação: repete uma vez.
    return { stake: stakeUsed, repeatPending: false, repeatArmed: true };
  }
  if (ladder.repeatArmed) {
    // Vitória da repetição: retoma a descida.
    return {
      stake: Math.max(settings.initialStake, stakeUsed / 2),
      repeatPending: false,
      repeatArmed: false,
    };
  }
  return {
    stake: Math.max(settings.initialStake, stakeUsed / 2),
    repeatPending: false,
    repeatArmed: false,
  };
}

const round2 = (n) => Math.round(n * 100) / 100;
// PnL por operação guarda 3 casas (US$ 3 x 40,5% = 1,215), como no
// simulador atual; arredondar para 2 casas por operação inflaria o total.
const round3 = (n) => Math.round(n * 1000) / 1000;

export class Simulator {
  constructor({ settings = {}, seedDigits = {}, restored = null } = {}) {
    this.settings = { ...DEFAULT_SETTINGS, ...settings };
    this.digits = Object.fromEntries(
      SYMBOL_ORDER.map((s) => [s, [...(seedDigits[s] ?? [])].slice(-this.settings.distributionWindow)]),
    );
    this.state = restored ?? {
      stake: this.settings.initialStake,
      cyclePnl: 0,
      repeatPending: false,
      repeatArmed: false,
      session: null,
      openTrade: null,
      sessions: [],
      trades: [],
      events: [],
      nextSessionId: 1,
      nextTradeId: 1,
      totalBlocked: 0,
    };
    // Operação aberta não sobrevive a recarregar a página: os ticks do
    // intervalo foram perdidos, então ela é anulada sem mexer na escada.
    if (this.state.openTrade) {
      this.state.openTrade = null;
      this.#event('trade_voided', 'Operação aberta anulada ao recarregar (ticks perdidos); escada mantida.');
    }
  }

  serialize() {
    return JSON.parse(JSON.stringify(this.state));
  }

  analyses() {
    return Object.fromEntries(SYMBOL_ORDER.map((s) => [s, analyzeDistribution(this.digits[s])]));
  }

  #event(kind, message) {
    const ev = { at: new Date().toISOString(), kind, message };
    this.state.events = [...this.state.events.slice(-199), ev];
    return ev;
  }

  startSession(now = new Date()) {
    if (this.state.session) return [];
    const events = [];
    const best = chooseBestSymbol(this.digits);
    this.state.session = {
      id: this.state.nextSessionId++,
      startedAt: now.toISOString(),
      endedAt: null,
      startStake: this.state.stake,
      startSymbol: best?.symbol ?? null,
      symbol: best?.symbol ?? null,
      pnl: 0,
      ops: 0,
      wins: 0,
      losses: 0,
      blocked: 0,
      maxStake: 0,
      staked: 0,
      quarantined: [],
      segmentResults: [],
      segmentCleanWins: 0,
      pendingSwitch: null, // 'bad' | 'clean' | 'select'
      paused: false,
      endAfterSettle: false,
      stopWin: this.settings.stopWin,
      stopLoss: this.settings.stopLoss,
      cyclePnlAtStart: this.state.cyclePnl,
    };
    if (!best) {
      this.state.session.pendingSwitch = 'select';
      events.push(this.#event('session_wait', `Sessão ${this.state.session.id} aguardando volatilidade elegível pelo filtro.`));
    } else {
      events.push(this.#event(
        'session_start',
        `Sessão ${this.state.session.id} iniciada em ${LABELS[best.symbol]} (força ${(best.analysis.triggerStrength * 100).toFixed(1)}%, só ${best.analysis.allowedSide === 'over' ? 'Over 2' : 'Under 7'}) com stake de US$ ${this.state.stake.toFixed(2)}.`,
      ));
    }
    return events;
  }

  setPaused(paused) {
    if (this.state.session) this.state.session.paused = paused;
  }

  endSessionManually() {
    const session = this.state.session;
    if (!session) return [];
    if (this.state.openTrade) {
      session.endAfterSettle = true;
      return [this.#event('session_end_pending', 'Sessão encerra após a operação aberta fechar.')];
    }
    return this.#closeSession('manual');
  }

  resetAll() {
    const keepSettings = this.settings;
    this.state = new Simulator({ settings: keepSettings }).state;
    return [this.#event('reset', 'Histórico do simulador zerado neste aparelho.')];
  }

  #closeSession(reason) {
    const session = this.state.session;
    session.endedAt = new Date().toISOString();
    session.endReason = reason;
    session.nextStake = this.state.stake;
    session.cyclePnlAtEnd = this.state.cyclePnl;
    const { segmentResults, segmentCleanWins, pendingSwitch, paused, endAfterSettle, ...record } = session;
    this.state.sessions.push(record);
    this.state.session = null;
    const label = reason === 'stop_win' ? 'stop win' : reason === 'stop_loss' ? 'stop loss' : 'manual';
    return [this.#event(
      'session_end',
      `Sessão ${session.id} encerrada (${label}): ${session.pnl >= 0 ? '+' : ''}US$ ${session.pnl.toFixed(2)} em ${session.ops} operações. Próxima stake US$ ${this.state.stake.toFixed(2)}, ciclo US$ ${this.state.cyclePnl.toFixed(2)}.`,
    )];
  }

  #trySwitch() {
    const session = this.state.session;
    if (!session || !session.pendingSwitch) return [];
    const reason = session.pendingSwitch;
    const best = chooseBestSymbol(this.digits, { exclude: session.quarantined });
    if (!best) return []; // continua aguardando; entradas pausadas
    const from = session.symbol;
    session.symbol = best.symbol;
    if (!session.startSymbol) session.startSymbol = best.symbol;
    session.pendingSwitch = null;
    session.segmentResults = [];
    session.segmentCleanWins = 0;
    if (reason === 'select') {
      return [this.#event('session_start', `Sessão ${session.id} começou em ${LABELS[best.symbol]} (força ${(best.analysis.triggerStrength * 100).toFixed(1)}%).`)];
    }
    if (from === best.symbol) {
      return [this.#event('rotation_stay', `Reavaliação: ${LABELS[best.symbol]} continua a melhor fora da quarentena — permanece nela.`)];
    }
    return [this.#event(
      'rotation',
      `Troca ${from ? LABELS[from] : '—'} → ${LABELS[best.symbol]} (força ${(best.analysis.triggerStrength * 100).toFixed(1)}%, só ${best.analysis.allowedSide === 'over' ? 'Over 2' : 'Under 7'}). Stake e ciclo carregados.`,
    )];
  }

  #settle(finalDigit) {
    const trade = this.state.openTrade;
    const session = this.state.session;
    const won = trade.side === 'over' ? finalDigit > trade.barrier : finalDigit < trade.barrier;
    const pnl = won ? round3(trade.stake * (this.settings.payoutPct / 100)) : -trade.stake;
    const record = {
      ...trade,
      id: this.state.nextTradeId++,
      sessionId: session.id,
      finalDigit,
      won,
      pnl,
      settledAt: new Date().toISOString(),
    };
    this.state.trades.push(record);
    this.state.openTrade = null;

    session.ops += 1;
    session.pnl = round3(session.pnl + pnl);
    session.staked = round2(session.staked + trade.stake);
    session.maxStake = Math.max(session.maxStake, trade.stake);
    if (won) session.wins += 1; else session.losses += 1;
    session.segmentResults.push(won);
    if (won && trade.stake === this.settings.initialStake) session.segmentCleanWins += 1;

    this.state.cyclePnl = round3(this.state.cyclePnl + pnl);
    const ladder = nextLadderAfterResult(
      { repeatPending: this.state.repeatPending, repeatArmed: this.state.repeatArmed },
      won,
      trade.stake,
      this.settings,
    );
    this.state.stake = ladder.stake;
    this.state.repeatPending = ladder.repeatPending;
    this.state.repeatArmed = ladder.repeatArmed;
    // Escada de volta à stake inicial: ciclo fechado, PnL do ciclo zera
    // para o próximo (o resultado fica no histórico da sessão/dia).
    if (won && this.state.stake === this.settings.initialStake) this.state.cyclePnl = 0;

    const events = [this.#event(
      won ? 'trade_win' : 'trade_loss',
      `${trade.side === 'over' ? 'Over 2' : 'Under 7'} em ${LABELS[trade.symbol]}: stake US$ ${trade.stake.toFixed(2)}, dígito final ${finalDigit} — ${won ? 'vitória' : 'derrota'} (${pnl >= 0 ? '+' : ''}US$ ${pnl.toFixed(2)}). Sessão ${session.pnl >= 0 ? '+' : ''}US$ ${session.pnl.toFixed(2)}.`,
    )];

    if (session.endAfterSettle) return [...events, ...this.#closeSession('manual')];
    if (session.pnl >= session.stopWin) return [...events, ...this.#closeSession('stop_win')];
    if (session.pnl <= -session.stopLoss) return [...events, ...this.#closeSession('stop_loss')];

    if (isBadSequence(session.segmentResults)) {
      if (!session.quarantined.includes(session.symbol)) session.quarantined.push(session.symbol);
      session.pendingSwitch = 'bad';
      events.push(this.#event(
        'quarantine',
        `Sequência ruim em ${LABELS[session.symbol]}: quarentena até o fim desta sessão. Trocando para a melhor fora da quarentena.`,
      ));
      events.push(...this.#trySwitch());
    } else if (session.segmentCleanWins >= 2) {
      session.pendingSwitch = 'clean';
      events.push(...this.#trySwitch());
    }
    return events;
  }

  // Alimenta um tick. Retorna eventos gerados (para log/persistência).
  onTick(symbol, digit, epoch = null) {
    const window = this.settings.distributionWindow;
    const arr = this.digits[symbol];
    arr.push(digit);
    if (arr.length > window) arr.splice(0, arr.length - window);

    const session = this.state.session;
    if (!session) return [];

    if (this.state.openTrade) {
      if (symbol !== this.state.openTrade.symbol) return [];
      this.state.openTrade.ticks.push(digit);
      if (this.state.openTrade.ticks.length >= 3) return this.#settle(digit);
      return [];
    }

    if (session.pendingSwitch) return this.#trySwitch();
    if (session.paused || symbol !== session.symbol) return [];

    const trigger = triggerForDigit(digit);
    if (!trigger) return [];
    const analysis = analyzeDistribution(this.digits[symbol]);
    if (analysis.allowedSide !== trigger.side) {
      session.blocked += 1;
      this.state.totalBlocked += 1;
      return [];
    }
    this.state.openTrade = {
      symbol,
      side: trigger.side,
      barrier: trigger.barrier,
      stake: this.state.stake,
      triggerDigit: digit,
      triggerEpoch: epoch,
      ticks: [],
      openedAt: new Date().toISOString(),
    };
    return [this.#event(
      'trade_open',
      `Entrada ${trigger.side === 'over' ? 'Over 2' : 'Under 7'} em ${LABELS[symbol]} com stake de US$ ${this.state.stake.toFixed(2)} (gatilho ${digit}).`,
    )];
  }

  summary() {
    const sessions = this.state.sessions;
    const trades = this.state.trades;
    const today = new Date().toDateString();
    const todaySessions = sessions.filter((s) => new Date(s.startedAt).toDateString() === today);
    const sum = (list, key) => round2(list.reduce((a, x) => a + (x[key] ?? 0), 0));
    const bySymbol = {};
    const bySide = { over: { ops: 0, wins: 0, pnl: 0 }, under: { ops: 0, wins: 0, pnl: 0 } };
    for (const t of trades) {
      bySymbol[t.symbol] ??= { ops: 0, wins: 0, pnl: 0 };
      bySymbol[t.symbol].ops += 1;
      bySymbol[t.symbol].wins += t.won ? 1 : 0;
      bySymbol[t.symbol].pnl = round3(bySymbol[t.symbol].pnl + t.pnl);
      bySide[t.side].ops += 1;
      bySide[t.side].wins += t.won ? 1 : 0;
      bySide[t.side].pnl = round3(bySide[t.side].pnl + t.pnl);
    }
    return {
      sessions: sessions.length,
      stopWins: sessions.filter((s) => s.endReason === 'stop_win').length,
      stopLosses: sessions.filter((s) => s.endReason === 'stop_loss').length,
      ops: trades.length,
      wins: trades.filter((t) => t.won).length,
      losses: trades.filter((t) => !t.won).length,
      pnl: sum(trades, 'pnl'),
      wagered: sum(trades, 'stake'),
      maxStake: trades.reduce((a, t) => Math.max(a, t.stake), 0),
      blocked: this.state.totalBlocked,
      todaySessions: todaySessions.length,
      todayPnl: sum(todaySessions, 'pnl') + (this.state.session ? this.state.session.pnl : 0),
      bySymbol,
      bySide,
    };
  }
}
