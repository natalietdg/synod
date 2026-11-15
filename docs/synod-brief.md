# Synod — Technical Brief

**A decision gate for AI agents about to commit real money.**

Synod takes a commitment an autonomous agent is about to make, forces five structurally different decision procedures to evaluate it, arbitrates between them in deterministic code rather than in a model, and returns a verdict with a reproducible record of why. The five procedures genuinely disagree, because each one optimises a different quantity over the same payoff model.

| | |
|---|---|
| **Status** | Working system |
| **Users** | 0 |
| **Revenue** | $0 |
| **Codebase** | 7,547 LOC across 54 files |
| **Model** | Qwen via DashScope |

---

## The thesis — divide the decision, not the labour

Most multi-agent systems split up *tasks*: one agent researches, one writes, one reviews. Synod splits up *judgment*. Five agents each own exactly one criterion of a decision and are the only party who speaks for it, so their conflict is structural rather than stylistic.

This is the answer to the obvious objection, "why not one model with five personas?" Three of the five are pure code with no model call at all. The Bayesian belief update, the expected-value-of-information calculation, and the minimax downside are arithmetic. A persona can be talked out of its position; an argmax cannot.

> **What Synod does that a policy engine does not.** Spend caps, allowlists and mandate bounds decide whether an action is *permitted*. Synod compares the commercial alternatives — accept, counter, probe, or walk — under explicit payoff and uncertainty assumptions, and says which one it prefers and how confidently. The two compose rather than compete.
>
> Stated narrowly on purpose. "We assess judgment, others only check limits" is too broad a claim: pre-execution risk checks on agent payments already exist as a product category.

---

## What it does

### 1. The commitment gate — the product

An agent proposes a commitment: annual value, term length, discount, auto-renewal, termination notice, plus whatever the counterparty actually said. Synod evaluates it against the caller's delegated mandate, runs the council, and returns one of four verdicts along with the full reasoning trace. The unit of work is a **Decision Episode**, which stays open until reality answers it.

```
context → mandate/constraints → available actions
  → five lens judgments → chair arbitration → permitted commitment
  → action actually taken → counterparty response → outcome
```

The `actual_action` field is load-bearing. Without it you cannot distinguish "Synod gave bad advice" from "Synod gave good advice and the caller ignored it," and the learning loop has nothing to learn from.

### 2. The negotiation war room — the demonstration

A full multi-round negotiation against a Game Master holding one of three hidden counterparty types. The council never sees the true type; it maintains a belief distribution and updates it each round from visible tells.

A strict information boundary is enforced in code: the council only ever receives a counterparty move, and the Game Master only ever receives an encoded council move. The deliberation, weights, and scoring matrix never cross.

---

## The decision pipeline

There is exactly one place money is computed. All five lenses, the information-value calculation, and the independent validator all call it. That is what makes the disagreement real instead of five prompts arguing.

### 1. The payoff primitive

Expected money if you commit to action *a* against a counterparty of hidden type *θ*.

```
u(a, θ) = (1 − walk(a, θ)) · captured(a, θ, offer)
captured  = (offer − FLOOR) + captureFraction(a, θ) · headroom
headroom  = reservation(θ) − FLOOR − (offer − FLOOR)
u(walk, ·) = 0                    ← BATNA is the zero point
```

The tables are tuned so the optimal action genuinely differs by type. A hard counter carries 0.75 walk risk against a relationship-oriented type but 0.10 against a soft floor. That asymmetry is what gives information a price.

*Source: `src/payoffs.ts`*

### 2. Belief — naive Bayes over three hidden types

The posterior at round *t* becomes the prior at *t+1*.

```
b′(θ) ∝ b(θ) · Π_c L[θ][c]
infoConfidence = 1 − H(b)/ln 3        ← diffuse 0, resolved 1
```

A disclosed competitor has likelihood 0.90 under the deceptive type and 0.05 under the other two, so one tell nearly collapses the belief.

*Source: `src/belief/update.ts`*

### 3. The situation vector

