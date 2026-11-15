import { COUNTERPARTY_TYPES, type Belief, type CounterpartyType } from "../core/types.js";
import type { ActionId } from "../core/actions.js";
import { GameMaster } from "../gm/gameMaster.js";
import { makeRng, OPENING_ASK, ROUND_CAP } from "../gm/profiles.js";
import { UNIFORM_PRIOR, updateBelief } from "../belief/update.js";
import { computeContext } from "../protocol/context.js";
import { deliberateRound } from "../protocol/round.js";
import { MockAgents } from "../agents/mock.js";
import { defaultAssumptions, setPayoffAssumptions, type PayoffAssumptions } from "../payoffs.js";
import type { RoundInput } from "../agents/index.js";

/**
 * ASSUMPTION SENSITIVITY — can Synod decide without being told what it cannot know?
 *
 * The engine is parameterised by two quantities a real caller cannot observe: the
 * counterparty's reservation price, and how likely each action is to make them walk.
 * If the chair's call holds while those wobble across a plausible range, a customer can
 * supply only the observable half and still get an answer — which is a self-serve
 * product. If the call flips constantly, every deployment needs bespoke calibration,
 * which is a consulting engagement wearing an API.
 *
 * So: hold the true world and the observable inputs fixed, perturb ONLY the Council's
 * beliefs about the unobservable half, and count how often the recommendation changes.
 * The GM reads its own profiles directly, so the world it plays is untouched — the
 * override reaches the Council's estimates and nothing else.
 *
 * Deterministic: the sweep's own RNG is seeded, so the whole table replays identically.
 */

/** How far the unobservable estimates are allowed to drift, as one dial.
 *  `pct` moves the reservation price; the same figure as a fraction moves each
 *  walk probability in absolute terms (10 => ±10% on price, ±0.10 on probability). */
export const DRIFT_LEVELS = [0, 5, 10, 20, 30] as const;

export interface ScenarioSensitivity {
  type: CounterpartyType;
  /** What the chair recommends under the tuned assumptions — the reference call. */
  baselineAction: ActionId;
  baselineConfidence: number;
  levels: LevelResult[];
}

export interface LevelResult {
  driftPct: number;
  /** Share of draws whose gated action matched the reference call. */
  stability: number;
  /** Every action the chair chose, most frequent first. */
  distribution: { action: ActionId; share: number }[];
  /** Share of draws the risk gate did not let execute. */
  escalationRate: number;
  confidenceMin: number;
  confidenceMax: number;
}

export interface SensitivityReport {
  draws: number;
  scenarios: ScenarioSensitivity[];
  /** Stability across all scenarios at each drift level — the headline row. */
  overall: { driftPct: number; stability: number }[];
}

/** Draw one perturbed assumption set: reservation ±pct%, each walk probability ±pct/100. */
function perturb(base: PayoffAssumptions, pct: number, rand: () => number): PayoffAssumptions {
  const spread = pct / 100;
  const jitter = () => 1 + (rand() * 2 - 1) * spread; // multiplicative, on price
  const nudge = () => (rand() * 2 - 1) * spread; // additive, on probability

  const reservation = {} as Record<CounterpartyType, number>;
  const walkRisk = {} as Record<CounterpartyType, Record<ActionId, number>>;

  for (const t of COUNTERPARTY_TYPES) {
    reservation[t] = base.reservation[t] * jitter();
    const row = {} as Record<ActionId, number>;
    for (const [action, p] of Object.entries(base.walkRisk[t]) as [ActionId, number][]) {
      // accept and walk are structural (0 and 1), not estimates — leave them alone.
      row[action] = p === 0 || p === 1 ? p : Math.max(0, Math.min(1, p + nudge()));
    }
    walkRisk[t] = row;
  }
  return { reservation, walkRisk };
}

/** The round-1 decision a commitment-gate caller actually receives: one situation in,
 *  one gated action out. Built exactly as the negotiation loop builds it. */
async function firstRoundInput(type: CounterpartyType, seed: number): Promise<RoundInput> {
  const gm = new GameMaster(type, seed);
  const move = await gm.open();
  const belief: Belief = updateBelief(UNIFORM_PRIOR, move.signals);
  const roundsLeft = ROUND_CAP - move.round + 1;
  return {
    round: move.round,
    move,
    history: [],
    belief,
    ctx: computeContext(belief, OPENING_ASK, roundsLeft, move.signals),
    buyerOffer: move.offer.price,
    councilAsk: OPENING_ASK,
  };
}

