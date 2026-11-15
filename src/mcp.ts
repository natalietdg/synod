import "dotenv/config";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { selectAgents } from "./agents/index.js";
import { GameMaster } from "./gm/gameMaster.js";
import { runNegotiation } from "./protocol/loop.js";
import { runAbComparison } from "./harness/ab.js";
import { runAblation } from "./harness/ablation.js";
import { receiptStore } from "./dotto/store.js";
import { SUITE, getEntry } from "./suite.js";
import { LENSES, DOCTRINES } from "./core/types.js";
import { ACTION_LABELS } from "./core/actions.js";
import { runWarPlan, DIVISIONS } from "./society/warplan.js";
import { QwenAgents } from "./agents/qwen.js";
import { MockAgents } from "./agents/mock.js";
import { mandateSchema, outcomeSchema, proposedCommitmentSchema } from "./commitment/episode.js";
import { JsonlDecisionStore } from "./commitment/store.js";
import { evaluateCommitment, recordOutcome } from "./commitment/evaluate.js";

/**
 * Synod as an MCP server (spec S5-4): any MCP-capable agent can convene the council
 * as a tool. The caller gets the gated decision trail and the signed receipts — the
 * same auditable record the UI renders, machine-readable.
 *
 * Run: `npm run mcp` (stdio transport). Register in an MCP client as:
 *   { "command": "npx", "args": ["tsx", "src/mcp.ts"], "cwd": "<repo>" }
 */

const server = new McpServer({ name: "synod", version: "0.1.0" });
const agents = selectAgents(); // deterministic mock by default; LLM_PROVIDER=qwen for live

const text = (value: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
});

server.registerTool(
  "list_scenarios",
  {
    title: "List negotiation scenarios",
    description:
      "The three hidden counterparty types Synod is evaluated against — the recurring " +
      "shapes of an adversary who hides what they hold (a relationship that walks if " +
      "bullied, a soft surface over a firm red line, a bluffer who fakes leverage).",
    inputSchema: {},
  },
  async () =>
    text(
      SUITE.map((s) => ({
        id: s.id,
        title: s.title,
        punishes: s.punishes,
        whenToUse: s.whenToUse,
      })),
    ),
);

server.registerTool(
  "negotiate",
  {
    title: "Convene the council",
    description:
      "Run one full council negotiation against the chosen counterparty type. " +
      "Returns the terminal outcome plus the per-round decision trail: belief over " +
      "hidden type, lens weights, challenge exchange (with any causal concession), " +
      "engine recommendation, gate decision, and the signed receipt for every round.",
    inputSchema: {
      scenario: z
        .string()
        .describe(`Scenario id — one of: ${SUITE.map((s) => s.id).join(", ")}`),
      seed: z.number().int().optional().describe("Optional RNG seed (default: the scenario's fixed seed)"),
    },
  },
  async ({ scenario, seed }) => {
    const entry = getEntry(scenario);
    if (!entry) {
      return text({ error: `Unknown scenario "${scenario}". Use one of: ${SUITE.map((s) => s.id).join(", ")}` });
    }
    const gm = new GameMaster(entry.type, seed ?? entry.seed);
    const result = await runNegotiation(agents, gm, entry.id, entry.type);
    return text({
      scenario: entry.id,
      hiddenType: entry.type,
      outcome: {
        dealSurvived: result.terminal.dealSurvived,
        surplusCaptured: result.terminal.surplusCaptured,
        summary: result.terminal.outcome,
        trustFinal: result.terminal.trustFinal,
      },
      rounds: result.rounds.map((r) => ({
        round: r.round,
        counterparty: { offer: r.counterpartyMove.offer, signals: r.counterpartyMove.signals },
        belief: r.beliefAfter,
        challenge: r.challenges.map((c) => ({
          from: c.from,
          against: c.against,
          text: c.text,
          contested: c.contested,
          concession:
            c.revisedScore !== undefined
              ? { originalScore: c.originalScore, revisedScore: c.revisedScore }
              : undefined,
        })),
        weights: r.arbiter.weights,
        recommendation: r.engine.recommendation,
        confidence: r.engine.confidence,
        gate: r.gate.gate,
        sent: r.councilMove.action,
        receipt: r.receipt,
      })),
    });
  },
);

