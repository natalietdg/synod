import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { ACTIONS, type ActionId } from "../core/actions.js";
import { DOCTRINES, type DoctrineId } from "../core/types.js";
import {
  decisionEpisodeSchema,
  outcomeSchema,
  VERDICTS,
  type DecisionEpisode,
  type Outcome,
  type Verdict,
} from "./episode.js";

/**
 * Persistence for Decision Episodes — an append-only event log.
 *
 * Nothing here ever edits or removes a line that was already written. An outcome, a
 * supersession and a revocation are all new events; current state is whatever you get
 * by replaying the log in order. That is the same discipline as a ledger: history is
 * evidence, and evidence you can rewrite is not evidence.
 *
 * Callers depend on this interface only, so the Postgres/JSONB implementation the plan
 * specifies (one table, JSONB payload) drops in later without touching a single caller.
 */
export interface DecisionStore {
  /** Opens an episode. Throws if the decisionId is already in the log. */
  append(episode: DecisionEpisode): void;
  /** The episode's state after replaying every event recorded for it. */
  get(decisionId: string): DecisionEpisode | undefined;
  /** Closes the episode with what reality did. Throws if unknown or already closed. */
  recordOutcome(decisionId: string, outcome: Outcome): DecisionEpisode;
  supersede(decisionId: string, bySupersedingId: string): DecisionEpisode;
  revoke(decisionId: string, at: string): DecisionEpisode;
  listByCounterparty(counterpartyId: string): DecisionEpisode[];
  stats(): DecisionStats;
  lensReliability(counterpartyId?: string): LensReliability[];
}

export interface DecisionStats {
  total: number;
  byVerdict: Record<Verdict, number>;
  outcomesRecorded: number;
  /** Synod judged but did not govern. */
  shadow: number;
  /** Synod's verdict was the one in force. */
  governing: number;
}

export interface LensReliability {
  doctrine: DoctrineId;
  episodes: number;
  agreedWithActual: number;
  rate: number;
}

const eventEnvelope = { at: z.string(), decisionId: z.string().min(1) };

/** One line of the log. Validated on the way in AND on the way out — the file is input. */
export const decisionEventSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("episode_created"), ...eventEnvelope, payload: decisionEpisodeSchema }),
  z.object({ kind: z.literal("outcome_recorded"), ...eventEnvelope, payload: outcomeSchema }),
  z.object({
    kind: z.literal("episode_superseded"),
    ...eventEnvelope,
    payload: z.object({ bySupersedingId: z.string().min(1) }),
  }),
  z.object({ kind: z.literal("episode_revoked"), ...eventEnvelope, payload: z.object({}) }),
]);
export type DecisionEvent = z.infer<typeof decisionEventSchema>;

const DEFAULT_LOG_PATH = fileURLToPath(new URL("../../data/decisions.jsonl", import.meta.url));

export class JsonlDecisionStore implements DecisionStore {
  readonly logPath: string;

  constructor(logPath: string = DEFAULT_LOG_PATH) {
    this.logPath = logPath;
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
  }

  append(episode: DecisionEpisode): void {
    const validated = decisionEpisodeSchema.parse(episode);
    if (this.replay().has(validated.decisionId)) {
      throw new Error(`Decision ${validated.decisionId} already exists — episodes are append-only`);
    }
    this.write({
      kind: "episode_created",
      at: validated.createdAt,
      decisionId: validated.decisionId,
      payload: validated,
    });
  }

  get(decisionId: string): DecisionEpisode | undefined {
    return this.replay().get(decisionId);
  }

  recordOutcome(decisionId: string, outcome: Outcome): DecisionEpisode {
    const validated = outcomeSchema.parse(outcome);
    const episode = this.require(decisionId);
    if (episode.outcome) {
      throw new Error(
        `Decision ${decisionId} already has an outcome (${episode.outcome.actualAction}) — ` +
          `record a superseding episode instead of overwriting one`,
      );
    }
    this.write({
      kind: "outcome_recorded",
      at: validated.recordedAt,
      decisionId,
      payload: validated,
    });
    return this.require(decisionId);
  }

  supersede(decisionId: string, bySupersedingId: string): DecisionEpisode {
    const episode = this.require(decisionId);
    if (episode.supersededBy) {
      throw new Error(`Decision ${decisionId} is already superseded by ${episode.supersededBy}`);
    }
    this.write({
      kind: "episode_superseded",
      at: new Date().toISOString(),
      decisionId,
      payload: { bySupersedingId },
    });
    return this.require(decisionId);
  }

  revoke(decisionId: string, at: string): DecisionEpisode {
    const episode = this.require(decisionId);
    if (episode.revokedAt) {
      throw new Error(`Decision ${decisionId} was already revoked at ${episode.revokedAt}`);
    }
    this.write({ kind: "episode_revoked", at, decisionId, payload: {} });
    return this.require(decisionId);
  }

