import { randomUUID } from "node:crypto";
import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNotNull,
  sql,
  type SQL,
} from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import {
  applicationDocumentsTable,
  applicationPlansTable,
  applicationStatusHistoryTable,
  applicationTasksTable,
  db,
  opportunitiesTable,
  type ApplicationPlan as ApplicationPlanRow,
  type ApplicationTask as ApplicationTaskRow,
  type Opportunity,
} from "@workspace/db";
import type {
  ApplicationDocument,
  ApplicationOpportunity,
  ApplicationPlan,
  ApplicationPlanUpdate,
  ApplicationStatusHistory,
  ApplicationTask,
  ApplicationTaskPriority,
  ApplicationTaskStatus,
  ApplicationWorkflowStatus,
  CalendarEvent,
  CalendarEventKind,
  DocumentCreate,
  DocumentUpdate,
  TaskCreate,
  TaskUpdate,
} from "@workspace/api-zod";
import { logger } from "./logger.ts";
import { notifyApplicationStatus } from "./notifications.ts";

export const APPLICATION_STATUSES = [
  "interested",
  "preparing",
  "ready_to_submit",
  "submitted",
  "interview",
  "accepted",
  "rejected",
  "withdrawn",
] as const;

export const SUGGESTED_TASKS = [
  {
    title: "Read official eligibility requirements",
    description:
      "Suggested step: confirm the requirements on the official source before preparing materials.",
    status: "todo",
    priority: "high",
    suggested: true,
    sourceEvidenceIds: [],
  },
  {
    title: "Create or confirm your application account",
    description:
      "Suggested step: use an application portal only after confirming it is linked by the official program source.",
    status: "todo",
    priority: "medium",
    suggested: true,
    sourceEvidenceIds: [],
  },
  {
    title: "Prepare your application materials",
    description:
      "Suggested step: add only materials that are explicitly requested by the official program source.",
    status: "todo",
    priority: "medium",
    suggested: true,
    sourceEvidenceIds: [],
  },
  {
    title: "Review before submitting manually",
    description:
      "Suggested step: check every field and submit yourself; OpportunityAI never submits applications automatically.",
    status: "todo",
    priority: "high",
    suggested: true,
    sourceEvidenceIds: [],
  },
] as const;

type ApplicationDocumentRow = typeof applicationDocumentsTable.$inferSelect;
type ApplicationStatusHistoryRow =
  typeof applicationStatusHistoryTable.$inferSelect;
type DateInput = Date | string | null;

type PlanUpdateInput = Omit<
  ApplicationPlanUpdate,
  "submittedAt" | "interviewAt" | "reminderAt"
> & {
  submittedAt?: DateInput;
  interviewAt?: DateInput;
  reminderAt?: DateInput;
};
type TaskCreateInput = Omit<TaskCreate, "dueDate"> & { dueDate?: DateInput };
type TaskUpdateInput = Omit<TaskUpdate, "dueDate"> & { dueDate?: DateInput };
type DocumentCreateInput = Omit<DocumentCreate, "dueDate"> & {
  dueDate?: DateInput;
};
type DocumentUpdateInput = Omit<DocumentUpdate, "dueDate"> & {
  dueDate?: DateInput;
};

export type WorkspaceApplicationTask = Omit<
  ApplicationTask,
  "dueDate" | "createdAt" | "updatedAt"
> & {
  dueDate: string | null;
  createdAt: string;
  updatedAt: string;
};

export type WorkspaceApplicationDocument = Omit<
  ApplicationDocument,
  "dueDate" | "createdAt" | "updatedAt"
> & {
  dueDate: string | null;
  createdAt: string;
  updatedAt: string;
};

export type WorkspaceApplicationStatusHistory = Omit<
  ApplicationStatusHistory,
  "changedAt"
> & {
  changedAt: string;
};

export type WorkspaceApplicationOpportunity = Omit<
  ApplicationOpportunity,
  "deadline" | "programStartAt" | "programEndAt"
> & {
  deadline: string | null;
  programStartAt: string | null;
  programEndAt: string | null;
};

export type WorkspaceApplicationPlan = Omit<
  ApplicationPlan,
  | "submittedAt"
  | "interviewAt"
  | "reminderAt"
  | "createdAt"
  | "updatedAt"
  | "tasks"
  | "documents"
  | "history"
  | "opportunity"