Six scalars, all derived from visible state only, all clamped to [0,1].

```
trustEst · infoConfidence · reversibility = roundsLeft/CAP
exposure = (ask − FLOOR)/(CEIL − FLOOR)
adversarialSignal = P(deceptive) + hardening · roundsLeft
```

*Source: `src/protocol/context.ts`*

### 4. Bounded adaptive policy

Three lenses each own one tuning parameter, computed as a transparent linear function of the situation and then clamped. The reasoning layer may fill these slots; it cannot reach outside the bounds or edit the algorithms.

This bounding applies to the three tuning parameters only. It is not an end-to-end determinism guarantee in live mode — see the note under Architecture.

```
λ  (Hedge)     0.7 + 0.45·exposure − 0.2·rev + 0.15·(1−rev)   ∈ [0.5, 1.0]
EVI threshold  480 − 360·unsure·timeToUse − 120·adversarial    ∈ [70, 520]
γ  (Pressure)  0.6 + 0.1·(4 − roundsLeft)                      ∈ [0.5, 1.0]
```

*Source: `src/engine/policy.ts`*

### 5. Five lenses, one shared triple

Each action gets a belief-weighted capture, walk probability, and expected value. Every lens is a different functional of that same triple, then rescaled into [−1, 1] so no lens can outshout another by using bigger numbers.

```
Pressure   γ·capture[a] + (1−γ)·ev[a]
Frame      0.3·capture[a] − 900·walk[a]
Hedge      λ·(−1200·walk[a]) + (1−λ)·scaled_ev[a]
Trust      u(a, argmax_θ b(θ))            ← point estimate, not the mixture
Probe      ev[a], with a hard switch on EVI > threshold
```

Information value is a proper one-step lookahead, not a heuristic:

```
EVI = max(0, Σ_o P(o)·max_a EU[a | b(θ|o)] − max_a EU[a | b])
probe iff EVI > threshold AND a round remains to use what it reveals
```

*Source: `src/agents/mock.ts`, `src/belief/evi.ts`*

### 6. The chair — a weighting, not a vote

Five linear logits over the situation, softmaxed into weights that sum to one, then a single blend and an argmax. The room can split three-to-one-to-one and the chair can still land somewhere else, which is provably not a vote.

```
U(a)       = Σ_d w_d · s_d(a)
margin     = U(a₁) − U(a₂)
dispersion = √( Σ_d w_d · (s_d(a*) − U(a*))² )
confidence = σ(6·margin − 4·dispersion)
deadlock   = margin < 0.08  ∨  dispersion > 0.45
```

Confidence is not asserted by a model. It falls out as the logistic of "clear win" minus "internal conflict," so a winner that barely scraped through, or one the room hated, reports low confidence automatically.

*Source: `src/engine/scoring.ts`*

### 7. Independent validator, then the risk gate

A separate module computes the pure expected-value argmax, ignoring every lens, and reports the money price of overriding it. It flags; it never decides. Giving it a veto would make "maximise EV" the silent sixth doctrine that wins every deadlock.

```
Δ = EV(ev_optimal) − EV(recommendation)

gate rules, in order:
  confidence < 0.5 or deadlock, on an irreversible commit  → BLOCK
  |Δ| > 250 on a committing action                          → ESCALATE
  exposure ≥ 0.7 and confidence < 0.7                       → ESCALATE
  reversible actions                                        → always execute
```

Every gated decision emits an HMAC-signed receipt.

*Source: `src/quant/quant.ts`, `src/dotto/gate.ts`*

---

## The council — each seat owns exactly one criterion

The mapping from general to lens is a bijection: every lens has precisely one owner, and removing an owner removes a capability from the council rather than just a voice. Remove the Probe seat and the council loses reconnaissance entirely. The historical figures are reputational shorthand for a documented disposition, not a claim about anything they said.

