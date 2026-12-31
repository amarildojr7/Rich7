import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  Simulator,
  analyzeDistribution,
  chooseBestSymbol,
  digitFromQuote,
  isBadSequence,
  nextLadderAfterResult,
  DEFAULT_SETTINGS,
} from '../public/strategy.js';

// Distribuição com líder forte no dígito dado (ex.: 200 de 1000).
function seeded(leader, n = 1000) {
  const digits = [];
  for (let d = 0; d < 10; d += 1) {
    const count = d === leader ? 200 : Math.floor((n - 200) / 9);
    digits.push(...Array(count).fill(d));
  }
  while (digits.length < n) digits.push(leader);
  return digits.slice(0, n);
}

function simWithLeaders(leaders) {
  const seedDigits = {};
  for (const [symbol, leader] of Object.entries(leaders)) seedDigits[symbol] = seeded(leader);
  return new Simulator({ seedDigits });
}

function feed(sim, symbol, digits) {
  let events = [];
  for (const d of digits) events = [...events, ...sim.onTick(symbol, d)];
  return events;
}

test('digitFromQuote usa os decimais de cada volatilidade', () => {
  assert.equal(digitFromQuote('R_10', 1234.567), 7);
  assert.equal(digitFromQuote('R_25', '999.120'), 0);
  assert.equal(digitFromQuote('R_50', 555.1234), 4);
  assert.equal(digitFromQuote('R_75', 555.1230), 0);
});

test('filtro percentual: líder 0/1/2 só Under, 7/8/9 só Over, 3-6/empate bloqueia', () => {
  assert.equal(analyzeDistribution(seeded(0)).allowedSide, 'under');
  assert.equal(analyzeDistribution(seeded(2)).allowedSide, 'under');
  assert.equal(analyzeDistribution(seeded(7)).allowedSide, 'over');
  assert.equal(analyzeDistribution(seeded(9)).allowedSide, 'over');
  assert.equal(analyzeDistribution(seeded(5)).allowedSide, null);
  const tie = [...Array(200).fill(0), ...Array(200).fill(9), ...Array(600).fill(4)];
  // líder único é o 4 (600) -> bloqueado; empate no topo também bloqueia:
  assert.equal(analyzeDistribution(tie).allowedSide, null);
  const tieTop = [...Array(300).fill(0), ...Array(300).fill(9), ...Array(400).fill(4)];
  assert.equal(analyzeDistribution(tieTop).leader, 4);
  const realTie = [...Array(400).fill(0), ...Array(400).fill(9), ...Array(200).fill(4)];
  assert.equal(analyzeDistribution(realTie).allowedSide, null);
});

test('chooseBestSymbol respeita quarentena e força do gatilho', () => {
  const digits = { R_10: seeded(9), R_25: seeded(5), R_50: seeded(0), R_75: seeded(5) };
  const best = chooseBestSymbol(digits);
  assert.ok(['R_10', 'R_50'].includes(best.symbol));
  const excluded = chooseBestSymbol(digits, { exclude: [best.symbol] });
  assert.notEqual(excluded.symbol, best.symbol);
  assert.equal(chooseBestSymbol(digits, { exclude: ['R_10', 'R_50'] }), null);
});

test('sequência ruim: 2 seguidas imediato; 2+ nas últimas 5 só com segmento de 5', () => {
  assert.equal(isBadSequence([false, false]), true);
  assert.equal(isBadSequence([true, false, false]), true);
  assert.equal(isBadSequence([false, true, false]), false); // sessão 11: não trocou aqui
  assert.equal(isBadSequence([false, true, false, true]), false);
  assert.equal(isBadSequence([false, true, false, true, false]), true);
  assert.equal(isBadSequence([true, true, true, true, false]), false);
});

test('escada: dobra, divide e repete uma vez na recuperação a partir de 24', () => {
  let ladder = { repeatPending: false, repeatArmed: false };
  let next = nextLadderAfterResult(ladder, false, 3);
  assert.equal(next.stake, 6);
  next = nextLadderAfterResult(ladder, false, 12);
  assert.equal(next.stake, 24);
  next = nextLadderAfterResult(ladder, true, 24);
  assert.deepEqual(next, { stake: 12, repeatPending: true, repeatArmed: false });
  next = nextLadderAfterResult(next, true, 12);
  assert.deepEqual(next, { stake: 12, repeatPending: false, repeatArmed: true });
  next = nextLadderAfterResult(next, true, 12);
  assert.equal(next.stake, 6);
  next = nextLadderAfterResult(next, true, 6);
  assert.equal(next.stake, 3);
  // Derrota durante a repetição cancela e dobra.
  next = nextLadderAfterResult({ repeatPending: true, repeatArmed: false }, false, 12);
  assert.deepEqual(next, { stake: 24, repeatPending: false, repeatArmed: false });
  // Vitória comum não desce abaixo da stake inicial.
  assert.equal(nextLadderAfterResult(ladder, true, 3).stake, 3);
});

