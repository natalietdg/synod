import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ACTIONS, type ActionId } from "../core/actions.js";
import { DOCTRINES, type DoctrineId } from "../core/types.js";
import type { DecisionEpisode, Outcome, Verdict } from "./episode.js";
import { JsonlDecisionStore } from "./store.js";

/** Every test gets its own temp log, so `data/` is never touched. */
function tempLogPath(): string {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), "synod-store-")), "decisions.jsonl");
}

function freshStore(): JsonlDecisionStore {
  return new JsonlDecisionStore(tempLogPath());
}

function scoresTopping(top: ActionId): Record<ActionId, number> {
  const scores = {} as Record<ActionId, number>;
  for (const action of ACTIONS) scores[action] = action === top ? 1 : 0;
  return scores;
}

function evenWeights(): Record<DoctrineId, number> {
  const weights = {} as Record<DoctrineId, number>;
  for (const doctrine of DOCTRINES) weights[doctrine] = 1 / DOCTRINES.length;
  return weights;
}

interface EpisodeOptions {
  decisionId: string;
  counterpartyId?: string;
  verdict?: Verdict;
  shadow?: boolean;
  /** doctrine -> the action that lens scored highest. */
  lensTops?: Partial<Record<DoctrineId, ActionId>>;
}

function makeEpisode(options: EpisodeOptions): DecisionEpisode {
  const lensTops = options.lensTops ?? { empathy: "accept" };
  return {
    decisionId: options.decisionId,
    createdAt: "2026-08-31T00:00:00.000Z",
    shadow: options.shadow ?? true,
    callerId: "test-caller",
    proposed: {
      counterpartyId: options.counterpartyId ?? "acme",
      terms: {
        annualValue: 120_000,
        termMonths: 24,
        upfrontDiscountPct: 0,
        autoRenewal: false,
        terminationNoticeDays: 30,
      },
      moveText: "",
    },
    mandateVersion: "v1",
    mandate: { version: "v1", maxAnnualValue: 200_000 },
    terrain: { infoConfidence: 0.5 },
    lensJudgments: Object.entries(lensTops).map(([doctrine, top]) => ({
      doctrine: doctrine as DoctrineId,
      scores: scoresTopping(top as ActionId),
      confidence: 0.7,
      rationale: `${doctrine} prefers ${top}`,
    })),
    chair: {
      weights: evenWeights(),
      recommendation: "counter_hard",
      blended: scoresTopping("counter_hard"),
      mathHash: "hash-" + options.decisionId,
      mathReplayed: true,
    },
    decision: {
      decisionId: options.decisionId,
      verdict: options.verdict ?? "COUNTER",
      recommendedAction: "counter_hard",
      primaryDriver: "battle",
      reason: "fixture",
      mandateCheck: { withinBounds: true, violations: [] },
      mathHash: "hash-" + options.decisionId,
    },
  };
}

function makeOutcome(actualAction: ActionId): Outcome {
  return {
    actualAction,
    counterpartyResponse: "",
    note: "",
    recordedAt: "2026-08-31T12:00:00.000Z",
  };
}

test("append then get round-trips the episode", () => {
  const store = freshStore();
  const episode = makeEpisode({ decisionId: "d1" });
  store.append(episode);
  assert.deepEqual(store.get("d1"), episode);
  assert.equal(store.get("nope"), undefined);
});

test("append rejects a duplicate decisionId", () => {
  const store = freshStore();
  store.append(makeEpisode({ decisionId: "d1" }));
  assert.throws(() => store.append(makeEpisode({ decisionId: "d1" })), /already exists/);
  assert.equal(fs.readFileSync(store.logPath, "utf8").trim().split("\n").length, 1);
});

test("recordOutcome appends an outcome that get() returns", () => {
  const store = freshStore();
  store.append(makeEpisode({ decisionId: "d1" }));
  const returned = store.recordOutcome("d1", makeOutcome("walk"));
  assert.equal(returned.outcome?.actualAction, "walk");
  assert.equal(store.get("d1")?.outcome?.actualAction, "walk");
  const kinds = fs
    .readFileSync(store.logPath, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line).kind);
  assert.deepEqual(kinds, ["episode_created", "outcome_recorded"]);
});

test("recordOutcome rejects a second outcome for the same episode", () => {
  const store = freshStore();
  store.append(makeEpisode({ decisionId: "d1" }));
  store.recordOutcome("d1", makeOutcome("accept"));
  assert.throws(() => store.recordOutcome("d1", makeOutcome("walk")), /already has an outcome/);
  assert.equal(store.get("d1")?.outcome?.actualAction, "accept");
});

test("recordOutcome throws on an unknown decisionId", () => {
  const store = freshStore();
  assert.throws(() => store.recordOutcome("ghost", makeOutcome("accept")), /Unknown decisionId/);
});

test("recordOutcome only appends — earlier log lines stay byte-identical", () => {
  const store = freshStore();
  store.append(makeEpisode({ decisionId: "d1" }));
  store.append(makeEpisode({ decisionId: "d2" }));
  const before = fs.readFileSync(store.logPath);

  store.recordOutcome("d1", makeOutcome("concede_term"));
  const after = fs.readFileSync(store.logPath);

  // The prefix is the whole earlier file, byte for byte — history was not rewritten.
  assert.deepEqual(after.subarray(0, before.length), before);
  assert.equal(after.length > before.length, true);
  assert.equal(
    after.toString("utf8").trim().split("\n").length,
    before.toString("utf8").trim().split("\n").length + 1,
  );
});

