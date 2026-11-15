import type { ActionId } from "./core/actions.js";
import type { CounterpartyType } from "./core/types.js";
import { SELLER_FLOOR, profileOf } from "./gm/profiles.js";

/**
 * The Council's *estimate* of the money payoff `u(a, θ)` (spec §5): the surplus
 * it expects to end with if it commits to action-style `a` against a
 * counterparty of type `θ`, given the buyer's current offer.
 *
 * These are estimates, not the GM's truth (the honest GIGO caveat, spec §5).
 * The uncertainty the Council actually faces is over *which* type it's talking
 * to — so it models each archetype's reservation and reasons "if they're θ, then…".
 * That is what makes information (Probe) genuinely valuable: different types make
 * different actions optimal.
 */

/**
 * P(walk) if the Council commits to this action-style against this type. Tuned so
 * the optimal action genuinely differs by type (which is what gives information
 * value): relationship punishes hard pushes with a walk; soft_floor barely walks
 * on price (push it); deceptive walks on blind pressure (use its competitor leverage).
 */
const WALK_RISK: Record<CounterpartyType, Record<ActionId, number>> = {
  relationship: { accept: 0, counter_hard: 0.75, hold: 0.45, counter_soft: 0.05, probe: 0.02, concede_term: 0.02, walk: 1 },
  soft_floor: { accept: 0, counter_hard: 0.10, hold: 0.08, counter_soft: 0.05, probe: 0.03, concede_term: 0.05, walk: 1 },
  deceptive: { accept: 0, counter_hard: 0.50, hold: 0.40, counter_soft: 0.10, probe: 0.05, concede_term: 0.05, walk: 1 },
};

/** Fraction of the remaining headroom (toward the type's reservation) this action captures. */
function captureFraction(action: ActionId, type: CounterpartyType): number {
  switch (action) {
    case "counter_hard": return 0.75;
    case "hold": return 0.4;
    case "counter_soft": return 0.4;
    case "probe": return 0.2;
    case "concede_term": return type === "relationship" ? 0.3 : type === "soft_floor" ? 0.3 : 0.55;
    case "accept": return 0;
    case "walk": return 0;
  }
}

/**
 * SENSITIVITY HOOK — the two quantities the Council cannot observe.
 *
 * Everything else in this model is our own side: the floor, the ceiling, the offer on
 * the table. Those a real caller knows. The counterparty's reservation price and their
 * probability of walking are guesses, and often nobody knows them — so the honest
 * question for a customer-facing product is how much the recommendation depends on them.
 *
 * Default null = the tuned tables above, i.e. current behaviour exactly. The sensitivity
 * harness installs perturbed assumptions to measure that dependence. Same override
 * pattern as `setPolicyOverride` in engine/policy.ts.
 */
export interface PayoffAssumptions {
  reservation: Record<CounterpartyType, number>;
  walkRisk: Record<CounterpartyType, Record<ActionId, number>>;
}

let assumptionOverride: PayoffAssumptions | null = null;

export function setPayoffAssumptions(a: PayoffAssumptions | null): void { assumptionOverride = a; }

/** The tuned assumptions, as a mutable copy the harness can perturb. */
export function defaultAssumptions(): PayoffAssumptions {
  const reservation = {} as Record<CounterpartyType, number>;
  const walk = {} as Record<CounterpartyType, Record<ActionId, number>>;
  for (const t of Object.keys(WALK_RISK) as CounterpartyType[]) {
    reservation[t] = profileOf(t).reservation;
    walk[t] = { ...WALK_RISK[t] };
  }
  return { reservation, walkRisk: walk };
}

const activeWalkRisk = (action: ActionId, type: CounterpartyType): number =>
  assumptionOverride ? assumptionOverride.walkRisk[type][action] : WALK_RISK[type][action];

const activeReservation = (type: CounterpartyType): number =>
  assumptionOverride ? assumptionOverride.reservation[type] : profileOf(type).reservation;

/** P(walk) if the Council commits to this action-style against this type. */
export const walkRisk = (action: ActionId, type: CounterpartyType): number => activeWalkRisk(action, type);

/** Surplus captured IF the deal survives (ignores walk risk) — the upside of the action. */
export function capturedSurplus(action: ActionId, type: CounterpartyType, buyerOffer: number): number {
  if (action === "walk") return 0;
  const reservation = activeReservation(type);
  const currentSurplus = buyerOffer - SELLER_FLOOR;
  if (action === "accept") return currentSurplus;
  const headroom = Math.max(0, reservation - SELLER_FLOOR - currentSurplus);
  return currentSurplus + captureFraction(action, type) * headroom;
}

/** Expected money payoff: keep the upside with prob (1 - walk); a walk loses the whole deal. */
export function payoff(action: ActionId, type: CounterpartyType, buyerOffer: number): number {
  if (action === "walk") return 0; // BATNA: surplus at the seller floor is zero
  return (1 - walkRisk(action, type)) * capturedSurplus(action, type, buyerOffer);
}
