import { Router, type IRouter } from "express";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { getAuth } from "@clerk/express";
import {
  CalculateMatchParams,
  CalculateMatchResponse,
  CancelResearchRunParams,
  CancelResearchRunResponse,
  CreateApplicationDocumentBody,
  CreateApplicationDocumentParams,
  CreateApplicationDocumentResponse,
  CreateApplicationPlanParams,
  CreateApplicationPlanResponse,
  CreateApplicationTaskBody,
  CreateApplicationTaskParams,
  CreateApplicationTaskResponse,
  DeleteApplicationDocumentParams,
  DeleteApplicationDocumentResponse,
  DeleteApplicationTaskParams,
  DeleteApplicationTaskResponse,
  GetApplicationCalendarResponse,
  GetApplicationPlanParams,
  GetApplicationPlanResponse,
  GetApplicationPlansResponse,
  GetDashboardResponse,
  GetNotificationPreferencesResponse,
  GetNotificationsQueryParams,
  GetNotificationsResponse,
  GetOpportunityParams,
  GetOpportunityResponse,
  GetProfileResponse,
  GetResearchEventsParams,
  GetResearchEventsResponse,
  GetResearchRunParams,
  GetResearchRunResponse,
  GetSavedOpportunitiesResponse,
  ListOpportunitiesQueryParams,
  ListOpportunitiesResponse,
  ListResearchRunsQueryParams,
  ListResearchRunsResponse,
  MarkNotificationReadParams,
  MarkNotificationReadResponse,
  SaveOpportunityParams,
  SaveOpportunityResponse,
  StartResearchBody,
  StartResearchResponse,
  UnsaveOpportunityParams,
  UnsaveOpportunityResponse,
  UpdateApplicationDocumentBody,
  UpdateApplicationDocumentParams,
  UpdateApplicationDocumentResponse,
  UpdateApplicationPlanBody,
  UpdateApplicationPlanParams,
  UpdateApplicationPlanResponse,
  UpdateApplicationTaskBody,
  UpdateApplicationTaskParams,
  UpdateApplicationTaskResponse,
  UpdateNotificationPreferencesBody,
  UpdateNotificationPreferencesResponse,
  UpsertProfileBody,
  UpsertProfileResponse,
} from "@workspace/api-zod";
import {
  agentEventsTable,
  agentRunsTable,
  applicationPlansTable,
  applicationTasksTable,
  db,
  opportunitiesTable,
  savedOpportunitiesTable,
  userProfilesTable,
} from "@workspace/db";
import { requireUserId, ensureUser, getClerkIdentity } from "../lib/auth";
import {
  calculateAndPersistMatch,
  countOpportunityViews,
  countUpcomingOpportunities,
  getOpportunityDetail,
  getProfile,
  isOpportunityVisible,
  iso,
  listOpportunityViews,
  listUpcomingOpportunities,
  toMatchResult,
  toProfileView,
} from "../lib/domain";
import {
  createDocument,
  createPlan,
  createTask,
  deleteDocument,
  deleteTask,
  getPlan,
  listCalendar,
  listPlans,
  updateDocument,
  updatePlan,
  updateTask,
} from "../lib/application-workspace";
import {
  ActiveRunLimitError,
  cancelResearchRun,
  createResearchRun,
} from "../lib/research-engine/lifecycle";
import { buildResearchRunView, listResearchRunSummaries } from "../lib/research-engine/run-view";
import { rateLimit } from "../lib/rate-limit";
import { OpportunityCatalogFilterError } from "../lib/opportunity-catalog.ts";
import {
  getNotificationPreferences,
  listNotifications,
  markNotificationRead,
  NotificationValidationError,
  updateNotificationPreferences,
} from "../lib/notifications.ts";

const router: IRouter = Router();

const researchRateLimit = rateLimit({ name: "research", windowMs: 10 * 60_000, max: 10 });
const writeRateLimit = rateLimit({ name: "write", windowMs: 60_000, max: 60 });

