-- A CHILD THAT WAITS GIVES UP ITS PLACE. A "Go one by one" arrow runs at most
-- `limit` children at once; the rest queue. A child parked on a wait (a
-- customer's reply, an approval, a time) is not working, so the first time it
-- parks the next queued sibling starts — and when it later ends it starts
-- nobody, its place long given. Before, a waiting child kept its place: 500
-- customers, 10 emails, and the rest sent only as those 10 replied.
ALTER TABLE "workflow_run_edges" ADD COLUMN IF NOT EXISTS "slotGivenUp" boolean NOT NULL DEFAULT false;