| Seat | Lens | Owns the question | Operationalised as |
|---|---|---|---|
| Patton | Pressure | What move creates the most advantage right now? | Immediate utility, discounted future |
| Zhukov | Frame | What game are we really playing? | Long-horizon utility weighted against walk risk |
| Eisenhower | Trust | Why are they acting this way? | Best response to the Bayesian posterior over type |
| Sun Tzu | Probe | What small action would teach us the most? | Expected value of information vs. its cost |
| Kutuzov | Hedge | What happens if we're wrong? | Minimax on downside and walk exposure |

After the decision is made, the same five seats decompose its *execution* into an operational order. Reconnaissance goes to the Probe owner, the back-channel to the Trust owner, contingency to Hedge, and so on. Each division is drafted by the seat whose faculty argued for it, and the result is one signed multi-part order.

---

## Output — four verdicts, and escalation is a first-class one

- **ALLOW** — the chair's argmax is to accept and the commitment sits inside mandate bounds.
- **COUNTER** — the chair prefers a different action. The episode carries the counter terms.
- **ESCALATE** — outside mandate bounds, blocked by the risk gate, or the room is split hard enough that a machine should not settle it.
- **REJECT** — the chair's argmax is to walk away.

---

## Architecture — a deterministic spine with a model layer bolted on top

```
INTERFACES
  HTTP + SSE (25 routes) · MCP server (9 tools) · NegMAS bridge · CLI harness

MODEL LAYER — swappable, defaults to offline
  MockAgents (deterministic, no key) ⇄ QwenAgents (qwen-max / qwen-turbo)

DETERMINISTIC ENGINE — never a model call
  belief update → EVI pricing → bounded policy → five lens scorings
  → chair weighting → argmax → BATNA / deadline backstops
  → EV validator → risk gate → HMAC-signed receipt

PERSISTENCE
  Append-only Decision Episode log — interface ready for Postgres/JSONB
```

The model layer is a single interface with two implementations selected by an environment variable. The entire system runs offline with no API key, which is why the whole thing is testable and reproducible without spending tokens.

**On determinism, precisely.** Two different claims get confused here, so to be explicit about which one holds:

- **Mock path — end-to-end deterministic.** `npm run reproduce` runs `MockAgents` exclusively and asserts two identical runs produce byte-identical output. Same inputs, same bytes, every time.
- **Live path — deterministic *after* model output.** Qwen supplies the lens score vectors and the chair weights. Everything downstream of that — the blend, the argmax, the confidence, the validator, the gate — is the same arithmetic in both modes and is fully auditable. But the model output itself is not repeatable, so a live run is not reproducible end to end.

The honest formulation is that Synod moves the non-determinism to a single, inspectable boundary and computes everything after it. That is a weaker claim than "reproducible decisions," and it is the true one.

---

## Interfaces — four ways in, one engine behind all of them

| Surface | Detail |
|---|---|
| **HTTP** | 25 Express routes including a server-sent-events stream for live deliberation, plus `/api/commitment/evaluate`, `/outcome` and `/stats` |
| **MCP** | 9 registered tools with Zod schemas over stdio: `list_scenarios`, `negotiate`, `run_ab_comparison`, `run_ablation`, `get_receipts`, `describe_council`, `draft_operational_order`, `evaluate_commitment`, `record_outcome` |
| **Python bridge** | `POST /api/bridge/decide`, called from inside a real NegMAS negotiation mechanism |
| **CLI harness** | Tournament, A/B, ablation, hold-out, calibration, and `npm run reproduce` |

---

## Evidence

- **Determinism on the mock path, verifiable in one command.** `npm run reproduce` prints the commit under evaluation and the commit that froze the hold-out worlds, regenerates every exhibit from fixed seeds, and runs the A/B twice asserting the two runs are byte-identical. It exits non-zero on any violation. If the scoring were narrated by a model rather than computed, this check would fail. It does not certify live runs — see the determinism note under Architecture.
- **Ablation.** Mechanisms can be removed individually and the same seeded scenarios rerun, so a causal claim about any one component is testable rather than asserted.
- **Held-out worlds.** Scenarios on a fixed seed schedule (`7919·(w+1) + i·997`) disjoint from the tuning suite, with matched pairs per arm and losses published alongside wins.
- **External baselines.** Time-dependent negotiation tactics from the ANAC literature (Faratin, Sierra, Jennings), explicitly not authored here, plus a live bridge into NegMAS running against library agents rather than home-made opponents.
- **Signed receipts.** Every gated decision produces an HMAC-signed receipt over the decision record.
- **Single-agent baseline.** A fair comparison arm using the same model, the same action space, and a diffuse prior.