function parseId(value: string | string[] | undefined): string | null {
  return Array.isArray(value) ? value[0] ?? null : value ?? null;
}

router.get("/profile", async (req, res): Promise<void> => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const profile = await getProfile(userId);
  if (!profile) {
    res.status(404).json({ error: "Profile not found" });
    return;
  }
  res.json(GetProfileResponse.parse(toProfileView(profile)));
});

router.put("/profile", writeRateLimit, async (req, res): Promise<void> => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const parsed = UpsertProfileBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }
  try {
    const identity = await getClerkIdentity(req);
    const profileData = {
      ...parsed.data,
      dateOfBirth: parsed.data.dateOfBirth instanceof Date
        ? parsed.data.dateOfBirth.toISOString().slice(0, 10)
        : parsed.data.dateOfBirth,
    };
    const response = await db.transaction(async (tx) => {
      await ensureUser(req, tx, identity);
      const [profile] = await tx
        .insert(userProfilesTable)
        .values({ id: randomUUID(), userId, ...profileData })
        .onConflictDoUpdate({
          target: userProfilesTable.userId,
          set: { ...profileData, updatedAt: new Date() },
        })
        .returning();
      if (!profile) throw new Error("The profile write returned no row.");
      // The response is the stored row, never the request echoed back: the body
      // schema makes `deadlinePreference` optional while the response schema
      // requires the key, and only the row knows what the column actually holds.
      return UpsertProfileResponse.parse(profile);
    });
    res.json(response);
  } catch {
    // Nothing is left behind: the response is validated inside the transaction,
    // so a failed write or a failed serialization rolls the update back.
    res.status(500).json({ error: "Profile could not be saved." });
  }
});

router.get("/dashboard", async (req, res): Promise<void> => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  await ensureUser(req);
  const profile = await getProfile(userId);
  const [savedRows, plans, recentEvents] = await Promise.all([
    db.select({ id: savedOpportunitiesTable.id }).from(savedOpportunitiesTable).where(eq(savedOpportunitiesTable.userId, userId)),
    db.select().from(applicationPlansTable).where(eq(applicationPlansTable.userId, userId)),
    db.select().from(agentEventsTable).innerJoin(agentRunsTable, eq(agentEventsTable.runId, agentRunsTable.id)).where(eq(agentRunsTable.userId, userId)).orderBy(desc(agentEventsTable.createdAt)).limit(6),
  ]);
  const planIds = plans.map((plan) => plan.id);
  const taskRows = planIds.length
    ? await db.select().from(applicationTasksTable).where(inArray(applicationTasksTable.planId, planIds))
    : [];
  const [upcoming, upcomingCount, recommended] = await Promise.all([
    listUpcomingOpportunities(userId, 4),
    countUpcomingOpportunities(userId),
    listOpportunityViews(userId, { limit: 4 }),
  ]);
  res.json(
    GetDashboardResponse.parse({
      profile: profile ? toProfileView(profile) : null,
      savedCount: savedRows.length,
      upcomingCount,
      taskCount: taskRows.length,
      completedTaskCount: taskRows.filter((task) => task.status === "completed").length,
      upcomingDeadlines: upcoming,
      recommended,
      recentActivity: recentEvents.map(({ agent_events: event }) => ({
        id: event.id,
        kind: event.kind,
        message: event.message,
        createdAt: iso(event.createdAt),
        status: event.status,
        metadata: event.metadata,
      })),
    }),
  );
});

