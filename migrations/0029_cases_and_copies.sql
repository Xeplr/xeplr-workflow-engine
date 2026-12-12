-- 0029_cases_and_copies.sql
--
-- A RECORD GOES THROUGH A WORKFLOW, AND EACH CLIENT MAY HAVE ITS OWN.
--
-- 1. COPIES. A flow saved for every client is stored with its tenant columns
--    set to '*' — the convention @xeplr/db already reads as "every tenant"
--    (query() is `mtIdN = <request's> OR mtIdN = '*'`). A client that edits it
--    gets a copy: the same key, its own mtId1, mtId2 '*'. The unique index of
--    0013 is over (mtId1, mtId2, key), so the default and every client's copy
--    sit side by side. Which one a request means is "the most specific one"
--    (lib/scopes.js) — plant, then client, then '*'.
--
--    `copiedFromId` / `copiedFromVersion` say where a copy came from, so the
--    designer can say "the default has changed since this copy" and offer to
--    go back to it. Null on a default and on anything never copied.
--
-- 2. CASES. One row per record going through a workflow — a complaint through
--    its 8D. The engine never joins the app's tables: the record is a type and
--    an id. Kept up to date by the runner each time the run settles
--    (lib/cases.js → runChanged), so a board of cases is one query.
--
--    status: open · done · failed · cancelled
--
-- Additive only: no existing column changes meaning, and a flow or a run that
-- has nothing to do with a case behaves exactly as before.

ALTER TABLE "workflows" ADD COLUMN IF NOT EXISTS "copiedFromId" varchar(25);
ALTER TABLE "workflows" ADD COLUMN IF NOT EXISTS "copiedFromVersion" integer;
ALTER TABLE "workflows" ADD COLUMN IF NOT EXISTS "copiedAt" timestamptz;

CREATE TABLE IF NOT EXISTS "workflow_cases" (
  "id" varchar(25) PRIMARY KEY,
  -- The record: the app's own words for what it is, and its id.
  "subjectType" varchar(64) NOT NULL,
  "subjectId" varchar(64) NOT NULL,
  -- The flow it follows: the key it was started with, the row that key
  -- resolved to for this tenant (a default or a copy), and the run.
  "flowKey" varchar(64) NOT NULL,
  "workflowId" varchar(25) NOT NULL,
  "runId" varchar(25),
  "status" varchar(20) NOT NULL DEFAULT 'open',
  -- The step(s) open now: [{ stepKey, stepName, screen, since }]. More than
  -- one when the run waits on parallel paths.
  "currentSteps" jsonb,
  -- Who it is waiting for — filled in by a later change (people per step).
  "assignees" jsonb,
  "dueAt" timestamptz,
  "ownerUserId" varchar(25),
  "reopenedCount" integer NOT NULL DEFAULT 0,
  "closedAt" timestamptz,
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

-- ONE LIVE CASE PER RECORD AND FLOW. A second start for the same complaint
-- finds the first rather than opening another. A finished case does not block
-- a new one (a record may go through the flow again).
CREATE UNIQUE INDEX IF NOT EXISTS "workflow_cases_one_open"
  ON "workflow_cases" (COALESCE("mtId1", ''), COALESCE("mtId2", ''), "subjectType", "subjectId", "flowKey")
  WHERE "status" = 'open' AND "isActive";

CREATE INDEX IF NOT EXISTS "workflow_cases_run" ON "workflow_cases" ("runId");
CREATE INDEX IF NOT EXISTS "workflow_cases_board" ON "workflow_cases" ("flowKey", "status");