  listByCounterparty(counterpartyId: string): DecisionEpisode[] {
    return [...this.replay().values()].filter(
      (episode) => episode.proposed.counterpartyId === counterpartyId,
    );
  }

  stats(): DecisionStats {
    const episodes = [...this.replay().values()];
    const byVerdict = Object.fromEntries(VERDICTS.map((v) => [v, 0])) as Record<Verdict, number>;
    let outcomesRecorded = 0;
    let shadow = 0;

    for (const episode of episodes) {
      byVerdict[episode.decision.verdict] += 1;
      if (episode.outcome) outcomesRecorded += 1;
      if (episode.shadow) shadow += 1;
    }

    return {
      total: episodes.length,
      byVerdict,
      outcomesRecorded,
      shadow,
      governing: episodes.length - shadow,
    };
  }

  /**
   * Per doctrine: over episodes that have an outcome, how often did that lens's own
   * top-scored action match the action actually taken?
   *
   * Product decision, so it is written down rather than left to the reader:
   *  - Only episodes with a recorded outcome count. An open episode has no answer yet.
   *  - The comparison is against `outcome.actualAction`, NOT the chair's recommendation —
   *    we are measuring the lens against reality, not against Synod agreeing with itself.
   *  - "Agreed" is exact action equality. A lens that says counter_hard when the caller
   *    countered soft did not agree; that strictness is what makes the number mean something.
   *  - A doctrine with no outcome-bearing episodes is omitted, not reported as 0% — no
   *    data and zero reliability are different claims.
   *
   * This is the seed of the longitudinal evidence the plan calls the moat: with enough
   * episodes this is where "Pressure overestimates walk-away risk with this supplier"
   * stops being a hunch.
   */
  lensReliability(counterpartyId?: string): LensReliability[] {
    const tally = new Map<DoctrineId, { episodes: number; agreedWithActual: number }>();

    for (const episode of this.replay().values()) {
      const outcome = episode.outcome;
      if (!outcome) continue;
      if (counterpartyId && episode.proposed.counterpartyId !== counterpartyId) continue;

      for (const judgment of episode.lensJudgments) {
        const row = tally.get(judgment.doctrine) ?? { episodes: 0, agreedWithActual: 0 };
        row.episodes += 1;
        if (topScoredAction(judgment.scores) === outcome.actualAction) row.agreedWithActual += 1;
        tally.set(judgment.doctrine, row);
      }
    }

    return DOCTRINES.flatMap((doctrine) => {
      const row = tally.get(doctrine);
      if (!row) return [];
      return [{ doctrine, ...row, rate: row.agreedWithActual / row.episodes }];
    });
  }

  private require(decisionId: string): DecisionEpisode {
    const episode = this.get(decisionId);
    if (!episode) throw new Error(`Unknown decisionId: ${decisionId}`);
    return episode;
  }

  private write(event: DecisionEvent): void {
    fs.appendFileSync(this.logPath, `${JSON.stringify(event)}\n`, "utf8");
  }

  /** Rebuild current state from the log. Re-read per call, so a second writer is never stale. */
  private replay(): Map<string, DecisionEpisode> {
    const state = new Map<string, DecisionEpisode>();
    if (!fs.existsSync(this.logPath)) return state;

    const lines = fs.readFileSync(this.logPath, "utf8").split("\n");
    lines.forEach((line, index) => {
      if (!line.trim()) return;
      let event: DecisionEvent;
      try {
        event = decisionEventSchema.parse(JSON.parse(line));
      } catch (cause) {
        throw new Error(`Corrupt event at ${this.logPath}:${index + 1}`, { cause });
      }
      applyEvent(state, event);
    });
    return state;
  }
}

/** The fold. Every event kind must leave the map in a state `get` can serve. */
function applyEvent(state: Map<string, DecisionEpisode>, event: DecisionEvent): void {
  if (event.kind === "episode_created") {
    state.set(event.decisionId, event.payload);
    return;
  }

  const current = state.get(event.decisionId);
  if (!current) {
    throw new Error(`Event ${event.kind} references unknown decisionId ${event.decisionId}`);
  }

  if (event.kind === "outcome_recorded") {
    state.set(event.decisionId, { ...current, outcome: event.payload });
  } else if (event.kind === "episode_superseded") {
    state.set(event.decisionId, { ...current, supersededBy: event.payload.bySupersedingId });
  } else if (event.kind === "episode_revoked") {
    state.set(event.decisionId, { ...current, revokedAt: event.at });
  }
}

/**
 * The action a lens argued hardest for. Ties break on ACTIONS order so the same log
 * always yields the same reliability number.
 */
function topScoredAction(scores: Partial<Record<ActionId, number>>): ActionId | undefined {
  let best: ActionId | undefined;
  let bestScore = -Infinity;
  for (const action of ACTIONS) {
    const score = scores[action];
    if (score === undefined) continue;
    if (score > bestScore) {
      best = action;
      bestScore = score;
    }
  }
  return best;
}