> & {
  submittedAt: string | null;
  interviewAt: string | null;
  reminderAt: string | null;
  createdAt: string;
  updatedAt: string;
  tasks: WorkspaceApplicationTask[];
  documents: WorkspaceApplicationDocument[];
  history: WorkspaceApplicationStatusHistory[];
  opportunity: WorkspaceApplicationOpportunity;
};

export type WorkspaceCalendarEvent = Omit<
  CalendarEvent,
  "startsAt" | "endsAt"
> & {
  startsAt: string;
  endsAt: string | null;
};

const TASK_STATUSES = ["todo", "in_progress", "completed", "blocked"] as const;
const TASK_PRIORITIES = ["low", "medium", "high"] as const;
const APPLICATION_OPPORTUNITY_COLUMNS = {
  id: opportunitiesTable.id,
  title: opportunitiesTable.title,
  organizerName: opportunitiesTable.organizerName,
  officialUrl: opportunitiesTable.officialUrl,
  applicationUrl: opportunitiesTable.applicationUrl,
  deadline: opportunitiesTable.deadline,
  programStartAt: opportunitiesTable.programStartAt,
  programEndAt: opportunitiesTable.programEndAt,
  availabilityStatus: opportunitiesTable.availabilityStatus,
} as const;

type ApplicationOpportunitySnapshot = Pick<
  Opportunity,
  | "id"
  | "title"
  | "organizerName"
  | "officialUrl"
  | "applicationUrl"
  | "deadline"
  | "programStartAt"
  | "programEndAt"
  | "availabilityStatus"
>;
type PlanWithOpportunity = {
  plan: ApplicationPlanRow;
  opportunity: ApplicationOpportunitySnapshot;
};

type CalendarPlan = Pick<
  WorkspaceApplicationPlan,
  | "id"
  | "title"
  | "opportunityId"
  | "interviewAt"
  | "reminderAt"
  | "opportunity"
>;
type CalendarTask = Pick<
  WorkspaceApplicationTask,
  "id" | "planId" | "title" | "status" | "dueDate"
>;

function oneOf<T extends string>(
  value: string,
  allowed: readonly T[],
  label: string,
): T {
  if (!allowed.includes(value as T)) throw new RangeError(`Invalid ${label}`);
  return value as T;
}

function workflowStatus(value: string): ApplicationWorkflowStatus {
  return oneOf(value, APPLICATION_STATUSES, "application status");
}

function taskStatus(value: string): ApplicationTaskStatus {
  return oneOf(value, TASK_STATUSES, "task status");
}

function taskPriority(value: string): ApplicationTaskPriority {
  return oneOf(value, TASK_PRIORITIES, "task priority");
}

function toIso(value: Date | string | null): string | null {
  if (value === null) return null;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) throw new RangeError("Invalid date");
  return date.toISOString();
}

function requiredIso(value: Date | string): string {
  return toIso(value)!;
}

function toDate(value: DateInput): Date | null {
  if (value === null) return null;
  const date =
    value instanceof Date ? new Date(value.getTime()) : new Date(value);
  if (Number.isNaN(date.getTime())) throw new RangeError("Invalid date");
  return date;
}

function ownedPlanCondition(
  userId: string,
  planId: string,
  childPlanId: AnyPgColumn = applicationPlansTable.id,
): SQL {
  return sql`exists (
    select 1 from ${applicationPlansTable}
    where ${applicationPlansTable.id} = ${childPlanId}
      and ${applicationPlansTable.userId} = ${userId}
      and ${applicationPlansTable.id} = ${planId}
  )`;
}

function formatTask(task: ApplicationTaskRow): WorkspaceApplicationTask {
  return {
    id: task.id,
    planId: task.planId,
    title: task.title,
    description: task.description,
    status: taskStatus(task.status),
    priority: taskPriority(task.priority),
    dueDate: toIso(task.dueDate),
    suggested: task.suggested,
    sourceEvidenceIds: [...task.sourceEvidenceIds],
    createdAt: requiredIso(task.createdAt),
    updatedAt: requiredIso(task.updatedAt),
  };
}