test("a fresh store replays the same state from the same file", () => {
  const logPath = tempLogPath();
  const writer = new JsonlDecisionStore(logPath);
  writer.append(makeEpisode({ decisionId: "d1", counterpartyId: "acme" }));
  writer.append(makeEpisode({ decisionId: "d2", counterpartyId: "globex" }));
  writer.recordOutcome("d2", makeOutcome("hold"));
  writer.supersede("d1", "d3");

  const reader = new JsonlDecisionStore(logPath);
  assert.deepEqual(reader.get("d1"), writer.get("d1"));
  assert.equal(reader.get("d1")?.supersededBy, "d3");
  assert.equal(reader.get("d2")?.outcome?.actualAction, "hold");
  assert.deepEqual(reader.stats(), writer.stats());
});

test("listByCounterparty returns only that counterparty's episodes", () => {
  const store = freshStore();
  store.append(makeEpisode({ decisionId: "d1", counterpartyId: "acme" }));
  store.append(makeEpisode({ decisionId: "d2", counterpartyId: "globex" }));
  store.append(makeEpisode({ decisionId: "d3", counterpartyId: "acme" }));

  assert.deepEqual(
    store.listByCounterparty("acme").map((e) => e.decisionId),
    ["d1", "d3"],
  );
  assert.deepEqual(store.listByCounterparty("nobody"), []);
});

test("stats counts totals, verdicts, outcomes, and shadow vs governing", () => {
  const store = freshStore();
  store.append(makeEpisode({ decisionId: "d1", verdict: "ALLOW", shadow: true }));
  store.append(makeEpisode({ decisionId: "d2", verdict: "COUNTER", shadow: false }));
  store.append(makeEpisode({ decisionId: "d3", verdict: "COUNTER", shadow: false }));
  store.append(makeEpisode({ decisionId: "d4", verdict: "ESCALATE", shadow: true }));
  store.recordOutcome("d2", makeOutcome("counter_hard"));

  assert.deepEqual(store.stats(), {
    total: 4,
    byVerdict: { ALLOW: 1, COUNTER: 2, ESCALATE: 1, REJECT: 0 },
    outcomesRecorded: 1,
    shadow: 2,
    governing: 2,
  });
});

test("supersede and revoke are recorded as events", () => {
  const store = freshStore();
  store.append(makeEpisode({ decisionId: "d1" }));
  assert.equal(store.supersede("d1", "d2").supersededBy, "d2");
  assert.throws(() => store.supersede("d1", "d9"), /already superseded/);

  assert.equal(store.revoke("d1", "2026-09-01T00:00:00.000Z").revokedAt, "2026-09-01T00:00:00.000Z");
  assert.throws(() => store.revoke("d1", "2026-09-02T00:00:00.000Z"), /already revoked/);
  assert.throws(() => store.revoke("ghost", "2026-09-01T00:00:00.000Z"), /Unknown decisionId/);

  const kinds = fs
    .readFileSync(store.logPath, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line).kind);
  assert.deepEqual(kinds, ["episode_created", "episode_superseded", "episode_revoked"]);
});

test("lensReliability scores each doctrine against the action actually taken", () => {
  const store = freshStore();

  // acme #1 — actually accepted. empathy said accept, battle said walk, war said accept.
  store.append(
    makeEpisode({
      decisionId: "a1",
      counterpartyId: "acme",
      lensTops: { empathy: "accept", battle: "walk", war: "accept" },
    }),
  );
  store.recordOutcome("a1", makeOutcome("accept"));

  // acme #2 — actually countered hard. only empathy called it.
  store.append(
    makeEpisode({
      decisionId: "a2",
      counterpartyId: "acme",
      lensTops: { empathy: "counter_hard", battle: "accept", war: "walk" },
    }),
  );
  store.recordOutcome("a2", makeOutcome("counter_hard"));

  // acme #3 — no outcome yet, so it must not move any number.
  store.append(
    makeEpisode({
      decisionId: "a3",
      counterpartyId: "acme",
      lensTops: { empathy: "walk", battle: "walk", war: "walk" },
    }),
  );

  // globex #1 — everyone called the walk.
  store.append(
    makeEpisode({
      decisionId: "g1",
      counterpartyId: "globex",
      lensTops: { empathy: "walk", battle: "walk", war: "walk" },
    }),
  );
  store.recordOutcome("g1", makeOutcome("walk"));

  assert.deepEqual(store.lensReliability(), [
    { doctrine: "empathy", episodes: 3, agreedWithActual: 3, rate: 1 },
    { doctrine: "battle", episodes: 3, agreedWithActual: 1, rate: 1 / 3 },
    { doctrine: "war", episodes: 3, agreedWithActual: 2, rate: 2 / 3 },
  ]);

  assert.deepEqual(store.lensReliability("acme"), [
    { doctrine: "empathy", episodes: 2, agreedWithActual: 2, rate: 1 },
    { doctrine: "battle", episodes: 2, agreedWithActual: 0, rate: 0 },
    { doctrine: "war", episodes: 2, agreedWithActual: 1, rate: 0.5 },
  ]);

  assert.deepEqual(store.lensReliability("nobody"), []);
});
