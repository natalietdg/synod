# Devpost submission — Synod

## Inspiration

Most agent societies assume disagreement is a problem to eliminate. They optimize for faster consensus, majority voting, or a single synthesized answer.

We started with a different question: what if disagreement is actually useful information?

In real decision-making, experts disagree because they notice different risks, incentives, and uncertainties. Collapsing those perspectives too early can throw away exactly the evidence needed to make a better decision.

Synod explores a different architecture: preserve disagreement until the very end, then let a deterministic chair resolve it into a single committed decision.

## What it does

Synod is an AI decision society: five independent specialist agents and a deterministic chair.

Each agent independently analyzes the same situation from a different strategic perspective. They debate by challenging each other's reasoning, but they never vote a winner into existence.

Instead, the chair reads the complete deliberation—agreements, disagreements, and successful objections—and commits the final decision. That decision is then converted into a coordinated operational plan with responsibilities assigned across the society.

The hero experience is a live War Room: five generals, each owning exactly one strategic lens, reasoning through a crisis in parallel while a neutral chair weighs the room and commits. Point the same architecture at a different domain and the generals become judges: we replayed the society against 4,277 real human negotiations from Stanford's CraigslistBargain corpus to test whether the architecture generalizes beyond the demo.

## How we built it

We designed Synod as a deterministic multi-agent reasoning pipeline rather than a conversational chatbot.

The agents aren't five personas on one model—each is a distinct decision procedure, and everything downstream of their reasoning is deterministic code, not a model: belief updates, the scoring engine, the chair's commitment, and the receipts. Models reason; code decides.

Each agent is prompted independently with its own doctrine, producing parallel first-pass judgments. Their arguments are exchanged through structured debate, where an agent may make small, bounded concessions when presented with stronger evidence—each concession is clamped in code and recorded on the round record, original score and revised score side by side, so revision is explicit and auditable, never vibes.

Instead of selecting a majority opinion, the entire deliberation is passed to a deterministic chair that makes the final commitment. Every intermediate judgment, challenge, and concession is recorded, and each round's decision is committed to a signed receipt—so the complete reasoning process can be inspected, and the chair's math re-run to identical bytes.

To evaluate the architecture, we built benchmark harnesses, ablation tests, and hold-out worlds—authored by a rival model (Claude) specifically so we couldn't overfit to them—and replayed the system against 4,277 real human negotiations from Stanford's CraigslistBargain corpus.

## Challenges we ran into

The biggest challenge wasn't getting multiple agents to talk—it was preventing them from collapsing into the same answer.

Creating genuinely independent perspectives required carefully separating prompts, preserving disagreement throughout deliberation, and ensuring the chair reasoned from the evidence instead of simply following the majority.

Evaluation was another major challenge. A single demo can always look convincing, so we invested significant effort building reproducible experiments, controlled benchmarks, and real-world replay pipelines to test whether the architecture generalized beyond hand-picked examples.

## Accomplishments that we're proud of

We're proud that Synod demonstrates a different way of building agent societies.

Rather than treating disagreement as noise, the system treats it as evidence that should be preserved until commitment.

We're also proud that the project doesn't stop at a compelling demo. Every major architectural claim is backed by reproducible experiments, ablation studies, and evaluation against both controlled scenarios and 4,277 real human negotiation transcripts—including hold-out worlds written by a rival model so the system couldn't be tuned to pass them.

Most importantly, Synod behaves like a genuine society: independent reasoning, structured disagreement, deterministic resolution, and coordinated execution.

## What we learned

Building multiple agents is relatively easy.

Building agents that genuinely think differently—and keeping those differences intact until a final decision—is much harder than we expected.

We also learned that demonstrating an AI system isn't enough. If we're making architectural claims, we need evaluation that isolates why the system works, not just whether it works. Designing those experiments ultimately became as important as building the agents themselves.

## What's next for Synod

We're expanding Synod from a working decision system—proven in one live domain and replayed against one real-world corpus—into a general decision architecture for AI systems.

Our next goals are to support additional decision domains, allow societies with configurable specialist roles, improve the chair's reasoning over larger deliberations, and evaluate the architecture across more real-world datasets.

Longer term, we want Synod to become a reusable framework for building transparent, auditable, and reproducible multi-agent decision systems where disagreement is preserved—not discarded—until the final commitment.