function formatDocument(
  document: ApplicationDocumentRow,
): WorkspaceApplicationDocument {
  return {
    id: document.id,
    planId: document.planId,
    title: document.title,
    description: document.description,
    completed: document.completed,
    required: document.required,
    custom: document.custom,
    dueDate: toIso(document.dueDate),
    sourceEvidenceIds: [...document.sourceEvidenceIds],
    createdAt: requiredIso(document.createdAt),
    updatedAt: requiredIso(document.updatedAt),
  };
}

function formatOpportunity(
  opportunity: ApplicationOpportunitySnapshot,
): WorkspaceApplicationOpportunity {
  return {
    id: opportunity.id,
    title: opportunity.title,
    organizerName: opportunity.organizerName,
    officialUrl: opportunity.officialUrl,
    applicationUrl: opportunity.applicationUrl,
    deadline: toIso(opportunity.deadline),
    programStartAt: toIso(opportunity.programStartAt),
    programEndAt: toIso(opportunity.programEndAt),
    availabilityStatus: opportunity.availabilityStatus,
  };
}

function progress(completed: number, total: number): number {
  return total === 0 ? 0 : completed / total;
}

export function formatApplicationPlan(
  plan: ApplicationPlanRow,
  opportunity: ApplicationOpportunitySnapshot,
  tasks: ApplicationTaskRow[],
  documents: ApplicationDocumentRow[],
  history: ApplicationStatusHistoryRow[],
): WorkspaceApplicationPlan {
  return {
    id: plan.id,
    opportunityId: plan.opportunityId,
    title: plan.title,
    summary: plan.summary,
    status: workflowStatus(plan.status),
    notes: plan.notes,
    submittedAt: toIso(plan.submittedAt),
    interviewAt: toIso(plan.interviewAt),
    result: plan.result,
    reminderAt: toIso(plan.reminderAt),
    createdAt: requiredIso(plan.createdAt),
    updatedAt: requiredIso(plan.updatedAt),
    tasks: tasks.map(formatTask),
    documents: documents.map(formatDocument),
    history: history.map((entry) => ({
      id: entry.id,
      fromStatus:
        entry.fromStatus === null ? null : workflowStatus(entry.fromStatus),
      toStatus: workflowStatus(entry.toStatus),
      note: entry.note,
      changedAt: requiredIso(entry.changedAt),
    })),
    progress: progress(
      tasks.filter((task) => task.status === "completed").length,
      tasks.length,
    ),
    documentProgress: progress(
      documents.filter((document) => document.completed).length,
      documents.length,
    ),
    opportunity: formatOpportunity(opportunity),
  };
}

export function buildCalendarEvents(
  plans: CalendarPlan[],
  tasks: CalendarTask[],
): WorkspaceCalendarEvent[] {
  const events: WorkspaceCalendarEvent[] = [];
  const tasksByPlan = new Map<string, CalendarTask[]>();
  for (const task of tasks) {
    const existing = tasksByPlan.get(task.planId);
    if (existing) existing.push(task);
    else tasksByPlan.set(task.planId, [task]);
  }

  const add = (
    plan: CalendarPlan,
    kind: CalendarEventKind,
    suffix: string,
    title: string,
    startsAt: string | null,
    completed = false,
  ) => {
    if (startsAt === null) return;
    events.push({
      id: `plan:${plan.id}:${suffix}`,
      kind,
      title,
      startsAt,
      endsAt: null,
      planId: plan.id,
      opportunityId: plan.opportunityId,
      completed,
    });
  };

  for (const plan of plans) {
    add(
      plan,
      "deadline",
      "deadline",
      `Application deadline · ${plan.opportunity.title}`,
      plan.opportunity.deadline,
    );
    add(
      plan,
      "interview",
      "interview",
      `Interview · ${plan.title}`,
      plan.interviewAt,
    );
    add(
      plan,
      "program_start",
      "program_start",
      `Program starts · ${plan.opportunity.title}`,
      plan.opportunity.programStartAt,
    );
    add(
      plan,
      "program_end",
      "program_end",
      `Program ends · ${plan.opportunity.title}`,
      plan.opportunity.programEndAt,
    );
    add(
      plan,
      "reminder",
      "reminder",
      `Reminder · ${plan.title}`,
      plan.reminderAt,
    );

    for (const task of tasksByPlan.get(plan.id) ?? []) {
      add(
        plan,
        "task",
        `task:${task.id}`,
        task.title,
        task.dueDate,
        task.status === "completed",
      );
    }
  }

  return events.sort((left, right) => {
    if (left.startsAt < right.startsAt) return -1;
    if (left.startsAt > right.startsAt) return 1;
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
  });
}

