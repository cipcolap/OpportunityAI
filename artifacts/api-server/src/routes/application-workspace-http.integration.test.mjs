import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { register } from "node:module";
import {
  assertConnectedDatabaseMatches,
  enforceRequiredTestDatabase,
  evaluateTestDatabase,
} from "../lib/test-db-guard.mjs";
import { startApi } from "../lib/test/http-api.mjs";
import { cleanup, seedUser } from "../lib/test/discovery-fixtures.mjs";

const guard = evaluateTestDatabase(process.env);
const skip = guard.ok ? false : guard.reason;
enforceRequiredTestDatabase(guard, process.env);

register("../lib/test/ts-extension-hooks.mjs", import.meta.url);

async function loadModules() {
  if (!guard.ok) throw new Error(`Refusing to run database integration tests: ${guard.reason}`);
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const dbModule = await import("@workspace/db");
  await assertConnectedDatabaseMatches(dbModule.pool, guard);
  const zodModule = await import("@workspace/api-zod");
  return Object.assign({}, dbModule, zodModule);
}

async function seedOpportunity(m, suffix) {
  const opportunityId = `workspace-opportunity-${suffix}`;
  const sourceId = `workspace-source-${suffix}`;
  await m.db.insert(m.opportunitiesTable).values({
    id: opportunityId,
    slug: opportunityId,
    title: `Workspace Fellowship ${suffix}`,
    type: "fellowship",
    description: "A source-backed workspace fixture.",
    organizerName: "Example Foundation",
    officialUrl: `https://example.org/${suffix}`,
    applicationUrl: `https://example.org/${suffix}/apply`,
    deadline: new Date("2027-01-15T18:59:59.000Z"),
    deadlineType: "application",
    programStartAt: new Date("2027-06-01T00:00:00.000Z"),
    programEndAt: new Date("2027-08-31T00:00:00.000Z"),
    eligibilityStatus: "unknown",
    availabilityStatus: "OPEN_NOW",
  });
  await m.db.insert(m.opportunitySourcesTable).values({
    id: sourceId,
    opportunityId,
    url: `https://example.org/${suffix}/source`,
    title: "Official fixture source",
    domain: "example.org",
    sourceType: "official_website",
    authority: "official_primary",
    reusePolicy: "link_only",
    visibility: "public",
    isActive: true,
    retrievedAt: new Date("2026-11-28T08:00:00.000Z"),
  });
  return opportunityId;
}

