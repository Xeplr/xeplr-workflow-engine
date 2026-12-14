-- PEOPLE ON A STEP, AND NOTICES THAT ARE NEVER LOST.
--
-- A task can now be for a named person the host resolved from a rule ("the
-- Controller at this plant", "the case's owner"): assigneeName is how a list
-- shows them. caseId ties a task to its case, so a case's page lists its tasks
-- without going through runs.
--
-- workflow_notices: every message the engine wants sent — a task assigned, a
-- reminder, an escalation, nobody to send it to — is a ROW, written when the
-- thing happens, and delivered by the sweep through the host. A message is
-- marked sent only once the host says so; a failure is retried with growing
-- gaps; mail not set up holds it; a task answered drops what it no longer
-- needs. Nothing is fire-and-forget, so nothing is silently missed.

ALTER TABLE "workflow_tasks" ADD COLUMN IF NOT EXISTS "assigneeName" varchar(255);
ALTER TABLE "workflow_tasks" ADD COLUMN IF NOT EXISTS "caseId" varchar(25);
CREATE INDEX IF NOT EXISTS "workflow_tasks_case_index" ON "workflow_tasks" ("caseId");

CREATE TABLE IF NOT EXISTS "workflow_notices" (
  "id" varchar(25) PRIMARY KEY,
  -- What happened: assigned | reminder | escalated | overdue | nobody | undelivered
  "event" varchar(32) NOT NULL,
  "taskId" varchar(25),
  "runId" varchar(25),
  "caseId" varchar(25),
  "stepKey" varchar(64),
  -- Who it is for, as the engine knows them (a user id, an email, a role at a
  -- scope); the host turns a role into people when it delivers.
  "to" jsonb,
  "cc" jsonb,
  -- What a message needs: the step's name, how long it waited, who it moved from.
  "info" jsonb,
  -- One notice per thing that happened: (task, event, sequence).
  "dedupeKey" varchar(160) NOT NULL,
  -- pending → sent | failed | dropped | nobody; held while the host cannot send at all.
  "status" varchar(20) NOT NULL DEFAULT 'pending',
  "attempts" integer NOT NULL DEFAULT 0,
  "nextAttemptAt" timestamptz,
  "lastError" text,
  "sentAt" timestamptz,
  -- Who it actually went to, as the host reported.
  "sentTo" jsonb,
  "isActive" boolean DEFAULT true,
  "mtId1" varchar(25),
  "mtId2" varchar(25),
  "mtId3" varchar(25),
  "mtId4" varchar(25),
  "recordCreatedDate" timestamptz,
  "recordModifiedDate" timestamptz,
  "recordCreatedBy" varchar(25),
  "recordModifiedBy" varchar(25)
);

CREATE UNIQUE INDEX IF NOT EXISTS "workflow_notices_once" ON "workflow_notices" ("dedupeKey");
CREATE INDEX IF NOT EXISTS "workflow_notices_due" ON "workflow_notices" ("nextAttemptAt") WHERE "status" IN ('pending', 'held');
CREATE INDEX IF NOT EXISTS "workflow_notices_task" ON "workflow_notices" ("taskId");
CREATE INDEX IF NOT EXISTS "workflow_notices_case" ON "workflow_notices" ("caseId");