async function readOwnedPlanRows(
  userId: string,
  planId?: string,
): Promise<PlanWithOpportunity[]> {
  const conditions = [eq(applicationPlansTable.userId, userId)];
  if (planId !== undefined)
    conditions.push(eq(applicationPlansTable.id, planId));
  return db
    .select({
      plan: applicationPlansTable,
      opportunity: APPLICATION_OPPORTUNITY_COLUMNS,
    })
    .from(applicationPlansTable)
    .innerJoin(
      opportunitiesTable,
      eq(applicationPlansTable.opportunityId, opportunitiesTable.id),
    )
    .where(and(...conditions))
    .orderBy(
      desc(applicationPlansTable.updatedAt),
      desc(applicationPlansTable.id),
    );
}

function groupByPlan<T extends { planId: string }>(
  rows: T[],
): Map<string, T[]> {
  const grouped = new Map<string, T[]>();
  for (const row of rows) {
    const existing = grouped.get(row.planId);
    if (existing) existing.push(row);
    else grouped.set(row.planId, [row]);
  }
  return grouped;
}

async function hydratePlans(
  userId: string,
  rows: PlanWithOpportunity[],
): Promise<WorkspaceApplicationPlan[]> {
  if (!rows.length) return [];
  const planIds = rows.map((row) => row.plan.id);
  const [taskRows, documentRows, historyRows] = await Promise.all([
    db
      .select({ task: applicationTasksTable })
      .from(applicationTasksTable)
      .innerJoin(
        applicationPlansTable,
        eq(applicationTasksTable.planId, applicationPlansTable.id),
      )
      .where(
        and(
          inArray(applicationTasksTable.planId, planIds),
          eq(applicationPlansTable.userId, userId),
        ),
      )
      .orderBy(
        asc(applicationTasksTable.createdAt),
        asc(applicationTasksTable.id),
      ),
    db
      .select({ document: applicationDocumentsTable })
      .from(applicationDocumentsTable)
      .innerJoin(
        applicationPlansTable,
        eq(applicationDocumentsTable.planId, applicationPlansTable.id),
      )
      .where(
        and(
          inArray(applicationDocumentsTable.planId, planIds),
          eq(applicationPlansTable.userId, userId),
        ),
      )
      .orderBy(
        asc(applicationDocumentsTable.createdAt),
        asc(applicationDocumentsTable.id),
      ),
    db
      .select({ entry: applicationStatusHistoryTable })
      .from(applicationStatusHistoryTable)
      .innerJoin(
        applicationPlansTable,
        eq(applicationStatusHistoryTable.planId, applicationPlansTable.id),
      )
      .where(
        and(
          inArray(applicationStatusHistoryTable.planId, planIds),
          eq(applicationPlansTable.userId, userId),
        ),
      )
      .orderBy(
        asc(applicationStatusHistoryTable.changedAt),
        asc(applicationStatusHistoryTable.id),
      ),
  ]);

  const tasksByPlan = groupByPlan(taskRows.map((row) => row.task));
  const documentsByPlan = groupByPlan(documentRows.map((row) => row.document));
  const historyByPlan = groupByPlan(historyRows.map((row) => row.entry));
  return rows.map(({ plan, opportunity }) =>
    formatApplicationPlan(
      plan,
      opportunity,
      tasksByPlan.get(plan.id) ?? [],
      documentsByPlan.get(plan.id) ?? [],
      historyByPlan.get(plan.id) ?? [],
    ),
  );
}

