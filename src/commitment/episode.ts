import { z } from "zod";
import { ACTIONS } from "../core/actions.js";
import { DOCTRINES } from "../core/types.js";

/**
 * The Decision Episode — Synod's unit of work in the commitment-gate product.
 *
 * An episode is NOT a recommendation. It opens when an agent proposes a consequential
 * commitment and stays open until reality answers it:
 *
 *   context → mandate → lens judgments → chair → permitted commitment
 *          → action actually taken → counterparty response → outcome
 *
 * The commitment record is one artifact the episode produces, not the episode itself.
 * That is the difference between advice and a system of record — and `actualAction` is
 * the field that earns it: without it you cannot tell bad advice from ignored advice.
 */

/** What the gate returns. ESCALATE is a first-class outcome, not a failure mode. */
export const VERDICTS = ["ALLOW", "COUNTER", "ESCALATE", "REJECT"] as const;
export type Verdict = (typeof VERDICTS)[number];

/** The delegated authority the caller is acting under. Absent fields are unconstrained. */
export const mandateSchema = z.object({
  version: z.string(), // pinned per episode, so a later mandate change can't rewrite history
  maxAnnualValue: z.number().positive().optional(),
  maxTermMonths: z.number().int().positive().optional(),
  autoRenewalAllowed: z.boolean().optional(),
  minTerminationNoticeDays: z.number().int().nonnegative().optional(),
  allowedActions: z.array(z.enum(ACTIONS)).optional(),
  /** Above this value the gate escalates even when every bound is satisfied. */
  escalateAboveValue: z.number().positive().optional(),
});
export type Mandate = z.infer<typeof mandateSchema>;

/** The deal terms on the table — what the caller's agent is about to commit to. */
export const commitmentTermsSchema = z.object({
  annualValue: z.number().nonnegative(),
  termMonths: z.number().int().positive(),
  upfrontDiscountPct: z.number().min(0).max(100).default(0),
  autoRenewal: z.boolean().default(false),
  terminationNoticeDays: z.number().int().nonnegative().default(0),
});
export type CommitmentTerms = z.infer<typeof commitmentTermsSchema>;

export const proposedCommitmentSchema = z.object({
  counterpartyId: z.string().min(1), // the join key that makes per-counterparty learning possible
  terms: commitmentTermsSchema,
  /** The counterparty's own words, if the caller has them — the lenses read this. */
  moveText: z.string().max(2000).default(""),
  /** What the caller's agent decided on its own. Enables shadow mode. */
  intendedAction: z.enum(ACTIONS).optional(),
});
export type ProposedCommitment = z.infer<typeof proposedCommitmentSchema>;

/** One lens's judgment, carried verbatim from the council so the episode is auditable. */
export const lensJudgmentSchema = z.object({
  doctrine: z.enum(DOCTRINES),
  scores: z.record(z.enum(ACTIONS), z.number()),
  confidence: z.number().min(0).max(1),
  rationale: z.string(),
});

/** The chair's arbitration — deterministic, and hashed so it can be replayed byte-for-byte. */
export const chairResultSchema = z.object({
  weights: z.record(z.enum(DOCTRINES), z.number()),
  recommendation: z.enum(ACTIONS),
  blended: z.record(z.enum(ACTIONS), z.number()),
  mathHash: z.string(),
  mathReplayed: z.boolean(),
});

export const mandateCheckSchema = z.object({
  withinBounds: z.boolean(),
  violations: z.array(z.string()),
});

/** Only the fields the chair wants changed — absent means "leave as proposed". */
export const counterTermsSchema = commitmentTermsSchema.partial();

/** What `evaluate_commitment` hands back to the caller. */
export const commitmentDecisionSchema = z.object({
  decisionId: z.string(),
  verdict: z.enum(VERDICTS),
  recommendedAction: z.enum(ACTIONS),
  counterTerms: counterTermsSchema.optional(),
  primaryDriver: z.enum(DOCTRINES), // the lens that carried the call
  opposition: z.object({ doctrine: z.enum(DOCTRINES), line: z.string() }).optional(),
  reason: z.string(),
  mandateCheck: mandateCheckSchema,
  mathHash: z.string(),
});
export type CommitmentDecision = z.infer<typeof commitmentDecisionSchema>;

/** How the episode was closed by reality. */
export const outcomeSchema = z.object({
  /** What the caller ACTUALLY did — may differ from the recommendation. */
  actualAction: z.enum(ACTIONS),
  counterpartyResponse: z.string().max(2000).default(""),
  /** Terms finally agreed, if any. */
  settledTerms: commitmentTermsSchema.partial().optional(),
  /** Signed value vs. the originally proposed terms. Positive = Synod's path paid. */
  realizedUtility: z.number().optional(),
  note: z.string().max(1000).default(""),
  recordedAt: z.string(),
});
export type Outcome = z.infer<typeof outcomeSchema>;

export const decisionEpisodeSchema = z.object({
  decisionId: z.string(),
  createdAt: z.string(),
  /** Shadow mode: Synod judges but does not govern. The default for a new caller. */
  shadow: z.boolean().default(true),
  callerId: z.string().default("anonymous"),

  proposed: proposedCommitmentSchema,
  mandateVersion: z.string(),
  mandate: mandateSchema,
  /** The situation read the chair weighted by — infoConfidence, exposure, etc. */
  terrain: z.record(z.string(), z.number()),

  lensJudgments: z.array(lensJudgmentSchema),
  chair: chairResultSchema,
  decision: commitmentDecisionSchema,

  outcome: outcomeSchema.optional(),
  supersededBy: z.string().optional(),
  revokedAt: z.string().optional(),
});
export type DecisionEpisode = z.infer<typeof decisionEpisodeSchema>;

/**
 * The chair speaks in ACTIONS; the gate speaks in verdicts. This is the whole mapping —
 * kept in one place because it is a product decision, not an implementation detail.
 *
 * ESCALATE is decided BEFORE this mapping (mandate violation, risk-gate block, or a room
 * too split for a machine to settle), so it never appears here.
 */
export function verdictForAction(action: (typeof ACTIONS)[number]): Verdict {
  if (action === "accept") return "ALLOW";
  if (action === "walk") return "REJECT";
  return "COUNTER"; // counter_hard/soft, hold, probe, concede_term — all "not on these terms, not yet"
}
