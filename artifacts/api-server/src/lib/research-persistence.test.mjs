import assert from "node:assert/strict";
import test from "node:test";
import { SourcePersistenceError, persistSourceBundle } from "./research-persistence.ts";

function createMemoryStore({ failAt } = {}) {
  let committed = [];
  const transaction = async (operation) => {
    const pending = [];
    const tx = {
      saveOpportunity: async (row) => {
        if (failAt === "opportunity") throw new Error("database error");
        const saved = { ...row, id: "opportunity-1" };
        pending.push(["opportunity", saved]);
        return saved;
      },
      saveSource: async (row) => {
        if (failAt === "source") throw new Error("database error");
        const saved = { ...row, id: "source-1" };
        pending.push(["source", saved]);
        return saved;
      },
      saveEvidence: async (row) => {
        if (failAt === "evidence") throw new Error("database error");
        const saved = { ...row, id: "evidence-1" };
        pending.push(["evidence", saved]);
        return saved;
      },
    };
    const result = await operation(tx);
    committed = pending;
    return result;
  };
  return { transaction, rows: () => committed };
}

test("persists source metadata and evidence excerpts atomically", async () => {
  const store = createMemoryStore();
  const result = await persistSourceBundle(() => store.transaction(async (tx) => {
    const opportunity = await tx.saveOpportunity({ title: "Page title" });
    const source = await tx.saveSource({
      opportunityId: opportunity.id,
      url: "https://example.org/program",
      title: "Program page",
      domain: "example.org",
      retrievedAt: "2026-10-29T10:00:00.000Z",
    });
    const evidence = await tx.saveEvidence({
      opportunityId: opportunity.id,
      sourceId: source.id,
      field: "description",
      value: "Actual readable text from the retrieved page.",
      sourceUrl: source.url,
      quote: "Actual readable text",
    });
    return { opportunity, source, evidence };
  }));

  assert.equal(result.source.url, "https://example.org/program");
  assert.equal(result.source.domain, "example.org");
  assert.equal(result.evidence.sourceUrl, result.source.url);
  assert.equal(result.evidence.field, "description");
  assert.match(result.evidence.quote, /^Actual readable text/);
  assert.deepEqual(store.rows().map(([kind]) => kind), ["opportunity", "source", "evidence"]);
});

test("reports database failures without leaking database details or committing partial records", async () => {
  const store = createMemoryStore({ failAt: "evidence" });
  await assert.rejects(
    persistSourceBundle(() => store.transaction(async (tx) => {
      const opportunity = await tx.saveOpportunity({ title: "Page title" });
      const source = await tx.saveSource({ opportunityId: opportunity.id, url: "https://example.org/program" });
      const evidence = await tx.saveEvidence({ opportunityId: opportunity.id, sourceId: source.id });
      return { opportunity, source, evidence };
    })),
    (error) => {
      assert.ok(error instanceof SourcePersistenceError);
      assert.equal(error.message, "Retrieved source content could not be persisted.");
      assert.equal(error.message.includes("database error"), false);
      return true;
    },
  );
  assert.deepEqual(store.rows(), []);
});