server.registerTool(
  "run_ab_comparison",
  {
    title: "A/B: strong single agent vs Synod",
    description:
      "Run the controlled comparison — a strong single-stance baseline vs the full " +
      "council, identical Game Master and seed schedule, N seeds per hidden type. " +
      "Returns mean ± σ surplus and deal rates. The headline: the baseline closes 0% " +
      "against the deceptive type; Synod closes 100%.",
    inputSchema: {
      nSeeds: z.number().int().min(1).max(50).optional().describe("Seeds per type (default 10)"),
    },
  },
  async ({ nSeeds }) => text(await runAbComparison(agents, { nSeeds: nSeeds ?? 10 })),
);

server.registerTool(
  "run_ablation",
  {
    title: "Ablation study",
    description:
      "Remove one architectural component at a time (causal challenge, EVI probe " +
      "trigger, terrain-weighted Arbiter, the council itself via single-lens collapse) " +
      "and re-run the suite on identical seeds. Honest nulls included.",
    inputSchema: {
      nSeeds: z.number().int().min(1).max(50).optional().describe("Seeds per type (default 10)"),
    },
  },
  async ({ nSeeds }) => text(await runAblation(agents, nSeeds ?? 10)),
);

server.registerTool(
  "get_receipts",
  {
    title: "Signed decision receipts",
    description:
      "The tamper-evident audit log: every round of every negotiation this session, " +
      "cryptographically signed — recommendation, weights, confidence, EV divergence, gate.",
    inputSchema: {},
  },
  async () => text({ receipts: receiptStore.getAll() }),
);

server.registerTool(
  "describe_council",
  {
    title: "Describe the council",
    description:
      "The five cognitive lenses (worldview, owned question, failure mode) and the " +
      "doctrine-free Arbiter — Synod's society in one card.",
    inputSchema: {},
  },
  async () =>
    text({
      thesis: "Most agent societies divide labor. This one divides judgment.",
      lenses: DOCTRINES.map((d) => ({
        id: d,
        name: LENSES[d].cogFunction,
        persona: LENSES[d].name,
        owns: LENSES[d].question,
        coreBelief: LENSES[d].coreBelief,
        failureMode: LENSES[d].failureMode,
      })),
      arbiter:
        "Doctrine-free. Reads the terrain (trust, info confidence, adversarial signal, " +
        "exposure) — never the council's arguments — and weights the lenses by what the " +
        "situation demands, not by who argued best.",
    }),
);

server.registerTool(
  "draft_operational_order",
  {
    title: "Draft the operational order (multi-division)",
    description:
      "The complex task the society accomplishes after it decides: a multi-division " +
      "operational order. The council first decides the directive against the chosen " +
      "scenario; then the task is DECOMPOSED into divisions (security, intelligence, " +
      "food & logistics, medical & rescue, reconstruction) and each is ASSIGNED to the " +
      "general whose doctrine fits, who drafts it live. Requires LLM_PROVIDER=qwen.",
    inputSchema: {
      scenario: z.string().describe(`Scenario id — one of: ${SUITE.map((s) => s.id).join(", ")}`),
      seed: z.number().int().optional().describe("Optional seed (default: the scenario's fixed seed)"),
    },
  },
  async ({ scenario, seed }) => {
    const entry = getEntry(scenario);
    if (!entry) return text({ error: `Unknown scenario "${scenario}".` });
    if (!process.env.DASHSCOPE_API_KEY) {
      return text({ error: "draft_operational_order needs live Qwen — set LLM_PROVIDER=qwen and DASHSCOPE_API_KEY." });
    }
    // Decide first (the directive every division serves), then draft the divisions.
    const gm = new GameMaster(entry.type, seed ?? entry.seed);
    const result = await runNegotiation(agents, gm, entry.id, entry.type);
    const directive = ACTION_LABELS[result.rounds[0]!.engine.recommendation];
    const move = result.rounds[0]!.counterpartyMove.message;
    const plan = await runWarPlan(new QwenAgents(), { directive }, move);
    return text({
      scenario: entry.id,
      directive,
      divisions: DIVISIONS.map((d) => d.title),
      order: plan.sections,
      authored: `${plan.authored}/${plan.sections.length} divisions filed`,
    });
  },
);