test("application workspace CRUD, history, progress, calendar, and ownership work over HTTP", { skip }, async () => {
  const m = await loadModules();
  const api = await startApi();
  const suffix = randomUUID().slice(0, 8);
  const ownerId = await seedUser(m, "workspaceowner", suffix);
  const strangerId = await seedUser(m, "workspacestranger", suffix);
  const opportunityId = await seedOpportunity(m, suffix);
  try {
    const created = await api.request("POST", `/opportunities/${opportunityId}/plans`, { userId: ownerId });
    assert.equal(created.status, 201, created.text);
    const plan = m.CreateApplicationPlanResponse.parse(created.json);
    assert.equal(plan.status, "interested");
    assert.equal(plan.tasks.length, 4);
    assert.equal(plan.tasks.every((task) => task.status === "todo" && task.suggested), true);
    assert.deepEqual(plan.documents, []);
    assert.equal(plan.history.length, 1);
    assert.equal(plan.progress, 0);
    assert.equal(plan.documentProgress, 0);

    const repeated = await api.request("POST", `/opportunities/${opportunityId}/plans`, { userId: ownerId });
    assert.equal(repeated.status, 201, repeated.text);
    assert.equal(repeated.json.id, plan.id);
    assert.equal(repeated.json.tasks.length, 4, "idempotent creation does not duplicate suggested tasks");

    const updated = await api.request("PATCH", `/plans/${plan.id}`, {
      userId: ownerId,
      body: {
        status: "preparing",
        notes: "Confirm the official checklist.",
        reminderAt: "2027-01-08T09:00:00.000Z",
      },
    });
    assert.equal(updated.status, 200, updated.text);
    const updatedPlan = m.UpdateApplicationPlanResponse.parse(updated.json);
    assert.equal(updatedPlan.status, "preparing");
    assert.equal(updatedPlan.notes, "Confirm the official checklist.");
    assert.equal(updatedPlan.history.length, 2);
    assert.equal(updatedPlan.history[1].fromStatus, "interested");
    assert.equal(updatedPlan.history[1].toStatus, "preparing");

    const taskCreated = await api.request("POST", `/plans/${plan.id}/tasks`, {
      userId: ownerId,
      body: {
        title: "Request transcript",
        description: "Use the official institution portal.",
        priority: "high",
        dueDate: "2027-01-10T12:00:00.000Z",
      },
    });
    assert.equal(taskCreated.status, 201, taskCreated.text);
    const task = m.CreateApplicationTaskResponse.parse(taskCreated.json);
    assert.equal(task.status, "todo");
    assert.equal(task.suggested, false);

    const taskUpdated = await api.request("PATCH", `/plans/${plan.id}/tasks/${task.id}`, {
      userId: ownerId,
      body: { title: "Request official transcript", status: "completed", priority: "medium" },
    });
    assert.equal(taskUpdated.status, 200, taskUpdated.text);
    assert.equal(m.UpdateApplicationTaskResponse.parse(taskUpdated.json).status, "completed");

    const documentCreated = await api.request("POST", `/plans/${plan.id}/documents`, {
      userId: ownerId,
      body: { title: "Transcript", required: true },
    });
    assert.equal(documentCreated.status, 201, documentCreated.text);
    const document = m.CreateApplicationDocumentResponse.parse(documentCreated.json);
    assert.equal(document.completed, false);
    assert.equal(document.custom, true);

    const documentUpdated = await api.request("PATCH", `/plans/${plan.id}/documents/${document.id}`, {
      userId: ownerId,
      body: { completed: true },
    });
    assert.equal(documentUpdated.status, 200, documentUpdated.text);
    assert.equal(m.UpdateApplicationDocumentResponse.parse(documentUpdated.json).completed, true);

    const readBack = await api.request("GET", `/plans/${plan.id}`, { userId: ownerId });
    assert.equal(readBack.status, 200, readBack.text);
    const current = m.GetApplicationPlanResponse.parse(readBack.json);
    assert.equal(current.progress, 1 / 5);
    assert.equal(current.documentProgress, 1);
    assert.equal(current.opportunity.deadline.toISOString(), "2027-01-15T18:59:59.000Z");

    const calendar = await api.request("GET", "/calendar", { userId: ownerId });
    assert.equal(calendar.status, 200, calendar.text);
    const events = m.GetApplicationCalendarResponse.parse(calendar.json);
    assert.deepEqual(new Set(events.map((event) => event.kind)), new Set(["deadline", "reminder", "task", "program_start", "program_end"]));
    assert.equal(events.find((event) => event.kind === "task")?.completed, true);

    const taskDeleted = await api.request("DELETE", `/plans/${plan.id}/tasks/${task.id}`, { userId: ownerId });
    assert.equal(taskDeleted.status, 200, taskDeleted.text);
    assert.equal(m.DeleteApplicationTaskResponse.parse(taskDeleted.json).tasks.some((item) => item.id === task.id), false);
    const documentDeleted = await api.request("DELETE", `/plans/${plan.id}/documents/${document.id}`, { userId: ownerId });
    assert.equal(documentDeleted.status, 200, documentDeleted.text);
    assert.equal(m.DeleteApplicationDocumentResponse.parse(documentDeleted.json).documents.length, 0);

    const strangerRead = await api.request("GET", `/plans/${plan.id}`, { userId: strangerId });
    assert.equal(strangerRead.status, 404);
    const strangerUpdate = await api.request("PATCH", `/plans/${plan.id}`, { userId: strangerId, body: { status: "accepted" } });
    assert.equal(strangerUpdate.status, 404);
    const strangerTask = await api.request("POST", `/plans/${plan.id}/tasks`, { userId: strangerId, body: { title: "Foreign task" } });
    assert.equal(strangerTask.status, 404);
    const strangerDocument = await api.request("DELETE", `/plans/${plan.id}/documents/${document.id}`, { userId: strangerId });
    assert.equal(strangerDocument.status, 404);

    const invalid = await api.request("POST", `/plans/${plan.id}/tasks`, { userId: ownerId, body: { title: "" } });
    assert.equal(invalid.status, 400);
    const anonymous = await api.request("POST", `/opportunities/${opportunityId}/plans`);
    assert.equal(anonymous.status, 401);
  } finally {
    await api.close();
    await cleanup(m, { opportunityIds: [opportunityId], userIds: [ownerId, strangerId] });
  }
});
