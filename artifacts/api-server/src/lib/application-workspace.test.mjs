import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

register("./test/ts-extension-hooks.mjs", import.meta.url);

process.env.DATABASE_URL ||=
  "postgres://test:test@127.0.0.1:5432/opportunityai_test";

const {
  APPLICATION_STATUSES,
  SUGGESTED_TASKS,
  buildCalendarEvents,
  formatApplicationPlan,
} = await import("./application-workspace.ts");

const opportunity = {
  id: "opportunity-1",
  title: "Source-backed fellowship",
  organizerName: "Example Foundation",
  officialUrl: "https://example.org/fellowship",
  applicationUrl: "https://example.org/apply",
  deadline: new Date("2027-01-15T23:59:00.000Z"),
  programStartAt: new Date("2027-06-01T00:00:00.000Z"),
  programEndAt: new Date("2027-08-31T00:00:00.000Z"),
  availabilityStatus: "OPEN_NOW",
};

const planRow = {
  id: "plan-1",
  userId: "user-1",
  opportunityId: opportunity.id,
  title: "Application plan · Source-backed fellowship",
  summary: "Confirm official requirements before acting.",
  status: "preparing",
  notes: "Manual workflow only.",
  submittedAt: null,
  interviewAt: new Date("2027-03-10T14:00:00.000Z"),
  result: null,
  reminderAt: new Date("2027-01-08T09:00:00.000Z"),
  createdAt: new Date("2026-10-01T10:00:00.000Z"),
  updatedAt: new Date("2026-10-02T10:00:00.000Z"),
};

const taskRows = [
  {
    id: "task-1",
    planId: planRow.id,
    title: "Completed task",
    description: "Done",
    status: "completed",
    priority: "high",
    dueDate: new Date("2027-01-10T12:00:00.000Z"),
    suggested: false,
    sourceEvidenceIds: [],
    createdAt: new Date("2026-10-01T11:00:00.000Z"),
    updatedAt: new Date("2026-10-03T11:00:00.000Z"),
  },
  {
    id: "task-2",
    planId: planRow.id,
    title: "Open task",
    description: "Still to do",
    status: "todo",
    priority: "medium",
    dueDate: null,
    suggested: true,
    sourceEvidenceIds: [],
    createdAt: new Date("2026-10-01T12:00:00.000Z"),
    updatedAt: new Date("2026-10-01T12:00:00.000Z"),
  },
];

const documentRows = [
  {
    id: "document-1",
    planId: planRow.id,
    title: "Custom document",
    description: "User supplied",
    completed: true,
    required: true,
    custom: true,
    dueDate: new Date("2027-01-09T12:00:00.000Z"),
    sourceEvidenceIds: [],
    createdAt: new Date("2026-10-01T13:00:00.000Z"),
    updatedAt: new Date("2026-10-04T13:00:00.000Z"),
  },
  {
    id: "document-2",
    planId: planRow.id,
    title: "Optional document",
    description: "",
    completed: false,
    required: false,
    custom: true,
    dueDate: null,
    sourceEvidenceIds: [],
    createdAt: new Date("2026-10-01T14:00:00.000Z"),
    updatedAt: new Date("2026-10-01T14:00:00.000Z"),
  },
];

const historyRows = [
  {
    id: "history-1",
    planId: planRow.id,
    fromStatus: null,
    toStatus: "interested",
    note: "Plan created.",
    changedAt: new Date("2026-10-01T10:00:00.000Z"),
  },
  {
    id: "history-2",
    planId: planRow.id,
    fromStatus: "interested",
    toStatus: "preparing",
    note: "",
    changedAt: new Date("2026-10-02T10:00:00.000Z"),
  },
];

test("application statuses and conservative suggested tasks use the exact supported vocabulary", () => {
  assert.deepEqual(APPLICATION_STATUSES, [
    "interested",
    "preparing",
    "ready_to_submit",
    "submitted",
    "interview",
    "accepted",
    "rejected",
    "withdrawn",
  ]);
  assert.equal(SUGGESTED_TASKS.length, 4);
  assert.deepEqual(
    SUGGESTED_TASKS.map((task) => task.title),
    [
      "Read official eligibility requirements",
      "Create or confirm your application account",
      "Prepare your application materials",
      "Review before submitting manually",
    ],
  );
  for (const task of SUGGESTED_TASKS) {
    assert.equal(task.status, "todo");
    assert.equal(task.suggested, true);
    assert.deepEqual(task.sourceEvidenceIds, []);
  }
});