async function decide(input: RoundInput, type: CounterpartyType) {
  const decision = await deliberateRound(new MockAgents(), input, { scenarioId: `sens-${type}` });
  return {
    action: decision.gate.finalAction,
    confidence: decision.engine.confidence,
    executed: decision.gate.gate === "execute",
  };
}

export async function runSensitivity(draws = 150, seed = 20260905): Promise<SensitivityReport> {
  const base = defaultAssumptions();
  const scenarios: ScenarioSensitivity[] = [];

  for (const type of COUNTERPARTY_TYPES) {
    const input = await firstRoundInput(type, 4242);

    setPayoffAssumptions(null);
    const reference = await decide(input, type);

    const levels: LevelResult[] = [];
    for (const driftPct of DRIFT_LEVELS) {
      // One RNG per (type, level) so any cell can be replayed on its own.
      const rand = makeRng(seed + driftPct * 31 + type.length);
      const counts = new Map<ActionId, number>();
      let matched = 0;
      let held = 0;
      let confidenceMin = Infinity;
      let confidenceMax = -Infinity;

      for (let i = 0; i < draws; i++) {
        setPayoffAssumptions(perturb(base, driftPct, rand));
        const got = await decide(input, type);
        counts.set(got.action, (counts.get(got.action) ?? 0) + 1);
        if (got.action === reference.action) matched++;
        if (!got.executed) held++;
        confidenceMin = Math.min(confidenceMin, got.confidence);
        confidenceMax = Math.max(confidenceMax, got.confidence);
      }
      setPayoffAssumptions(null);

      levels.push({
        driftPct,
        stability: matched / draws,
        distribution: [...counts.entries()]
          .map(([action, n]) => ({ action, share: n / draws }))
          .sort((a, b) => b.share - a.share),
        escalationRate: held / draws,
        confidenceMin,
        confidenceMax,
      });
    }

    scenarios.push({
      type,
      baselineAction: reference.action,
      baselineConfidence: reference.confidence,
      levels,
    });
  }

  const overall = DRIFT_LEVELS.map((driftPct) => {
    const cells = scenarios.map((s) => s.levels.find((l) => l.driftPct === driftPct)!.stability);
    return { driftPct, stability: cells.reduce((a, b) => a + b, 0) / cells.length };
  });

  return { draws, scenarios, overall };
}

export function formatSensitivity(r: SensitivityReport): string {
  const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
  const out: string[] = [];

  out.push(`SYNOD — ASSUMPTION SENSITIVITY  ·  ${r.draws} draws per cell, seeded`);
  out.push("");
  out.push("Question: if a customer cannot supply the counterparty's reservation price or");
  out.push("walk probability, does the chair still reach the same call?");
  out.push("");

  for (const s of r.scenarios) {
    out.push(`── ${s.type}  ·  reference call: ${s.baselineAction} (confidence ${pct(s.baselineConfidence)})`);
    out.push("   drift   stable   held/escalated   confidence range   actions chosen");
    for (const l of s.levels) {
      const dist = l.distribution.map((d) => `${d.action} ${pct(d.share)}`).join(", ");
      out.push(
        `   ±${String(l.driftPct).padStart(2)}%   ${pct(l.stability).padStart(6)}   ` +
        `${pct(l.escalationRate).padStart(14)}   ` +
        `${pct(l.confidenceMin)}–${pct(l.confidenceMax)}`.padStart(17) +
        `   ${dist}`,
      );
    }
    out.push("");
  }

  out.push("── Overall stability by drift level");
  for (const o of r.overall) out.push(`   ±${String(o.driftPct).padStart(2)}%   ${pct(o.stability)}`);
  out.push("");
  out.push("Reading it: high stability means the observable half of the model carries the");
  out.push("decision and the guessed half does not — a customer can self-serve. Low stability");
  out.push("means the call is an artifact of numbers nobody can supply.");

  return out.join("\n");
}

if (process.argv[1]?.endsWith("sensitivity.ts")) {
  const draws = Number(process.env.SENS_N ?? 150);
  runSensitivity(draws)
    .then((r) => console.log(formatSensitivity(r)))
    .catch((e) => { console.error(e); process.exit(1); });
}
