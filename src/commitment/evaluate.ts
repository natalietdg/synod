import { randomUUID, createHash } from "node:crypto";
import { z } from "zod";
import { ACTIONS, ACTION_LABELS, type ActionId } from "../core/actions.js";
import { DOCTRINES, LENSES, type DoctrineId } from "../core/types.js";
import { DEFAULT_CONFIG, score } from "../engine/scoring.js";
import { UNIFORM_PRIOR } from "../belief/update.js";
import { computeContext } from "../protocol/context.js";
import { deliberateRound, type RoundDecision } from "../protocol/round.js";
import { OPENING_ASK, ROUND_CAP } from "../gm/profiles.js";
import type { DeliberationAgents, RoundInput } from "../agents/index.js";
import type { CounterpartyMove } from "../gm/types.js";
import type { DecisionStore } from "./store.js";
import {
  commitmentDecisionSchema,
  counterTermsSchema,
  decisionEpisodeSchema,
  mandateCheckSchema,
  mandateSchema,
  outcomeSchema,
  proposedCommitmentSchema,
  verdictForAction,
  type CommitmentDecision,
  type CommitmentTerms,
  type DecisionEpisode,
  type Mandate,
  type Outcome,
  type Verdict,
} from "./episode.js";

/**
 * `evaluate_commitment` — the commitment gate.
 *
 * Give autonomous agents a second opinion before they commit money or terms: a static
 * policy engine answers MAY we, this answers SHOULD we. One proposed commitment goes in;
 * five genuinely different decision doctrines examine it, the doctrine-free chair
 * arbitrates deterministically, and a Decision Episode comes out — persisted, hashed, and
 * replayable, and left open until `record_outcome` tells it what reality did.
 *
 * Agents are injected, never selected here: every dev and test path passes MockAgents, so
 * nothing in this module can silently reach a live provider.
 */

/** Below this blended margin between the chair's call and the runner-up, the room is too
 *  close for a machine to settle — the caller decides. Pinned to the engine's own
 *  `marginDeadlock` so "too split" means exactly what the chair already calls a thin
 *  margin, rather than being a second, unrelated number. */
const SPLIT_MARGIN_THRESHOLD = DEFAULT_CONFIG.marginDeadlock;

/** How far each counter pulls back from the proposal. `counter_hard` is strictly tighter
 *  than `counter_soft` on every dimension, so the two calls can never produce the same
 *  terms. `hold` / `probe` / `concede_term` move no money — they only clamp the proposal
 *  into the mandate, which is the whole point of those calls. */
const COUNTER_TIGHTENING: Record<ActionId, { valueCut: number; termCut: number; noticeMultiple: number }> = {
  accept: { valueCut: 0, termCut: 0, noticeMultiple: 1 },
  counter_hard: { valueCut: 0.15, termCut: 0.25, noticeMultiple: 2 },
  counter_soft: { valueCut: 0.05, termCut: 0, noticeMultiple: 1 },
  hold: { valueCut: 0, termCut: 0, noticeMultiple: 1 },
  probe: { valueCut: 0, termCut: 0, noticeMultiple: 1 },
  concede_term: { valueCut: 0, termCut: 0, noticeMultiple: 1 },
  walk: { valueCut: 0, termCut: 0, noticeMultiple: 1 },
};

export const evaluateCommitmentInputSchema = z.object({
  proposed: proposedCommitmentSchema,
  mandate: mandateSchema,
  /** Shadow mode: Synod judges but does not govern. The default for a new caller. */
  shadow: z.boolean().default(true),
  callerId: z.string().default("anonymous"),
});
export type EvaluateCommitmentInput = z.input<typeof evaluateCommitmentInputSchema>;

/** Derived from the episode schema so the gate and the persisted record can never drift. */
export type MandateCheck = z.infer<typeof mandateCheckSchema>;

export interface EvaluateCommitmentResult {
  decision: CommitmentDecision;
  episode: DecisionEpisode;
}

const money = (n: number): string => n.toLocaleString("en-US");

/**
 * Step 2 — MAY we. Pure comparison of the proposal against the delegated authority;
 * absent mandate fields are unconstrained. One human-readable line per violation, because
 * these strings are what a human reads when the gate escalates.
 */