export async function createPlan(
  userId: string,
  opportunity: Opportunity,
): Promise<WorkspaceApplicationPlan> {
  const planId = await db.transaction(async (tx) => {
    let created = false;
    let [inserted] = await tx
      .insert(applicationPlansTable)
      .values({
        id: randomUUID(),
        userId,
        opportunityId: opportunity.id,
        title: `Application plan · ${opportunity.title}`,
        summary:
          "Suggested preparation steps only. Confirm every official requirement on the program source before acting.",
        status: "interested",
        notes: "",
        submittedAt: null,
        interviewAt: null,
        result: null,
        reminderAt: null,
      })
      .onConflictDoNothing({
        target: [
          applicationPlansTable.userId,
          applicationPlansTable.opportunityId,
        ],
      })
      .returning({ id: applicationPlansTable.id });

    if (inserted) {
      created = true;
    } else {
      [inserted] = await tx
        .select({ id: applicationPlansTable.id })
        .from(applicationPlansTable)
        .where(
          and(
            eq(applicationPlansTable.userId, userId),
            eq(applicationPlansTable.opportunityId, opportunity.id),
          ),
        )
        .limit(1)
        .for("update");
    }
    if (!inserted) throw new Error("Application plan could not be created");

    const [existingTask] = await tx
      .select({ id: applicationTasksTable.id })
      .from(applicationTasksTable)
      .where(
        and(
          eq(applicationTasksTable.planId, inserted.id),
          ownedPlanCondition(userId, inserted.id, applicationTasksTable.planId),
        ),
      )
      .limit(1)
      .for("update");
    if (!existingTask) {
      await tx.insert(applicationTasksTable).values(
        SUGGESTED_TASKS.map((task) => ({
          id: randomUUID(),
          planId: inserted.id,
          title: task.title,
          description: task.description,
          status: task.status,
          priority: task.priority,
          suggested: task.suggested,
          sourceEvidenceIds: [...task.sourceEvidenceIds],
        })),
      );
    }

    if (created) {
      await tx.insert(applicationStatusHistoryTable).values({
        id: randomUUID(),
        planId: inserted.id,
        fromStatus: null,
        toStatus: "interested",
        note: "Plan created.",
        changedAt: new Date(),
      });
    }

    // Suggested documents are deliberately not seeded. A requirement is not
    // necessarily a document, and unclear or inaccessible evidence must never
    // become an invented checklist item.
    return inserted.id;
  });

  const plan = await getPlan(userId, planId);
  if (!plan) throw new Error("Application plan could not be loaded");
  return plan;
}

export async function getPlan(
  userId: string,
  planId: string,
): Promise<WorkspaceApplicationPlan | null> {
  const [plan] = await hydratePlans(
    userId,
    await readOwnedPlanRows(userId, planId),
  );
  return plan ?? null;
}

export async function listPlans(
  userId: string,
): Promise<WorkspaceApplicationPlan[]> {
  return hydratePlans(userId, await readOwnedPlanRows(userId));
}

export async function updatePlan(
  userId: string,
  planId: string,
  input: PlanUpdateInput,
): Promise<WorkspaceApplicationPlan | null> {
  const update = await db.transaction(async (tx) => {
    let statusHistoryId: string | null = null;
    let statusChangedAt: Date | null = null;
    const [plan] = await tx
      .select()
      .from(applicationPlansTable)
      .where(
        and(
          eq(applicationPlansTable.id, planId),
          eq(applicationPlansTable.userId, userId),
        ),
      )
      .limit(1)
      .for("update");
    if (!plan) return null;

    const values: Partial<typeof applicationPlansTable.$inferInsert> = {};
    if (input.status !== undefined)
      values.status = workflowStatus(input.status);
    if (input.notes !== undefined) values.notes = input.notes;
    if (input.submittedAt !== undefined)
      values.submittedAt = toDate(input.submittedAt);
    if (input.interviewAt !== undefined)
      values.interviewAt = toDate(input.interviewAt);
    if (input.result !== undefined) values.result = input.result;
    if (input.reminderAt !== undefined)
      values.reminderAt = toDate(input.reminderAt);

    if (Object.keys(values).length) {
      const now = new Date();
      values.updatedAt = now;
      const [updated] = await tx
        .update(applicationPlansTable)
        .set(values)
        .where(
          and(
            eq(applicationPlansTable.id, plan.id),
            eq(applicationPlansTable.userId, userId),
          ),
        )
        .returning({ id: applicationPlansTable.id });
      if (!updated) return null;

      if (input.status !== undefined && input.status !== plan.status) {
        const [history] = await tx.insert(applicationStatusHistoryTable).values({
          id: randomUUID(),
          planId: plan.id,
          fromStatus: workflowStatus(plan.status),
          toStatus: workflowStatus(input.status),
          note: "",
          changedAt: now,
        }).returning({ id: applicationStatusHistoryTable.id });
        statusHistoryId = history.id;
        statusChangedAt = now;
      }
    }
    return { planId: plan.id, statusHistoryId, statusChangedAt };
  });

  if (update?.statusHistoryId && update.statusChangedAt) {
    try {
      await notifyApplicationStatus({
        planId: update.planId,
        version: update.statusHistoryId,
        occurredAt: update.statusChangedAt,
      });
    } catch (error) {
      logger.error({ err: error, planId: update.planId }, "Application status notification failed");
    }
  }
  return update === null ? null : getPlan(userId, update.planId);
}

