-- AN APPROVAL'S TASKS CARRY TWO OF ITS STEP'S SETTINGS:
--   urgent         listed first in the inbox, marked in the host's Tasks panel,
--                  "Urgent:" before its email's subject
--   emailTemplate  the designed email (the host's template store, by name)
--                  each approver is sent — with Approve / Reject in it — in
--                  place of the host's plain "You have a task" mail
ALTER TABLE "workflow_tasks" ADD COLUMN IF NOT EXISTS "urgent" boolean NOT NULL DEFAULT false;
ALTER TABLE "workflow_tasks" ADD COLUMN IF NOT EXISTS "emailTemplate" varchar(255);