router.get("/opportunities", async (req, res): Promise<void> => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const parsed = ListOpportunitiesQueryParams.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }
  const filters = {
    q: parsed.data.q,
    type: parsed.data.type,
    status: parsed.data.status,
    statuses: parsed.data.statuses,
    source: parsed.data.source,
    category: parsed.data.category,
    upcoming: parsed.data.upcoming,
    historical: parsed.data.historical,
    savedOnly: parsed.data.savedOnly,
    sort: parsed.data.sort,
  };
  const pageSize = parsed.data.limit ?? 20;
  let items;
  let total;
  try {
    [items, total] = await Promise.all([
      listOpportunityViews(userId, { ...filters, limit: pageSize, offset: parsed.data.offset ?? 0 }),
      countOpportunityViews(userId, { ...filters, limit: pageSize }),
    ]);
  } catch (error) {
    if (error instanceof OpportunityCatalogFilterError) {
      res.status(400).json({ error: error.message });
      return;
    }
    throw error;
  }
  res.json(
    ListOpportunitiesResponse.parse({
      items,
      total,
      providerStatus: total ? "available" : "not_configured",
      providerMessage: total ? null : "No research-backed opportunities are visible yet. Start a research run to search real sources.",
    }),
  );
});

router.get("/opportunities/:id", async (req, res): Promise<void> => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const id = parseId(req.params.id);
  if (!id) {
    res.status(400).json({ error: "Opportunity id is required" });
    return;
  }
  const [opportunity] = await db.select().from(opportunitiesTable).where(eq(opportunitiesTable.id, id));
  if (!opportunity || !(await isOpportunityVisible(userId, id))) {
    res.status(404).json({ error: "Opportunity not found" });
    return;
  }
  const detail = await getOpportunityDetail(userId, opportunity);
  if (!detail) {
    res.status(404).json({ error: "Opportunity not found" });
    return;
  }
  res.json(GetOpportunityResponse.parse(detail));
});

router.post("/opportunities/:id/save", writeRateLimit, async (req, res): Promise<void> => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const parsed = SaveOpportunityParams.safeParse(req.params);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }
  if (!(await isOpportunityVisible(userId, parsed.data.id))) {
    res.status(404).json({ error: "Opportunity not found" });
    return;
  }
  await ensureUser(req);
  await db.insert(savedOpportunitiesTable).values({ id: randomUUID(), userId, opportunityId: parsed.data.id }).onConflictDoNothing();
  res.json(SaveOpportunityResponse.parse({ saved: true }));
});

router.delete("/opportunities/:id/save", writeRateLimit, async (req, res): Promise<void> => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const parsed = UnsaveOpportunityParams.safeParse(req.params);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }
  await db.delete(savedOpportunitiesTable).where(and(eq(savedOpportunitiesTable.userId, userId), eq(savedOpportunitiesTable.opportunityId, parsed.data.id)));
  res.json(UnsaveOpportunityResponse.parse({ saved: false }));
});

router.get("/saved", async (req, res): Promise<void> => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const filters = { savedOnly: true, includeNonOpportunities: true, limit: 50 };
  const [items, total] = await Promise.all([
    listOpportunityViews(userId, filters),
    countOpportunityViews(userId, filters),
  ]);
  res.json(GetSavedOpportunitiesResponse.parse({
    items,
    total,
    providerStatus: total ? "available" : "not_configured",
    providerMessage: total ? null : "You have not saved any opportunities yet.",
  }));
});

router.get("/research-runs", async (req, res): Promise<void> => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const parsed = ListResearchRunsQueryParams.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }
  const runs = await listResearchRunSummaries(userId, parsed.data.limit ?? 20);
  res.json(ListResearchRunsResponse.parse(runs));
});

router.post("/research-runs", researchRateLimit, async (req, res): Promise<void> => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const parsed = StartResearchBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }
  await ensureUser(req);
  let runId: string;
  try {
    runId = await createResearchRun(userId, parsed.data);
  } catch (error) {
    if (error instanceof ActiveRunLimitError) {
      res.status(429).json({ error: error.message });
      return;
    }
    throw error;
  }
  const view = await buildResearchRunView(userId, runId);
  if (!view) {
    res.status(500).json({ error: "Research run could not be created" });
    return;
  }
  res.status(201).json(StartResearchResponse.parse(view));
});

router.get("/research-runs/:id", async (req, res): Promise<void> => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const parsed = GetResearchRunParams.safeParse(req.params);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }
  const view = await buildResearchRunView(userId, parsed.data.id);
  if (!view) {
    res.status(404).json({ error: "Research run not found" });
    return;
  }
  res.json(GetResearchRunResponse.parse(view));
});

