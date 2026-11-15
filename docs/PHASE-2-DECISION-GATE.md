# Phase 2 — Synod as the decision gate

> **Synod is the decision gate for autonomous agents making consequential commitments.**
> It adversarially evaluates a proposed action, deterministically arbitrates competing
> considerations, records exactly why the action was permitted, and learns from what
> actually happened afterward.

Decided 2026-08-31. Supersedes the "commitment record" framing.

## The correction that defines this phase

**The commitment record is not the product. The commitment _gate_ is.**

A stored record alone makes Synod an auditable database — and Microsoft's Agent Governance
Toolkit (`allow / warn / deny / escalate / transform` + audit evidence) and Faktorist
(signed revocable mandates, spend caps, kill switches) are already building that layer.

What Synod uniquely does is sit **before** an economically meaningful action, force five
genuinely different decision doctrines to examine it, arbitrate deterministically, and
leave reproducible evidence of why the action was allowed.

**Static policy engines answer MAY we. Synod answers SHOULD we.**

```
        SYNOD                    deterministic policy
   SHOULD we do this?     →        MAY we do this?        →   execute
   (five lenses, chair)          (bounds, allowlists)
```

They compose. They don't compete.

## The unit of work: a Decision Episode

Not a recommendation. An episode that stays open until reality answers it.

```
context → mandate/constraints → available actions
  → five lens judgments → chair arbitration → permitted commitment
  → action actually taken → counterparty response → outcome
```

The commitment record is **one artifact produced by an episode**, not the episode itself.
That distinction is what turns "AI gives interesting advice" into "Synod governs
consequential decisions and learns whether its decision process was useful."

## Verdicts

`ALLOW` · `COUNTER` · `ESCALATE` · `REJECT`

- `ALLOW` — the chair's argmax is `accept` and the commitment is inside mandate bounds.
- `COUNTER` — the chair prefers a different action; the episode carries the counter terms.
- `REJECT` — the chair's argmax is `walk`.
- `ESCALATE` — outside mandate bounds, blocked by the risk gate, or the room is split
  hard enough that a machine shouldn't settle it. **Escalation is a first-class outcome,
  not a failure.**

## Storage — one table, JSONB, do not over-engineer

```
decision_id · created_at
input · terrain · mandate_version
lens_outputs · chair_result · math_hash
recommended_action · permitted_action · actual_action
counterparty_response · outcome · realized_utility
superseded_by · revoked_at
```

`actual_action` is load-bearing: without it you cannot distinguish *"Synod gave bad
advice"* from *"Synod gave good advice and the caller ignored it."*

**Why persistence is the whole moat:** today Synod has strong experimental evidence
(ablations, holdouts, ANAC baselines) and **zero longitudinal evidence**. Ablations say
"Synod beats configuration X in these experiments." Episodes eventually say *"over 9,481
real decisions, Hedge improved realized utility by 6.4% when counterparties exhibited
pattern X"* — and *"over 63 negotiations with this supplier, Pressure has overestimated
walk-away risk 71% of the time."* That is a different category of proof, and nobody can
copy it by prompting.

## MCP is the interface, not the distribution

Correction to the earlier plan: **agents are the caller; humans and companies are the
customer.** The MCP registry holds ~19,000 servers and Tier-1 SDKs see ~half a billion
downloads a month — "we have an MCP server" now reads like "we have a REST API."
Negotiation MCP servers already exist (AgentPact et al.).

So the listing needs a painfully specific reason to install:

> **Give autonomous agents a second opinion before they commit money or terms.**

`evaluate_commitment()` is the hero tool. The other six become supporting cast.

## Adoption: shadow mode first

Do **not** ask early users to let a new system touch real money.

```
Existing agent chooses ACCEPT.
Synod would have chosen COUNTER.
Actual outcome recorded later.
```

Synod controls nothing. After ~100 decisions: *"had Synod been controlling this agent,
estimated outcome would have improved by X."* Perfect fit for this codebase's
experimental DNA, and the honest path past agent-authority anxiety.

## Sequence

**Week 1 — make a decision persist.** `evaluate_commitment()` (mandate → council → chair
→ verdict → Decision Episode, everything persisted) and `record_outcome(decisionId, …)`.
The second call is critical; without it there is no learning loop.

**Week 2 — make it trustworthy to install.** TLS + domain. API-key auth. Quota and rate
limits (the model-spending endpoints are currently public GETs). Tests around chair
replay, math hash, deterministic mock path, schema validation, terrain routing, MCP tool
contracts. CI. And `npx synod verify` — passes with **no Qwen key**.

**Week 3 — make the value legible.** One landing page, one CTA ("Get API key"), one hero
example, one install command, one dashboard (decisions / accept-counter-escalate split /
outcomes observed / estimated surplus preserved), and instrumentation from install →
first decision → second decision → outcome recorded.

## Non-goals

- **No more war room.** It is the advertisement, not the product.
- **No third demo domain.**
- **No more research infrastructure.** 9,895 LOC, real Qwen calls, deterministic
  arbitration, SHA replay, two domains, ablations, holdouts, ANAC/Faratin, NegMAS bridge,
  MCP and real judged usage is already an absurd amount of validation machinery for a
  system that cannot remember user #1 after they leave. Diminishing returns.
- **No enterprise seats.** That is founder-led sales.

TLS, auth, rate limits, tests, analytics and persistence are not strategy decisions any
more — they are unfinished productionization.