test("plan formatting includes the full opportunity snapshot, ISO dates, history, and both progress ratios", () => {
  const formatted = formatApplicationPlan(
    planRow,
    opportunity,
    taskRows,
    documentRows,
    historyRows,
  );

  assert.deepEqual(formatted.opportunity, {
    id: "opportunity-1",
    title: "Source-backed fellowship",
    organizerName: "Example Foundation",
    officialUrl: "https://example.org/fellowship",
    applicationUrl: "https://example.org/apply",
    deadline: "2027-01-15T23:59:00.000Z",
    programStartAt: "2027-06-01T00:00:00.000Z",
    programEndAt: "2027-08-31T00:00:00.000Z",
    availabilityStatus: "OPEN_NOW",
  });
  assert.equal(formatted.status, "preparing");
  assert.equal(formatted.submittedAt, null);
  assert.equal(formatted.interviewAt, "2027-03-10T14:00:00.000Z");
  assert.equal(formatted.reminderAt, "2027-01-08T09:00:00.000Z");
  assert.equal(formatted.createdAt, "2026-10-01T10:00:00.000Z");
  assert.equal(formatted.updatedAt, "2026-10-02T10:00:00.000Z");
  assert.equal(formatted.tasks[0].dueDate, "2027-01-10T12:00:00.000Z");
  assert.equal(formatted.tasks[0].createdAt, "2026-10-01T11:00:00.000Z");
  assert.equal(formatted.tasks[0].updatedAt, "2026-10-03T11:00:00.000Z");
  assert.equal(formatted.documents[0].dueDate, "2027-01-09T12:00:00.000Z");
  assert.equal(formatted.documents[0].createdAt, "2026-10-01T13:00:00.000Z");
  assert.equal(formatted.documents[0].updatedAt, "2026-10-04T13:00:00.000Z");
  assert.deepEqual(
    formatted.history.map(({ fromStatus, toStatus, changedAt }) => ({
      fromStatus,
      toStatus,
      changedAt,
    })),
    [
      {
        fromStatus: null,
        toStatus: "interested",
        changedAt: "2026-10-01T10:00:00.000Z",
      },
      {
        fromStatus: "interested",
        toStatus: "preparing",
        changedAt: "2026-10-02T10:00:00.000Z",
      },
    ],
  );
  assert.equal(formatted.progress, 0.5);
  assert.equal(formatted.documentProgress, 0.5);
});

test("empty task and document collections have zero progress without inventing dates", () => {
  const formatted = formatApplicationPlan(planRow, opportunity, [], [], []);
  assert.equal(formatted.progress, 0);
  assert.equal(formatted.documentProgress, 0);
  assert.equal(formatted.submittedAt, null);
  assert.equal(formatted.interviewAt, "2027-03-10T14:00:00.000Z");
  assert.deepEqual(formatted.documents, []);
});

test("formatting rejects statuses outside the manual workflow vocabulary", () => {
  assert.throws(
    () =>
      formatApplicationPlan(
        { ...planRow, status: "applied" },
        opportunity,
        [],
        [],
        [],
      ),
    /Invalid application status/,
  );
});

test("calendar includes real dates and all due tasks with stable ids, kinds, ordering, and completion", () => {
  const formatted = formatApplicationPlan(
    planRow,
    opportunity,
    taskRows,
    [],
    [],
  );
  const tasks = [
    ...formatted.tasks,
    {
      id: "task-3",
      planId: planRow.id,
      title: "Blocked task",
      status: "blocked",
      dueDate: "2027-01-11T12:00:00.000Z",
    },
    {
      id: "task-4",
      planId: planRow.id,
      title: "Undated task",
      status: "in_progress",
      dueDate: null,
    },
  ];
  const events = buildCalendarEvents([formatted], tasks);

  assert.equal(events.length, 7);
  assert.deepEqual(
    events.map((event) => event.startsAt),
    [
      "2027-01-08T09:00:00.000Z",
      "2027-01-10T12:00:00.000Z",
      "2027-01-11T12:00:00.000Z",
      "2027-01-15T23:59:00.000Z",
      "2027-03-10T14:00:00.000Z",
      "2027-06-01T00:00:00.000Z",
      "2027-08-31T00:00:00.000Z",
    ].sort(),
  );
  assert.deepEqual(
    events
      .filter((event) => event.kind === "task")
      .map((event) => [event.id, event.completed]),
    [
      ["plan:plan-1:task:task-1", true],
      ["plan:plan-1:task:task-3", false],
    ],
  );
  assert.deepEqual(
    events.filter((event) => event.kind !== "task").map((event) => event.id),
    [
      "plan:plan-1:reminder",
      "plan:plan-1:deadline",
      "plan:plan-1:interview",
      "plan:plan-1:program_start",
      "plan:plan-1:program_end",
    ],
  );
  assert.equal(
    events.some((event) => event.title === "Undated task"),
    false,
  );
  assert.equal(
    events.some((event) => event.kind === "submitted"),
    false,
  );
  assert.equal(new Set(events.map((event) => event.id)).size, events.length);
  for (const event of events) {
    assert.equal(event.planId, planRow.id);
    assert.equal(event.opportunityId, opportunity.id);
    assert.equal(event.endsAt, null);
    assert.equal(Number.isNaN(Date.parse(event.startsAt)), false);
  }
});

test("calendar omits unknown dates rather than inventing deadlines, interviews, or program dates", () => {
  const undated = formatApplicationPlan(
    { ...planRow, interviewAt: null, reminderAt: null },
    {
      ...opportunity,
      deadline: null,
      programStartAt: null,
      programEndAt: null,
    },
    [],
    [],
    [],
  );
  assert.deepEqual(buildCalendarEvents([undated], []), []);
});