router.post("/research-runs/:id/cancel", writeRateLimit, async (req, res): Promise<void> => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const parsed = CancelResearchRunParams.safeParse(req.params);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }
  const cancelled = await cancelResearchRun(userId, parsed.data.id);
  if (!cancelled) {
    res.status(404).json({ error: "Research run not found" });
    return;
  }
  const view = await buildResearchRunView(userId, parsed.data.id);
  if (!view) {
    res.status(404).json({ error: "Research run not found" });
    return;
  }
  res.json(CancelResearchRunResponse.parse(view));
});

router.get("/research-runs/:id/events", async (req, res): Promise<void> => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const parsed = GetResearchEventsParams.safeParse(req.params);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }
  const [run] = await db.select().from(agentRunsTable).where(and(eq(agentRunsTable.id, parsed.data.id), eq(agentRunsTable.userId, userId)));
  if (!run) {
    res.status(404).json({ error: "Research run not found" });
    return;
  }
  const events = await db.select().from(agentEventsTable).where(eq(agentEventsTable.runId, run.id)).orderBy(asc(agentEventsTable.createdAt));
  res.json(GetResearchEventsResponse.parse(events.map((event) => ({ id: event.id, kind: event.kind, message: event.message, createdAt: iso(event.createdAt), status: event.status, metadata: event.metadata }))));
});

router.get("/opportunities/:id/match", writeRateLimit, async (req, res): Promise<void> => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const parsed = CalculateMatchParams.safeParse(req.params);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }
  const [opportunity] = await db.select().from(opportunitiesTable).where(eq(opportunitiesTable.id, parsed.data.id));
  if (!opportunity || !(await isOpportunityVisible(userId, parsed.data.id))) {
    res.status(404).json({ error: "Opportunity not found" });
    return;
  }
  await ensureUser(req);
  const match = await calculateAndPersistMatch(userId, opportunity.id);
  res.json(CalculateMatchResponse.parse(toMatchResult(match)));
});

router.post("/opportunities/:id/plans", writeRateLimit, async (req, res): Promise<void> => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const parsed = CreateApplicationPlanParams.safeParse(req.params);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }
  const [opportunity] = await db.select().from(opportunitiesTable).where(eq(opportunitiesTable.id, parsed.data.id));
  if (!opportunity || !(await isOpportunityVisible(userId, parsed.data.id))) {
    res.status(404).json({ error: "Opportunity not found" });
    return;
  }
  await ensureUser(req);
  const plan = await createPlan(userId, opportunity);
  res.status(201).json(CreateApplicationPlanResponse.parse(plan));
});

router.get("/plans", async (req, res): Promise<void> => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  res.json(GetApplicationPlansResponse.parse(await listPlans(userId)));
});

router.get("/plans/:id", async (req, res): Promise<void> => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const parsed = GetApplicationPlanParams.safeParse(req.params);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }
  const plan = await getPlan(userId, parsed.data.id);
  if (!plan) {
    res.status(404).json({ error: "Application plan not found" });
    return;
  }
  res.json(GetApplicationPlanResponse.parse(plan));
});

router.patch("/plans/:id", writeRateLimit, async (req, res): Promise<void> => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const params = UpdateApplicationPlanParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }
  const body = UpdateApplicationPlanBody.safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: body.error.message });
    return;
  }
  const plan = await updatePlan(userId, params.data.id, body.data);
  if (!plan) {
    res.status(404).json({ error: "Application plan not found" });
    return;
  }
  res.json(UpdateApplicationPlanResponse.parse(plan));
});

router.post("/plans/:id/tasks", writeRateLimit, async (req, res): Promise<void> => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const params = CreateApplicationTaskParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }
  const body = CreateApplicationTaskBody.safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: body.error.message });
    return;
  }
  const task = await createTask(userId, params.data.id, body.data);
  if (!task) {
    res.status(404).json({ error: "Application plan not found" });
    return;
  }
  res.status(201).json(CreateApplicationTaskResponse.parse(task));
});