test('sessão fecha no stop win com 2 vitórias limpas de US$ 3', () => {
  const sim = simWithLeaders({ R_10: 9, R_25: 5, R_50: 5, R_75: 5 });
  sim.startSession();
  assert.equal(sim.state.session.symbol, 'R_10');
  feed(sim, 'R_10', [9, 3, 3, 3]); // Over 2, final 3: vitória +1,215
  assert.equal(sim.state.session.pnl, 1.215);
  feed(sim, 'R_10', [9, 8, 8, 8]);
  assert.equal(sim.state.session, null);
  assert.equal(sim.state.sessions.length, 1);
  assert.equal(sim.state.sessions[0].endReason, 'stop_win');
  assert.equal(sim.state.sessions[0].pnl, 2.43);
  assert.equal(sim.state.stake, 3);
});

test('gatilho contra o filtro é bloqueado e contado, sem mexer na escada', () => {
  const sim = simWithLeaders({ R_10: 0, R_25: 5, R_50: 5, R_75: 5 });
  sim.startSession();
  assert.equal(sim.state.session.symbol, 'R_10'); // líder 0: só Under
  feed(sim, 'R_10', [9]); // gatilho Over contra o filtro
  assert.equal(sim.state.openTrade, null);
  assert.equal(sim.state.session.blocked, 1);
  assert.equal(sim.state.stake, 3);
  feed(sim, 'R_10', [0, 6, 6, 6]); // Under 7, final 6: vitória
  assert.equal(sim.state.trades.length, 1);
  assert.equal(sim.state.trades[0].won, true);
});

test('2 derrotas seguidas colocam em quarentena e trocam na mesma sessão', () => {
  const sim = simWithLeaders({ R_10: 9, R_25: 5, R_50: 0, R_75: 5 });
  sim.startSession();
  const first = sim.state.session.symbol;
  const trigger = first === 'R_10' ? 9 : 0;
  const losingFinal = first === 'R_10' ? 1 : 9; // Over final 1 perde; Under final 9 perde
  feed(sim, first, [trigger, 5, 5, losingFinal]); // perde US$ 3
  feed(sim, first, [trigger, 5, 5, losingFinal]); // perde US$ 6 -> quarentena
  assert.ok(sim.state.session, 'sessão continua');
  assert.deepEqual(sim.state.session.quarantined, [first]);
  assert.notEqual(sim.state.session.symbol, first);
  assert.equal(sim.state.stake, 12);
  // Quarentena expira no fim da sessão.
  sim.endSessionManually();
  sim.startSession();
  assert.deepEqual(sim.state.session.quarantined, []);
});

test('stop loss suave encerra e a escada atravessa para a próxima sessão', () => {
  const sim = simWithLeaders({ R_10: 9, R_25: 5, R_50: 5, R_75: 5 });
  sim.startSession();
  // Perde 3, ganha 6 (reavaliação não muda: só R_10 elegível), perde 3,
  // ganha 6, perde 3, perde 6... força o fechamento por PnL da sessão.
  sim.state.session.pnl = -14;
  feed(sim, 'R_10', [9, 5, 5, 1]); // perde US$ 3 -> -17 <= -15
  assert.equal(sim.state.session, null);
  assert.equal(sim.state.sessions[0].endReason, 'stop_loss');
  assert.equal(sim.state.stake, 6);
  sim.startSession();
  assert.equal(sim.state.session.startStake, 6);
});

test('operação aberta é anulada ao restaurar estado (recarregar a página)', () => {
  const sim = simWithLeaders({ R_10: 9, R_25: 5, R_50: 5, R_75: 5 });
  sim.startSession();
  feed(sim, 'R_10', [9, 5]);
  assert.ok(sim.state.openTrade);
  const restored = new Simulator({ restored: sim.serialize() });
  assert.equal(restored.state.openTrade, null);
  assert.equal(restored.state.stake, 3);
});

test('resumo agrega sessões, operações e recortes', () => {
  const sim = simWithLeaders({ R_10: 9, R_25: 5, R_50: 5, R_75: 5 });
  sim.startSession();
  feed(sim, 'R_10', [9, 3, 3, 3, 9, 3, 3, 3]);
  const summary = sim.summary();
  assert.equal(summary.sessions, 1);
  assert.equal(summary.stopWins, 1);
  assert.equal(summary.ops, 2);
  assert.equal(summary.wins, 2);
  assert.equal(summary.pnl, 2.43);
  assert.equal(summary.bySide.over.ops, 2);
  assert.equal(summary.bySymbol.R_10.ops, 2);
});

