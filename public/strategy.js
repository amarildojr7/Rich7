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
  maxStake: 100000,
  repeatThresholdStake: 24, // vitória a partir daqui arma a repetição
  distributionWindow: 1000,
});

const finitePositive = (value, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

// Migra configurações antigas/ausentes para os defaults atuais e impõe
// limites seguros sem descartar histórico nem estado da escada.
export function normalizeSettings(input = {}) {
  const initialStake = finitePositive(input.initialStake, DEFAULT_SETTINGS.initialStake);
  const payoutRaw = Number(input.payoutPct);
  const payoutPct = Number.isFinite(payoutRaw) && payoutRaw > 0 && payoutRaw <= 200
    ? payoutRaw : DEFAULT_SETTINGS.payoutPct;
  const maxStake = Math.max(initialStake, finitePositive(input.maxStake, DEFAULT_SETTINGS.maxStake));
  return {
    initialStake,
    payoutPct,
    stopWin: finitePositive(input.stopWin, DEFAULT_SETTINGS.stopWin),
    stopLoss: finitePositive(input.stopLoss, DEFAULT_SETTINGS.stopLoss),
    maxStake,
    repeatThresholdStake: Math.max(
      initialStake,
      finitePositive(input.repeatThresholdStake, DEFAULT_SETTINGS.repeatThresholdStake),
    ),
    distributionWindow: Math.max(10, Math.floor(finitePositive(
      input.distributionWindow, DEFAULT_SETTINGS.distributionWindow,
    ))),
  };
}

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
export function nextLadderAfterResult(ladder, won, stakeUsed, settings = DEFAULT_SETTINGS, context = {}) {
  if (!won) {
    return {
      stake: Math.min(stakeUsed * 2, settings.maxStake ?? DEFAULT_SETTINGS.maxStake),
      repeatPending: false,
      repeatArmed: false,
    };
  }
  if (stakeUsed >= settings.repeatThresholdStake) {
    return { stake: stakeUsed / 2, repeatPending: true, repeatArmed: false };
  }
  if (ladder.repeatPending) {
    // Descida automática em dois degraus: antes de repetir S, se ganhar
    // em L=S/2 e depois em D=max(inicial,L/2) já fecha o ciclo, cancela
    // a repetição e desce. Não reescreve histórico nem ciclos anteriores.
    const cyclePnl = Number(context.cyclePnl);
    if (stakeUsed > settings.initialStake && Number.isFinite(cyclePnl) && cyclePnl < 0) {
      const first = stakeUsed / 2;
      const second = Math.max(settings.initialStake, first / 2);
      const payoutRate = (settings.payoutPct ?? DEFAULT_SETTINGS.payoutPct) / 100;
      if (cyclePnl + payoutRate * first + payoutRate * second >= 0) {
        return { stake: first, repeatPending: false, repeatArmed: false,
          autoDescent: { fromStake: stakeUsed, firstStake: first, secondStake: second, cyclePnl } };
      }
    }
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
    this.settings = normalizeSettings({ ...(restored?.settings ?? {}), ...settings });
    this.digits = Object.fromEntries(
      SYMBOL_ORDER.map((s) => [s, [...(seedDigits[s] ?? [])].slice(-this.settings.distributionWindow)]),
    );
    const { settings: _restoredSettings, ...restoredState } = restored ?? {};
    this.state = {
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
      lastEvaluation: null,
      segmentSeq: 0,
      pendingManualStake: null,
      pendingAutoDescent: null,
      ...restoredState,
    };
    this.state.sessions ??= [];
    this.state.trades ??= [];
    this.state.events ??= [];
    this.state.totalBlocked ??= 0;
    this.state.lastEvaluation ??= null;
    this.state.segmentSeq ??= 0;
    this.state.pendingManualStake ??= null;
    this.state.pendingAutoDescent ??= null;
    if (this.state.session) {
      this.state.session.quarantined ??= [];
      this.state.session.segmentResults ??= [];
      this.state.session.segmentCleanWins ??= 0;
      this.state.session.blocked ??= 0;
      if (typeof this.state.session.pendingSwitch === 'string') {
        this.state.session.pendingSwitch = { reason: this.state.session.pendingSwitch, origin: this.state.session.symbol ?? null, segmentId: this.state.session.segmentId ?? 0, token: 'restored' };
      }
      this.state.session.segmentId ??= 0;
      this.state.session.autoDescents ??= [];
      this.state.session.initialStake ??= this.settings.initialStake;
      this.state.session.stopWin ??= this.settings.stopWin;
      this.state.session.stopLoss ??= this.settings.stopLoss;
    }
    // Operação aberta não sobrevive a recarregar a página: os ticks do
    // intervalo foram perdidos, então ela é anulada sem mexer na escada.
    if (this.state.openTrade) {
      this.state.openTrade = null;
      this.#event('trade_voided', 'Operação aberta anulada ao recarregar (ticks perdidos); escada mantida.');
    }
  }

  serialize() {
    return JSON.parse(JSON.stringify({ ...this.state, settings: this.settings }));
  }

  // Salva configurações sem quebrar uma operação/sessão em andamento:
  // payout vale para a próxima entrada; stops e stake inicial valem para a
  // próxima sessão; teto/repetição valem no próximo resultado. Se a escada
  // está zerada fora de sessão, ela já assume a nova stake inicial.
  updateSettings(patch = {}) {
    const previous = this.settings;
    const next = normalizeSettings({ ...previous, ...patch });
    if (next.maxStake < this.state.stake) next.maxStake = this.state.stake;
    this.settings = next;
    if (!this.state.session && !this.state.openTrade
      && this.state.cyclePnl === 0 && this.state.stake === previous.initialStake) {
      this.state.stake = next.initialStake;
    }
    return [this.#event(
      'settings',
      `Configurações salvas: stake inicial US$ ${next.initialStake.toFixed(2)}, payout ${next.payoutPct.toFixed(1)}%, stop win +US$ ${next.stopWin.toFixed(2)}, stop loss suave −US$ ${next.stopLoss.toFixed(2)}, stake máxima US$ ${next.maxStake.toFixed(2)}, repetição a partir de US$ ${next.repeatThresholdStake.toFixed(2)}.`,
    )];
  }

  resetLadder() {
    if (this.state.session || this.state.openTrade) return [];
    this.state.stake = this.settings.initialStake;
    this.state.cyclePnl = 0;
    this.state.repeatPending = false;
    this.state.repeatArmed = false;
    return [this.#event('ladder_reset', `Escada reiniciada manualmente para US$ ${this.settings.initialStake.toFixed(2)}; histórico preservado.`)];
  }

  // Redução manual da próxima stake entre sessões: metade, sem mexer no
  // ciclo/histórico; cancela repetição pendente e registra o ajuste.
  reduceNextStake() {
    if (this.state.session || this.state.openTrade) return [];
    const from = this.state.stake;
    if (!(from > this.settings.initialStake)) return [];
    const to = Math.max(this.settings.initialStake, from / 2);
    this.state.stake = to;
    this.state.repeatPending = false;
    this.state.repeatArmed = false;
    this.state.pendingManualStake = { from, to, at: new Date().toISOString() };
    return [this.#event('manual_stake_reduction',
      `Redução manual da próxima stake: US$ ${from.toFixed(2)} → US$ ${to.toFixed(2)}. Ciclo e histórico preservados.`)];
  }

  // Troca manual de volatilidade (decisão do Antônio): não entra em
  // quarentena, não mexe em stake/ciclo e só acontece sem operação aberta.
  changeSymbol(symbol) {
    const session = this.state.session;
    if (!session || this.state.openTrade || !SYMBOL_ORDER.includes(symbol)) return [];
    if (session.quarantined.includes(symbol)) return [];
    const from = session.symbol;
    if (from === symbol && !session.pendingSwitch) return [];
    session.symbol = symbol;
    if (!session.startSymbol) session.startSymbol = symbol;
    session.pendingSwitch = null;
    session.segmentId = ++this.state.segmentSeq;
    session.segmentResults = [];
    session.segmentCleanWins = 0;
    const analysis = analyzeDistribution(this.digits[symbol]);
    const side = analysis.allowedSide === 'over' ? 'só Over 2'
      : analysis.allowedSide === 'under' ? 'só Under 7' : 'filtro bloqueando';
    const strength = analysis.triggerStrength === null ? 'sem força elegível'
      : `força ${(analysis.triggerStrength * 100).toFixed(1)}%`;
    this.state.lastEvaluation = {
      at: new Date().toISOString(),
      symbol,
      message: `Troca manual ${from ? LABELS[from] : '—'} → ${LABELS[symbol]} (${strength}, ${side}). Stake, ciclo e repetição carregados.`,
    };
    return [this.#event('manual_symbol_change', this.state.lastEvaluation.message)];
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
      initialStake: this.settings.initialStake,
      payoutPct: this.settings.payoutPct,
      maxStakeSetting: this.settings.maxStake,
      repeatThresholdStake: this.settings.repeatThresholdStake,
      firstTriggerStrength: null,
      firstEntryAt: null,
      cyclePnlAtStart: this.state.cyclePnl,
      segmentId: ++this.state.segmentSeq,
      autoDescents: [],
      manualStakeFrom: this.state.pendingManualStake?.from ?? null,
      manualStakeTo: this.state.pendingManualStake?.to ?? null,
    };
    this.state.pendingManualStake = null;
    if (!best) {
      this.state.session.pendingSwitch = { reason: 'select', origin: null, segmentId: this.state.session.segmentId, token: `seg-${this.state.session.segmentId}` };
      this.state.lastEvaluation = {
        at: now.toISOString(), symbol: null,
        message: `Sessão ${this.state.session.id} aguardando volatilidade elegível pelo filtro percentual.`,
      };
      events.push(this.#event('session_wait', this.state.lastEvaluation.message));
    } else {
      this.state.lastEvaluation = {
        at: now.toISOString(), symbol: best.symbol,
        message: `Início da sessão ${this.state.session.id}: melhor volatilidade ${LABELS[best.symbol]} (força ${(best.analysis.triggerStrength * 100).toFixed(1)}%, líder ${best.analysis.leader} com ${best.analysis.leaderPct.toFixed(1)}%, só ${best.analysis.allowedSide === 'over' ? 'Over 2' : 'Under 7'}).`,
      };
      events.push(this.#event(
        'session_start',
        `${this.state.lastEvaluation.message} Stake de US$ ${this.state.stake.toFixed(2)}.`,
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
    const { pendingSwitch, paused, endAfterSettle, ...record } = session;
    this.state.sessions.push(record);
    this.state.session = null;
    const label = reason === 'stop_win' ? 'stop win' : reason === 'stop_loss' ? 'stop loss' : 'manual';
    return [this.#event(
      'session_end',
      `Sessão ${session.id} encerrada (${label}): ${session.pnl >= 0 ? '+' : ''}US$ ${session.pnl.toFixed(2)} em ${session.ops} operações. Próxima stake US$ ${this.state.stake.toFixed(2)}, ciclo US$ ${this.state.cyclePnl.toFixed(2)}.`,
    )];
  }

  #trySwitch(token = null) {
    const session = this.state.session;
    if (!session || !session.pendingSwitch) return [];
    const pending = typeof session.pendingSwitch === 'string'
      ? { reason: session.pendingSwitch, origin: session.symbol, segmentId: session.segmentId ?? 0, token: 'legacy' }
      : session.pendingSwitch;
    // Idempotência: chamada duplicada/atrasada (token ou segmento velho,
    // ou origem que não é mais o índice atual) é no-op — nunca quarentena
    // o destino da rotação.
    if (token !== null && token !== pending.token) return [];
    if (pending.segmentId !== (session.segmentId ?? 0)) return [];
    if (pending.reason === 'bad' && pending.origin && session.symbol !== pending.origin) return [];
    const reason = pending.reason;
    const best = chooseBestSymbol(this.digits, { exclude: session.quarantined });
    if (!best) return []; // continua aguardando; entradas pausadas
    const from = session.symbol;
    session.symbol = best.symbol;
    if (!session.startSymbol) session.startSymbol = best.symbol;
    session.pendingSwitch = null;
    session.segmentId = ++this.state.segmentSeq;
    session.segmentResults = [];
    session.segmentCleanWins = 0;
    const side = best.analysis.allowedSide === 'over' ? 'só Over 2' : 'só Under 7';
    if (reason === 'select') {
      this.state.lastEvaluation = {
        at: new Date().toISOString(), symbol: best.symbol,
        message: `Sessão ${session.id} começou em ${LABELS[best.symbol]} (força ${(best.analysis.triggerStrength * 100).toFixed(1)}%, ${side}).`,
      };
      return [this.#event('session_start', this.state.lastEvaluation.message)];
    }
    if (from === best.symbol) {
      this.state.lastEvaluation = {
        at: new Date().toISOString(), symbol: best.symbol,
        message: `Reavaliação: ${LABELS[best.symbol]} continua a melhor fora da quarentena (força ${(best.analysis.triggerStrength * 100).toFixed(1)}%, ${side}) — permanece nela.`,
      };
      return [this.#event('rotation_stay', this.state.lastEvaluation.message)];
    }
    this.state.lastEvaluation = {
      at: new Date().toISOString(), symbol: best.symbol,
      message: `Troca ${from ? LABELS[from] : '—'} → ${LABELS[best.symbol]} (força ${(best.analysis.triggerStrength * 100).toFixed(1)}%, ${side}). Stake, ciclo e repetição carregados.`,
    };
    return [this.#event('rotation', this.state.lastEvaluation.message)];
  }

  #settle(finalDigit) {
    const trade = this.state.openTrade;
    const session = this.state.session;
    const won = trade.side === 'over' ? finalDigit > trade.barrier : finalDigit < trade.barrier;
    const pnl = won ? round3(trade.stake * ((trade.payoutPct ?? this.settings.payoutPct) / 100)) : -trade.stake;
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
    if (won && trade.stake === (session.initialStake ?? this.settings.initialStake)) session.segmentCleanWins += 1;

    this.state.cyclePnl = round3(this.state.cyclePnl + pnl);
    const ladder = nextLadderAfterResult(
      { repeatPending: this.state.repeatPending, repeatArmed: this.state.repeatArmed },
      won,
      trade.stake,
      this.settings,
      { cyclePnl: this.state.cyclePnl },
    );
    if (ladder.autoDescent) {
      record.autoDescent = ladder.autoDescent;
      session.autoDescents = [...(session.autoDescents ?? []), ladder.autoDescent];
      this.state.pendingAutoDescent = ladder.autoDescent;
    }
    this.state.stake = ladder.stake;
    this.state.repeatPending = ladder.repeatPending;
    this.state.repeatArmed = ladder.repeatArmed;
    // Escada de volta à stake inicial: ciclo fechado, PnL do ciclo zera
    // para o próximo (o resultado fica no histórico da sessão/dia).
    if (won && this.state.stake <= this.settings.initialStake) this.state.cyclePnl = 0;

    const events = [this.#event(
      won ? 'trade_win' : 'trade_loss',
      `${trade.side === 'over' ? 'Over 2' : 'Under 7'} em ${LABELS[trade.symbol]}: stake US$ ${trade.stake.toFixed(2)}, dígito final ${finalDigit} — ${won ? 'vitória' : 'derrota'} (${pnl >= 0 ? '+' : ''}US$ ${pnl.toFixed(2)}). Sessão ${session.pnl >= 0 ? '+' : ''}US$ ${session.pnl.toFixed(2)}.`,
    )];

    if (ladder.autoDescent) {
      events.push(this.#event('auto_two_step_descent',
        `Descida automática em dois degraus: em vez de repetir US$ ${ladder.autoDescent.fromStake.toFixed(2)}, próxima stake US$ ${ladder.autoDescent.firstStake.toFixed(2)} e depois US$ ${ladder.autoDescent.secondStake.toFixed(2)} se ganhar. Mesma estratégia, só ajuste de stake.`));
    }
    if (session.endAfterSettle) return [...events, ...this.#closeSession('manual')];
    if (session.pnl >= session.stopWin) return [...events, ...this.#closeSession('stop_win')];
    if (session.pnl <= -session.stopLoss) return [...events, ...this.#closeSession('stop_loss')];

    if (isBadSequence(session.segmentResults)) {
      if (!session.quarantined.includes(session.symbol)) session.quarantined.push(session.symbol);
      session.pendingSwitch = { reason: 'bad', origin: session.symbol, segmentId: session.segmentId ?? 0, token: `seg-${session.segmentId ?? 0}` };
      this.state.lastEvaluation = {
        at: new Date().toISOString(), symbol: session.symbol,
        message: `Sequência ruim em ${LABELS[session.symbol]}: quarentena até o fim desta sessão. Trocando para a melhor fora da quarentena.`,
      };
      events.push(this.#event('quarantine', this.state.lastEvaluation.message));
      events.push(...this.#trySwitch());
    } else if (session.segmentCleanWins >= 2) {
      session.pendingSwitch = { reason: 'clean', origin: session.symbol, segmentId: session.segmentId ?? 0, token: `seg-${session.segmentId ?? 0}` };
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
      payoutPct: this.settings.payoutPct,
      triggerDigit: digit,
      triggerEpoch: epoch,
      triggerStrength: analysis.triggerStrength,
      filterLeader: analysis.leader,
      filterLeaderPct: analysis.leaderPct,
      filterAllowedSide: analysis.allowedSide,
      filterSampleSize: analysis.total,
      ticks: [],
      openedAt: new Date().toISOString(),
    };
    if (session.firstTriggerStrength === null || session.firstTriggerStrength === undefined) {
      session.firstTriggerStrength = analysis.triggerStrength;
      session.firstEntryAt = this.state.openTrade.openedAt;
    }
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
    const todayTrades = trades.filter((t) => new Date(t.settledAt).toDateString() === today);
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
      manualSessions: sessions.filter((s) => s.endReason === 'manual').length,
      todaySessions: todaySessions.length,
      todayOps: todayTrades.length,
      todayWins: todayTrades.filter((t) => t.won).length,
      todayLosses: todayTrades.filter((t) => !t.won).length,
      todayWagered: sum(todayTrades, 'stake'),
      todayPnl: sum(todayTrades, 'pnl'),
      bySymbol,
      bySide,
      cycles: (() => {
        let cyclePnl = 0, worst = 0, recoveryClosed = 0, cleanClosed = 0, opsInCycle = 0, longest = 0, inRecovery = false;
        for (const t of trades) {
          cyclePnl = round3(cyclePnl + t.pnl); worst = Math.min(worst, cyclePnl); opsInCycle += 1;
          if (t.stake > this.settings.initialStake || cyclePnl < 0) inRecovery = true;
          if (t.won && t.stake <= this.settings.initialStake && cyclePnl >= 0) {
            if (inRecovery) recoveryClosed += 1; else cleanClosed += 1;
            longest = Math.max(longest, opsInCycle); cyclePnl = 0; opsInCycle = 0; inRecovery = false;
          }
        }
        return { recoveryClosed, cleanClosed, worstCyclePnl: worst, longestCycleOps: longest, currentCycleOps: opsInCycle };
      })(),
    };
  }
}