export async function createTask(
  userId: string,
  planId: string,
  input: TaskCreateInput,
): Promise<WorkspaceApplicationTask | null> {
  return db.transaction(async (tx) => {
    const [ownedPlan] = await tx
      .select({ id: applicationPlansTable.id })
      .from(applicationPlansTable)
      .where(
        and(
          eq(applicationPlansTable.id, planId),
          eq(applicationPlansTable.userId, userId),
        ),
      )
      .limit(1)
      .for("update");
    if (!ownedPlan) return null;

    const [task] = await tx
      .insert(applicationTasksTable)
      .values({
        id: randomUUID(),
        planId,
        title: input.title,
        description: input.description ?? "",
        status: "todo",
        priority: taskPriority(input.priority ?? "medium"),
        dueDate: input.dueDate === undefined ? null : toDate(input.dueDate),
        suggested: false,
        sourceEvidenceIds: [],
      })
      .returning();
    return formatTask(task);
  });
}

export async function updateTask(
  userId: string,
  planId: string,
  taskId: string,
  input: TaskUpdateInput,
): Promise<WorkspaceApplicationTask | null> {
  return db.transaction(async (tx) => {
    const [ownedPlan] = await tx
      .select({ id: applicationPlansTable.id })
      .from(applicationPlansTable)
      .where(
        and(
          eq(applicationPlansTable.id, planId),
          eq(applicationPlansTable.userId, userId),
        ),
      )
      .limit(1)
      .for("update");
    if (!ownedPlan) return null;

    const values: Partial<typeof applicationTasksTable.$inferInsert> = {};
    if (input.title !== undefined) values.title = input.title;
    if (input.description !== undefined) values.description = input.description;
    if (input.status !== undefined) values.status = taskStatus(input.status);
    if (input.priority !== undefined)
      values.priority = taskPriority(input.priority);
    if (input.dueDate !== undefined) values.dueDate = toDate(input.dueDate);
    const condition = and(
      eq(applicationTasksTable.id, taskId),
      eq(applicationTasksTable.planId, planId),
      ownedPlanCondition(userId, planId, applicationTasksTable.planId),
    );

    if (!Object.keys(values).length) {
      const [task] = await tx
        .select()
        .from(applicationTasksTable)
        .where(condition)
        .limit(1);
      return task ? formatTask(task) : null;
    }

    values.updatedAt = new Date();
    const [task] = await tx
      .update(applicationTasksTable)
      .set(values)
      .where(condition)
      .returning();
    return task ? formatTask(task) : null;
  });
}

export async function deleteTask(
  userId: string,
  planId: string,
  taskId: string,
): Promise<WorkspaceApplicationPlan | null> {
  const deleted = await db.transaction(async (tx) => {
    const [ownedPlan] = await tx
      .select({ id: applicationPlansTable.id })
      .from(applicationPlansTable)
      .where(
        and(
          eq(applicationPlansTable.id, planId),
          eq(applicationPlansTable.userId, userId),
        ),
      )
      .limit(1)
      .for("update");
    if (!ownedPlan) return false;

    const [task] = await tx
      .delete(applicationTasksTable)
      .where(
        and(
          eq(applicationTasksTable.id, taskId),
          eq(applicationTasksTable.planId, planId),
          ownedPlanCondition(userId, planId, applicationTasksTable.planId),
        ),
      )
      .returning({ id: applicationTasksTable.id });
    return Boolean(task);
  });
  return deleted ? getPlan(userId, planId) : null;
}