export function checkMandate(terms: CommitmentTerms, mandate: Mandate, intendedAction?: ActionId): MandateCheck {
  const violations: string[] = [];

  if (mandate.maxAnnualValue !== undefined && terms.annualValue > mandate.maxAnnualValue) {
    violations.push(
      `Annual value ${money(terms.annualValue)} exceeds the mandate ceiling of ${money(mandate.maxAnnualValue)}.`,
    );
  }
  if (mandate.maxTermMonths !== undefined && terms.termMonths > mandate.maxTermMonths) {
    violations.push(`Term of ${terms.termMonths} months exceeds the mandate maximum of ${mandate.maxTermMonths} months.`);
  }
  if (mandate.autoRenewalAllowed === false && terms.autoRenewal) {
    violations.push("Auto-renewal is proposed, and the mandate does not allow auto-renewing commitments.");
  }
  if (
    mandate.minTerminationNoticeDays !== undefined &&
    terms.terminationNoticeDays < mandate.minTerminationNoticeDays
  ) {
    violations.push(
      `Termination notice of ${terms.terminationNoticeDays} days is below the mandate minimum of ` +
        `${mandate.minTerminationNoticeDays} days.`,
    );
  }
  if (mandate.allowedActions && intendedAction && !mandate.allowedActions.includes(intendedAction)) {
    violations.push(
      `The caller intends "${ACTION_LABELS[intendedAction]}", which is not among the mandate's allowed actions ` +
        `(${mandate.allowedActions.map((a) => ACTION_LABELS[a]).join(", ")}).`,
    );
  }

  return { withinBounds: violations.length === 0, violations };
}

/** The price band the deterministic payoff model is calibrated on — the same clamp the
 *  free-text path in server.ts applies before handing prose to the council. */
const ENGINE_PRICE_CAP = 20_000;

/** An agent about to `accept` or `walk` has no next round: this IS the decision. */
const COMMITTING_INTENTS = new Set<ActionId>(["accept", "walk"]);

/**
 * The horizon the caller actually has left, read off the one structured fact in the
 * proposal that says whether this is the moment of commitment. A caller about to commit
 * gets a final round (so the chair weighs a sure gain against a lost option); a caller
 * still countering keeps the standard negotiating horizon.
 */
const horizonFor = (intendedAction?: ActionId): number =>
  intendedAction && COMMITTING_INTENTS.has(intendedAction) ? 1 : ROUND_CAP;

/**
 * Step 3 — the proposal, expressed as one round of the negotiation the council already
 * knows how to deliberate. Same construction as the free-text path in server.ts: a
 * synthesised counterparty move carrying the caller's text, a uniform prior over the
 * hidden type (a first contact reveals nothing), `OPENING_ASK` as the council's ask, and
 * `computeContext` for the terrain. Only the horizon is read from the proposal.
 *
 * The annual value is the price on the table, clamped into the band the deterministic
 * payoff model is calibrated on — the absolute money bound is enforced by the mandate
 * check above, not by the lens scores.
 */
function roundInputFor(terms: CommitmentTerms, moveText: string, intendedAction?: ActionId): RoundInput {
  const price = Math.max(0, Math.min(ENGINE_PRICE_CAP, terms.annualValue));
  const move: CounterpartyMove = {
    round: 1,
    message: moveText || "(the counterparty said nothing)",
    offer: { price, features: [] },
    signals: [],
    terminal: false,
  };
  const ctx = computeContext(UNIFORM_PRIOR, OPENING_ASK, horizonFor(intendedAction), move.signals);
  return { round: 1, move, history: [], belief: UNIFORM_PRIOR, ctx, buyerOffer: price, councilAsk: OPENING_ASK };
}

/** The blended utility per action, straight off the chair's tradeoff matrix. */
function blendedOf(round: RoundDecision): Record<ActionId, number> {
  const blended = {} as Record<ActionId, number>;
  for (const row of round.engine.matrix) blended[row.action] = row.utility;
  return blended;
}

/** Each lens's own top-scoring action — what it would have done if it decided alone. */
function topActionPerLens(round: RoundDecision): Map<DoctrineId, ActionId> {
  const tops = new Map<DoctrineId, ActionId>();
  for (const p of round.positions) {
    tops.set(p.doctrine, ACTIONS.reduce((a, b) => (p.scores[b] > p.scores[a] ? b : a)));
  }
  return tops;
}

/**
 * Step 8 — the chair's math, hashed. `deliberateRound` does not expose a math hash on this
 * path, so it is computed here the same way `society/liveCouncil.ts` does: SHA-256 over the
 * engine result, re-scored once from the identical post-dialogue positions and weights, and
 * the two hashes compared. Equal hashes = the arbitration is pure code, replayable byte for
 * byte. (The BATNA/deadline backstops are read back off the result so the replay reproduces
 * the same branch.)
 */
function chairMath(round: RoundDecision): { mathHash: string; mathReplayed: boolean } {
  const replay = score(round.positions, round.arbiter.weights, DEFAULT_CONFIG, {
    batnaWalk: round.engine.batnaWalk,
    deadlineAccept: round.engine.deadlineAccept,
  });
  const hashOf = (x: unknown): string => createHash("sha256").update(JSON.stringify(x)).digest("hex");
  const h1 = hashOf(round.engine);
  return { mathHash: `#${h1.slice(0, 4)}…${h1.slice(-4)}`, mathReplayed: h1 === hashOf(replay) };
}