> **The honest gap.** All of this is *experimental* evidence. There is zero *longitudinal* evidence, because there are no users yet. Ablations say Synod beats configuration X under these conditions. Episodes would eventually say something categorically stronger, and nobody can copy that by prompting — but it takes real decisions and real time to accumulate.

---

## Adjacent landscape

Stated because its absence would look naive, not because it has been independently verified. The specific vendor claims below come from third-party research and should be checked before anyone relies on them.

| Category | Named examples | Relationship to Synod |
|---|---|---|
| Autonomous negotiation, end to end | Pactum | Competes on the commercial outcome. Sells a complete workflow into enterprise procurement, integrated ahead of purchase-order issuance. Proves the market exists; also proves buyers may want a product, not an engine. |
| Pre-execution risk checks on agent payments | t54 / Trustline | Assesses counterparty legitimacy, payment-address history, service health. Adjacent but different: trustworthiness of the counterparty, not the commercial merits of the terms. |
| Agent payment rails and spend limits | Skyfire | Complementary infrastructure rather than a competitor. |
| Runtime agent governance | Galileo Agent Control | Generic allow/block controls, open-source. Means a free alternative already exists for the broad governance framing. |
| Evaluation and trace retention | LangSmith | "Evaluate your agent and keep its decisions" is not on its own a differentiator. |

**The honest read.** The market is real and Synod's engineering is credible within it. What is *not* established is demand for a standalone decision component as opposed to a complete negotiation product.

---

## Engineering

| Item | Detail |
|---|---|
| Language | TypeScript, ESM, run under tsx — no build step |
| Size | 7,547 LOC across 54 files in `src/`, 3,811 lines in `public/` |
| Runtime deps | express · openai · zod · zod-to-json-schema · dotenv · @modelcontextprotocol/sdk · @natalietdg/dotto |
| Frontend | Vanilla JS, five script tags, no framework, no build |
| Models | Qwen via DashScope, two tiers — qwen-max for judgment, qwen-turbo for the parallel lens scorings |
| Measured cost | ≈ $0.001 per war-room run, ≈ $0.03 per full negotiation demo |
| Deployment | Alibaba Cloud ECS, GitHub Actions on push to master, pm2, health check on `/api/meta` |
| Tests | One suite, covering the decision store |

---

## State of play — what exists, and what does not

| Capability | State | Note |
|---|---|---|
| Decision engine | **Built** | Deterministic, reproducible, ablatable |
| Commitment gate + episode store | **Built** | Evaluate, record outcome, stats, append-only log |
| MCP server | **Built** | 9 tools, smoke and agent-demo harnesses |
| Live demo UI | **Built** | Deployed to ECS; no public domain attached yet |
| Persistence backend | *Partial* | JSONL today; interface is clean for a Postgres/JSONB swap |
| Test coverage & CI | *Partial* | One test suite; CI runs deploy only, no test job |
| Authentication | **None** | No API keys anywhere in `src/` |
| Rate limits & quotas | **None** | Model-spending routes are open GETs |
| Billing | **None** | No pricing exists in any file |
| Users | **None** | Nobody has installed it |

---

## Diligence — things a buyer or a first customer will ask about

- **No licence.** There is no `LICENSE` file and no `license` field in `package.json`. Cheap to fix, awkward to fix under time pressure.
- **A personal-namespace dependency.** The risk gate depends on `@natalietdg/dotto`, an MIT-licensed package published under the author's own npm scope. It either gets vendored in or included in any sale, and that needs stating explicitly.
- **Hackathon provenance.** The project was built for the Qwen Cloud Global AI Hackathon. The competition terms should be read for any IP or licence grant before an asset sale.
- **Open model-spending endpoints.** Several routes call DashScope and bill the owner's account, with no auth in front of them. This is a live liability the moment the deployment gets any traffic.
- **Single-box deployment.** One ECS instance, no queue, no horizontal path.