router.patch("/plans/:id/tasks/:taskId", writeRateLimit, async (req, res): Promise<void> => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const params = UpdateApplicationTaskParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }
  const body = UpdateApplicationTaskBody.safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: body.error.message });
    return;
  }
  const task = await updateTask(userId, params.data.id, params.data.taskId, body.data);
  if (!task) {
    res.status(404).json({ error: "Application task not found" });
    return;
  }
  res.json(UpdateApplicationTaskResponse.parse(task));
});

router.delete("/plans/:id/tasks/:taskId", writeRateLimit, async (req, res): Promise<void> => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const parsed = DeleteApplicationTaskParams.safeParse(req.params);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }
  const plan = await deleteTask(userId, parsed.data.id, parsed.data.taskId);
  if (!plan) {
    res.status(404).json({ error: "Application task not found" });
    return;
  }
  res.json(DeleteApplicationTaskResponse.parse(plan));
});

router.post("/plans/:id/documents", writeRateLimit, async (req, res): Promise<void> => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const params = CreateApplicationDocumentParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }
  const body = CreateApplicationDocumentBody.safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: body.error.message });
    return;
  }
  const document = await createDocument(userId, params.data.id, body.data);
  if (!document) {
    res.status(404).json({ error: "Application plan not found" });
    return;
  }
  res.status(201).json(CreateApplicationDocumentResponse.parse(document));
});

router.patch("/plans/:id/documents/:documentId", writeRateLimit, async (req, res): Promise<void> => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const params = UpdateApplicationDocumentParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }
  const body = UpdateApplicationDocumentBody.safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: body.error.message });
    return;
  }
  const document = await updateDocument(userId, params.data.id, params.data.documentId, body.data);
  if (!document) {
    res.status(404).json({ error: "Application document not found" });
    return;
  }
  res.json(UpdateApplicationDocumentResponse.parse(document));
});

router.delete("/plans/:id/documents/:documentId", writeRateLimit, async (req, res): Promise<void> => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const parsed = DeleteApplicationDocumentParams.safeParse(req.params);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }
  const plan = await deleteDocument(userId, parsed.data.id, parsed.data.documentId);
  if (!plan) {
    res.status(404).json({ error: "Application document not found" });
    return;
  }
  res.json(DeleteApplicationDocumentResponse.parse(plan));
});

router.get("/notification-preferences", async (req, res): Promise<void> => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  await ensureUser(req);
  res.json(GetNotificationPreferencesResponse.parse(await getNotificationPreferences(userId)));
});

router.put("/notification-preferences", writeRateLimit, async (req, res): Promise<void> => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const parsed = UpdateNotificationPreferencesBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }
  try {
    await ensureUser(req);
    res.json(UpdateNotificationPreferencesResponse.parse(
      await updateNotificationPreferences(userId, parsed.data),
    ));
  } catch (error) {
    if (error instanceof NotificationValidationError) {
      res.status(400).json({ error: error.message });
      return;
    }
    throw error;
  }
});

router.get("/notifications", async (req, res): Promise<void> => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const parsed = GetNotificationsQueryParams.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }
  res.json(GetNotificationsResponse.parse(await listNotifications(userId, parsed.data.limit)));
});

router.post("/notifications/:id/read", writeRateLimit, async (req, res): Promise<void> => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const parsed = MarkNotificationReadParams.safeParse(req.params);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }
  const notification = await markNotificationRead(userId, parsed.data.id);
  if (!notification) {
    res.status(404).json({ error: "Notification not found" });
    return;
  }
  res.json(MarkNotificationReadResponse.parse(notification));
});

router.get("/calendar", async (req, res): Promise<void> => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  res.json(GetApplicationCalendarResponse.parse(await listCalendar(userId)));
});

export default router;