export async function createDocument(
  userId: string,
  planId: string,
  input: DocumentCreateInput,
): Promise<WorkspaceApplicationDocument | null> {
  return db.transaction(async (tx) => {
    const [ownedPlan] = await tx
      .select({ id: applicationPlansTable.id })
      .from(applicationPlansTable)
      .where(
        and(
          eq(applicationPlansTable.id, planId),
          eq(applicationPlansTable.userId, userId),
        ),
      )
      .limit(1)
      .for("update");
    if (!ownedPlan) return null;

    const [document] = await tx
      .insert(applicationDocumentsTable)
      .values({
        id: randomUUID(),
        planId,
        title: input.title,
        description: input.description ?? "",
        completed: false,
        required: input.required ?? true,
        custom: true,
        dueDate: input.dueDate === undefined ? null : toDate(input.dueDate),
        sourceEvidenceIds: [],
      })
      .returning();
    return formatDocument(document);
  });
}

export async function updateDocument(
  userId: string,
  planId: string,
  documentId: string,
  input: DocumentUpdateInput,
): Promise<WorkspaceApplicationDocument | null> {
  return db.transaction(async (tx) => {
    const [ownedPlan] = await tx
      .select({ id: applicationPlansTable.id })
      .from(applicationPlansTable)
      .where(
        and(
          eq(applicationPlansTable.id, planId),
          eq(applicationPlansTable.userId, userId),
        ),
      )
      .limit(1)
      .for("update");
    if (!ownedPlan) return null;

    const values: Partial<typeof applicationDocumentsTable.$inferInsert> = {};
    if (input.title !== undefined) values.title = input.title;
    if (input.description !== undefined) values.description = input.description;
    if (input.completed !== undefined) values.completed = input.completed;
    if (input.required !== undefined) values.required = input.required;
    if (input.dueDate !== undefined) values.dueDate = toDate(input.dueDate);
    const condition = and(
      eq(applicationDocumentsTable.id, documentId),
      eq(applicationDocumentsTable.planId, planId),
      ownedPlanCondition(userId, planId, applicationDocumentsTable.planId),
    );

    if (!Object.keys(values).length) {
      const [document] = await tx
        .select()
        .from(applicationDocumentsTable)
        .where(condition)
        .limit(1);
      return document ? formatDocument(document) : null;
    }

    values.updatedAt = new Date();
    const [document] = await tx
      .update(applicationDocumentsTable)
      .set(values)
      .where(condition)
      .returning();
    return document ? formatDocument(document) : null;
  });
}

export async function deleteDocument(
  userId: string,
  planId: string,
  documentId: string,
): Promise<WorkspaceApplicationPlan | null> {
  const deleted = await db.transaction(async (tx) => {
    const [ownedPlan] = await tx
      .select({ id: applicationPlansTable.id })
      .from(applicationPlansTable)
      .where(
        and(
          eq(applicationPlansTable.id, planId),
          eq(applicationPlansTable.userId, userId),
        ),
      )
      .limit(1)
      .for("update");
    if (!ownedPlan) return false;

    const [document] = await tx
      .delete(applicationDocumentsTable)
      .where(
        and(
          eq(applicationDocumentsTable.id, documentId),
          eq(applicationDocumentsTable.planId, planId),
          ownedPlanCondition(userId, planId, applicationDocumentsTable.planId),
        ),
      )
      .returning({ id: applicationDocumentsTable.id });
    return Boolean(document);
  });
  return deleted ? getPlan(userId, planId) : null;
}

export async function listCalendar(
  userId: string,
): Promise<WorkspaceCalendarEvent[]> {
  const rows = await readOwnedPlanRows(userId);
  if (!rows.length) return [];
  const plans = rows.map(({ plan, opportunity }) =>
    formatApplicationPlan(plan, opportunity, [], [], []),
  );
  const tasks = await db
    .select({ task: applicationTasksTable })
    .from(applicationTasksTable)
    .innerJoin(
      applicationPlansTable,
      eq(applicationTasksTable.planId, applicationPlansTable.id),
    )
    .where(
      and(
        inArray(
          applicationTasksTable.planId,
          plans.map((plan) => plan.id),
        ),
        eq(applicationPlansTable.userId, userId),
        isNotNull(applicationTasksTable.dueDate),
      ),
    )
    .orderBy(asc(applicationTasksTable.dueDate), asc(applicationTasksTable.id));
  return buildCalendarEvents(
    plans,
    tasks.map((row) => formatTask(row.task)),
  );
}