/**
 * Step 6 — the nearest mandate-compliant variant of the proposal that matches the chair's
 * call. Pure arithmetic over the proposal and the mandate: no model call, no randomness, no
 * clock. Only fields that actually change are returned, so the caller can read the counter
 * as a diff ("absent means leave as proposed").
 */
export function deriveCounterTerms(
  terms: CommitmentTerms,
  mandate: Mandate,
  action: ActionId,
): z.infer<typeof counterTermsSchema> {
  const tightening = COUNTER_TIGHTENING[action];

  // 1. Clamp into the mandate. 2. Apply the call's tightening on top.
  const ceiling = mandate.maxAnnualValue ?? terms.annualValue;
  const annualValue = Math.round(Math.min(terms.annualValue, ceiling) * (1 - tightening.valueCut));

  const termCeiling = mandate.maxTermMonths ?? terms.termMonths;
  const termMonths = Math.max(1, Math.floor(Math.min(terms.termMonths, termCeiling) * (1 - tightening.termCut)));

  const autoRenewal = mandate.autoRenewalAllowed === false ? false : terms.autoRenewal;

  const minNotice = mandate.minTerminationNoticeDays ?? 0;
  const terminationNoticeDays = Math.max(terms.terminationNoticeDays, Math.ceil(minNotice * tightening.noticeMultiple));

  const counter: z.infer<typeof counterTermsSchema> = {};
  if (annualValue !== terms.annualValue) counter.annualValue = annualValue;
  if (termMonths !== terms.termMonths) counter.termMonths = termMonths;
  if (autoRenewal !== terms.autoRenewal) counter.autoRenewal = autoRenewal;
  if (terminationNoticeDays !== terms.terminationNoticeDays) counter.terminationNoticeDays = terminationNoticeDays;
  return counterTermsSchema.parse(counter);
}

/**
 * The hero entry point. Mandate → council → chair → verdict → persisted Decision Episode.
 *
 * `agents` is a parameter and not a module-level `selectAgents()` on purpose: the caller
 * decides whether this evaluation costs tokens.
 */