// ---------------------------------------------------------------------------------------
// The commitment gate (Phase 2). `evaluate_commitment` is the hero tool; everything above
// is supporting cast. Episodes persist to the append-only decision log, so a caller's
// second call can be compared against what actually happened after the first.
// ---------------------------------------------------------------------------------------

const decisionStore = new JsonlDecisionStore();

// The gate runs on the deterministic mock unless this process was explicitly configured
// live (LLM_PROVIDER=qwen) — a second opinion should not cost tokens by surprise.
const gateAgents = agents.kind === "qwen" ? agents : new MockAgents();

server.registerTool(
  "evaluate_commitment",
  {
    title: "Evaluate a commitment before making it",
    description:
      "Give autonomous agents a second opinion before they commit money or terms. " +
      "A static policy engine answers MAY we; this answers SHOULD we. The proposed " +
      "commitment is checked against your mandate, then five genuinely different decision " +
      "doctrines examine it and a doctrine-free chair arbitrates deterministically. Returns " +
      "ALLOW / COUNTER / ESCALATE / REJECT with the counter terms, the lens that carried the " +
      "call, the strongest dissent, and a replayable hash of the chair's arithmetic. The " +
      "Decision Episode is persisted and stays open until you call record_outcome.",
    inputSchema: {
      proposed: proposedCommitmentSchema.describe(
        "The deal on the table: counterpartyId, terms (annualValue, termMonths, " +
          "upfrontDiscountPct, autoRenewal, terminationNoticeDays), the counterparty's own " +
          "words, and the action your agent intended on its own (enables shadow mode).",
      ),
      mandate: mandateSchema.describe(
        "The delegated authority you are acting under. Absent fields are unconstrained. " +
          "`version` is pinned onto the episode so a later mandate change cannot rewrite history.",
      ),
      shadow: z
        .boolean()
        .optional()
        .describe("True (default): Synod judges but does not govern. False: the verdict is in force."),
      callerId: z.string().optional().describe("Who is asking — the join key for per-caller learning."),
    },
  },
  async ({ proposed, mandate, shadow, callerId }) => {
    try {
      const { decision, episode } = await evaluateCommitment(gateAgents, decisionStore, {
        proposed,
        mandate,
        shadow,
        callerId,
      });
      return text({
        ...decision,
        chair: {
          weights: episode.chair.weights,
          blended: episode.chair.blended,
          mathReplayed: episode.chair.mathReplayed,
        },
        terrain: episode.terrain,
        lensJudgments: episode.lensJudgments.map((l) => ({
          lens: LENSES[l.doctrine].cogFunction,
          doctrine: l.doctrine,
          rationale: l.rationale,
          confidence: l.confidence,
        })),
        nextStep: `Call record_outcome with decisionId "${decision.decisionId}" once reality answers.`,
      });
    } catch (err) {
      return text({ error: (err as Error).message });
    }
  },
);

server.registerTool(
  "record_outcome",
  {
    title: "Close the episode with what actually happened",
    description:
      "Report what the agent ACTUALLY did and what came of it. This is the half that makes " +
      "the gate learn: without `actualAction` you cannot tell 'Synod gave bad advice' from " +
      "'Synod gave good advice and the caller ignored it'. Append-only — an episode's " +
      "outcome is recorded once.",
    inputSchema: {
      decisionId: z.string().describe("The decisionId returned by evaluate_commitment."),
      outcome: outcomeSchema
        .omit({ recordedAt: true })
        .describe(
          "actualAction (what you did, which may differ from the recommendation), the " +
            "counterparty's response, the terms finally settled, and realizedUtility " +
            "(signed value vs. the originally proposed terms; positive = Synod's path paid).",
        ),
    },
  },
  async ({ decisionId, outcome }) => {
    try {
      const episode = recordOutcome(decisionStore, decisionId, outcome);
      return text({
        decisionId: episode.decisionId,
        recommendedAction: episode.decision.recommendedAction,
        actualAction: episode.outcome?.actualAction,
        followedSynod: episode.decision.recommendedAction === episode.outcome?.actualAction,
        realizedUtility: episode.outcome?.realizedUtility,
        stats: decisionStore.stats(),
      });
    } catch (err) {
      return text({ error: (err as Error).message });
    }
  },
);

await server.connect(new StdioServerTransport());