---

## Open questions

These are the questions this brief is attached to. The first is a feasibility question that gates all the others, and it is currently unanswered.

### Question 0 · Feasibility — where does the payoff model come from?

Synod's engine is parameterised by counterparty reservation values, walk-risk tables, and signal likelihoods, all tuned for a synthetic negotiation world. A real customer can supply the observable half: their own floor, ceiling, deadline, alternatives, and acceptable terms. They cannot supply the hidden half — the supplier's true reservation price and probability of walking away. Often nobody knows those.

So the question is whether Synod can produce a useful recommendation from observable facts, stated preferences, and explicitly uncertain *ranges*, rather than requiring someone to invent precise supplier probabilities.

- If the recommendation holds across plausible ranges, there is a self-serve product.
- If it flips constantly, escalation is the correct output but there may be too little decided value left to sell.
- If each customer needs bespoke calibration, it is a consulting engagement, which is ruled out by the no-founder-led-sales constraint.

**This is testable today**, for free, on the deterministic mock path: perturb the hidden-half parameters across plausible ranges and measure how often the chair's chosen action changes. Everything below stays hypothetical until that number exists.

### Question 1 · Goal — what does "sell" mean for Synod right now?

- **A. First paying customer.** Optimise for revenue: API keys, metering, billing, a landing page with a price on it.
- **B. Fundable or acquirable proof.** Optimise for evidence and narrative rather than the invoice. No billing infrastructure yet.
- **C. Licence the engine.** Sell it as an embeddable, self-hosted component rather than a hosted service.
- **D. Sell the software outright.** An asset sale of the whole codebase.

*Current lean: A or D. An earlier working assumption — that these two share roughly four weeks of identical work — is weaker than it looked. A first customer needs a trustworthy workflow; an asset buyer needs a transferable, comprehensible product and evidence it saves real build effort. Billing infrastructure serves the first far more than the second. Pre-revenue asset listings also face low price ceilings on the public marketplaces, which is a listing condition, not a valuation.*

### Question 2 · Wedge — which wedge should the first paying motion run on?

- **A. Replay audit first.** A customer brings past decisions; Synod replays them and reports what it would have recommended and why. Cheap and honest. Note the limit: a logged decision does not contain the counterfactual. If you accepted at $10k and Synod says counter at $9k, the record cannot tell you whether the supplier would have accepted $9k. Three separable things get conflated here — a **replay audit** (what Synod would have said), a **simulated delta** (estimated benefit under a stated counterparty model, produced by Synod's own assumptions and therefore circular as evidence of Synod's value), and a **measured improvement** (requires a live comparison). Only the first is deliverable today. Sell the diagnostic, not savings that cannot yet be established.
- **B. Shadow mode first.** Install it, let it judge alongside the existing agent, accumulate a delta over roughly a hundred real decisions. Honest and low-anxiety, but the sales cycle is a quarter long.
- **C. Gate first, charge on day one.** Fastest to revenue, but it asks strangers to let a new system block real commitments with no evidence yet.

### Question 3 · Buyer — who is the landing page written for?

- **A. AI-native teams shipping transacting agents.** Procurement bots, deal desks, freight booking, ad buying, marketplace repricers. Self-serve reachable, already feel the anxiety, small budgets.
- **B. Solo builders and small ops teams** running agents on their own money. Cheapest to reach, lowest contract value, fastest feedback.
- **C. Ops and finance owners** at companies piloting agents. Highest willingness to pay, but it usually needs a conversation.

*Hard constraint worth stating up front: no founder-led sales. Any motion that requires synchronous person-to-person selling is out, which rules out the highest-leverage path of selling into agent-platform vendors as their governance layer.*

---

*Prepared 5 September 2026. All figures read from source at time of writing.*