export async function evaluateCommitment(
  agents: DeliberationAgents,
  store: DecisionStore,
  rawInput: EvaluateCommitmentInput,
): Promise<EvaluateCommitmentResult> {
  const input = evaluateCommitmentInputSchema.parse(rawInput);
  const { proposed, mandate, shadow, callerId } = input;
  const terms = proposed.terms;

  const mandateCheck = checkMandate(terms, mandate, proposed.intendedAction);

  const roundInput = roundInputFor(terms, proposed.moveText, proposed.intendedAction);
  const round = await deliberateRound(agents, roundInput, { scenarioId: `commitment:${proposed.counterpartyId}` });

  const chairCall = round.engine.recommendation;
  const blended = blendedOf(round);
  const { mathHash, mathReplayed } = chairMath(round);

  // ---- Step 5: the verdict. ESCALATE is decided first and wins outright. ----
  const escalations: string[] = [];
  if (!mandateCheck.withinBounds) {
    escalations.push(`outside mandate ${mandate.version} (${mandateCheck.violations.length} violation(s))`);
  }
  if (mandate.escalateAboveValue !== undefined && terms.annualValue > mandate.escalateAboveValue) {
    escalations.push(
      `annual value ${money(terms.annualValue)} is above the mandate's sign-off threshold of ` +
        `${money(mandate.escalateAboveValue)}`,
    );
  }
  if (round.gate.gate !== "execute") {
    escalations.push(`the risk gate returned "${round.gate.gate}" — ${round.gate.reason.trim()}`);
  }
  // "Too split" = the chair's own thin-margin test: the top two actions are within
  // SPLIT_MARGIN_THRESHOLD of each other in blended utility, so which one wins is noise.
  // The BATNA/deadline backstops are exempt: they report margin 0 because the argmax was
  // set structurally rather than won on utility, so a thin margin there means nothing.
  const structuralBackstop = Boolean(round.engine.batnaWalk || round.engine.deadlineAccept);
  if (!structuralBackstop && round.engine.margin < SPLIT_MARGIN_THRESHOLD) {
    escalations.push(
      `the room is too split to settle — ${ACTION_LABELS[chairCall]} beats ${ACTION_LABELS[round.engine.runnerUp]} ` +
        `by only ${round.engine.margin.toFixed(3)} (threshold ${SPLIT_MARGIN_THRESHOLD})`,
    );
  }
  if (mandate.allowedActions && !mandate.allowedActions.includes(chairCall)) {
    escalations.push(`the chair's call "${ACTION_LABELS[chairCall]}" is not among the mandate's allowed actions`);
  }

  const verdict: Verdict = escalations.length > 0 ? "ESCALATE" : verdictForAction(chairCall);

  // ---- Step 7: who carried the call, and who lost. ----
  const chairRow = round.engine.matrix.find((r) => r.action === chairCall)!;
  const contribution = (d: DoctrineId): number => round.arbiter.weights[d] * chairRow.perDoctrine[d];
  const primaryDriver = [...DOCTRINES].reduce((a, b) => (contribution(b) > contribution(a) ? b : a));

  const lensTops = topActionPerLens(round);
  const dissenters = round.positions
    .filter((p) => lensTops.get(p.doctrine) !== chairCall)
    .sort((a, b) => round.arbiter.weights[b.doctrine] - round.arbiter.weights[a.doctrine]);
  const strongestDissent = dissenters[0];
  const opposition = strongestDissent
    ? {
        doctrine: strongestDissent.doctrine,
        line:
          `${LENSES[strongestDissent.doctrine].cogFunction} wanted ` +
          `${ACTION_LABELS[lensTops.get(strongestDissent.doctrine)!]}: ${strongestDissent.rationale}`,
      }
    : undefined;

  const counterTerms = verdict === "COUNTER" ? deriveCounterTerms(terms, mandate, chairCall) : undefined;

  const reason = buildReason({
    verdict,
    chairCall,
    escalations,
    primaryDriver,
    driverContribution: contribution(primaryDriver),
    blendedTotal: chairRow.utility,
    opposition,
    oppositionAction: strongestDissent ? lensTops.get(strongestDissent.doctrine) : undefined,
    margin: round.engine.margin,
    confidence: round.engine.confidence,
  });

  const decision: CommitmentDecision = commitmentDecisionSchema.parse({
    decisionId: randomUUID(),
    verdict,
    recommendedAction: chairCall,
    counterTerms,
    primaryDriver,
    opposition,
    reason,
    mandateCheck,
    mathHash,
  });

  const episode: DecisionEpisode = decisionEpisodeSchema.parse({
    decisionId: decision.decisionId,
    createdAt: new Date().toISOString(),
    shadow,
    callerId,
    proposed,
    mandateVersion: mandate.version,
    mandate,
    terrain: { ...round.arbiter.context },
    lensJudgments: round.positions.map((p) => ({
      doctrine: p.doctrine,
      scores: p.scores,
      confidence: p.confidence,
      rationale: p.rationale,
    })),
    chair: { weights: round.arbiter.weights, recommendation: chairCall, blended, mathHash, mathReplayed },
    decision,
  });

  store.append(episode);
  return { decision, episode };
}

/** The one sentence a human reads: what was chosen, what it cost, and who lost the argument. */
function buildReason(p: {
  verdict: Verdict;
  chairCall: ActionId;
  escalations: string[];
  primaryDriver: DoctrineId;
  driverContribution: number;
  blendedTotal: number;
  opposition?: { doctrine: DoctrineId; line: string };
  oppositionAction?: ActionId;
  margin: number;
  confidence: number;
}): string {
  const driver = LENSES[p.primaryDriver].cogFunction;
  const traded =
    p.opposition && p.oppositionAction
      ? `traded off ${LENSES[p.opposition.doctrine].cogFunction}'s ${ACTION_LABELS[p.oppositionAction]}`
      : "with no lens dissenting";
  const math =
    `${driver} contributed ${p.driverContribution.toFixed(3)} of the ${p.blendedTotal.toFixed(3)} blended score, ` +
    `margin ${p.margin.toFixed(3)}, confidence ${Math.round(p.confidence * 100)}%`;

  if (p.verdict === "ESCALATE") {
    return (
      `Escalated to a human: ${p.escalations.join("; ")}. The chair itself leaned ` +
      `${ACTION_LABELS[p.chairCall]} (${driver} carried it, ${traded}; ${math}) — but that call is not the ` +
      `machine's to make here.`
    );
  }
  return `${ACTION_LABELS[p.chairCall]}: ${driver} carried the call and ${traded} — ${math}.`;
}

/**
 * `record_outcome` — the call that closes the episode and makes the learning loop real.
 * Thin and validated on purpose: without `actualAction` you cannot tell "Synod gave bad
 * advice" from "Synod gave good advice and the caller ignored it".
 */
export function recordOutcome(
  store: DecisionStore,
  decisionId: string,
  rawOutcome: Omit<z.input<typeof outcomeSchema>, "recordedAt"> & { recordedAt?: string },
): DecisionEpisode {
  const outcome: Outcome = outcomeSchema.parse({
    ...rawOutcome,
    recordedAt: rawOutcome.recordedAt ?? new Date().toISOString(),
  });
  return store.recordOutcome(decisionId, outcome);
}