test('configurações migram defaults, persistem e respeitam stake máxima', () => {
  const old = simWithLeaders({ R_10: 9, R_25: 5, R_50: 5, R_75: 5 });
  const restoredOld = new Simulator({ restored: old.state });
  assert.equal(restoredOld.settings.initialStake, 3);
  assert.equal(restoredOld.settings.maxStake, 100000);

  const sim = simWithLeaders({ R_10: 9, R_25: 5, R_50: 5, R_75: 5 });
  sim.updateSettings({ initialStake: 1, payoutPct: 50, stopWin: 0.67, stopLoss: 5, maxStake: 8, repeatThresholdStake: 4 });
  assert.equal(sim.state.stake, 1); // escada zerada fora de sessão assume nova inicial
  const restored = new Simulator({ restored: sim.serialize() });
  assert.equal(restored.settings.payoutPct, 50);
  assert.equal(restored.settings.maxStake, 8);
  assert.equal(nextLadderAfterResult({ repeatPending: false, repeatArmed: false }, false, 8, restored.settings).stake, 8);
});

test('payout da entrada é preservado e stops novos valem na próxima sessão', () => {
  const sim = simWithLeaders({ R_10: 9, R_25: 5, R_50: 5, R_75: 5 });
  sim.startSession();
  feed(sim, 'R_10', [9]);
  sim.updateSettings({ payoutPct: 100, stopWin: 99, stopLoss: 99 });
  feed(sim, 'R_10', [3, 3, 3]);
  assert.equal(sim.state.trades[0].pnl, 1.215); // payout antigo da entrada
  assert.equal(sim.state.session.stopWin, 2);
  sim.endSessionManually();
  sim.startSession();
  assert.equal(sim.state.session.stopWin, 99);
});

test('troca manual e reiniciar escada preservam histórico', () => {
  const sim = simWithLeaders({ R_10: 9, R_25: 5, R_50: 0, R_75: 5 });
  sim.startSession();
  const first = sim.state.session.symbol;
  const other = first === 'R_10' ? 'R_50' : 'R_10';
  sim.changeSymbol(other);
  assert.equal(sim.state.session.symbol, other);
  assert.deepEqual(sim.state.session.quarantined, []);
  sim.state.stake = 24; sim.state.cyclePnl = -21;
  sim.endSessionManually();
  assert.equal(sim.state.sessions.length, 1);
  sim.resetLadder();
  assert.equal(sim.state.stake, 3);
  assert.equal(sim.state.cyclePnl, 0);
  assert.equal(sim.state.sessions.length, 1);
});

test('primeira entrada guarda força do gatilho na sessão e operação', () => {
  const sim = simWithLeaders({ R_10: 9, R_25: 5, R_50: 5, R_75: 5 });
  sim.startSession();
  feed(sim, 'R_10', [9, 3, 3, 3]);
  assert.ok(sim.state.session.firstTriggerStrength > 0);
  assert.equal(sim.state.trades[0].triggerStrength, sim.state.session.firstTriggerStrength);
});

test('descida automática em dois degraus cancela repetição quando fecha o ciclo', () => {
  const r = nextLadderAfterResult({ repeatPending: true, repeatArmed: false }, true, 12, DEFAULT_SETTINGS, { cyclePnl: -0.63 });
  assert.equal(r.stake, 6);
  assert.equal(r.autoDescent.secondStake, 3);
  const keep = nextLadderAfterResult({ repeatPending: true, repeatArmed: false }, true, 12, DEFAULT_SETTINGS, { cyclePnl: -13.53 });
  assert.equal(keep.stake, 12); assert.equal(keep.repeatArmed, true);
});
test('redução manual da próxima stake preserva ciclo e histórico', () => {
  const sim = new Simulator({ restored: { stake: 12, cyclePnl: -2.64, repeatPending: true, trades: [{ id: 1 }], sessions: [{ id: 1 }] } });
  sim.reduceNextStake();
  assert.equal(sim.state.stake, 6); assert.equal(sim.state.cyclePnl, -2.64);
  assert.equal(sim.state.trades.length, 1); assert.equal(sim.state.repeatPending, false);
});
test('rotação duplicada não quarentena o destino', () => {
  const digits = { R_10: Array(1000).fill(7), R_25: Array(1000).fill(7), R_50: Array(1000).fill(0), R_75: Array(1000).fill(7) };
  const sim = new Simulator({ seedDigits: digits });
  sim.startSession();
  const origin = sim.state.session.symbol;
  sim.state.session.quarantined.push(origin);
  sim.state.session.pendingSwitch = { reason: 'bad', origin, segmentId: sim.state.session.segmentId, token: 'tok' };
  sim.onTick(origin, 5); // executa a troca uma vez
  const dest = sim.state.session.symbol;
  assert.notEqual(dest, origin);
  assert.ok(!sim.state.session.quarantined.includes(dest));
});
