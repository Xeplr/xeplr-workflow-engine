var { BaseModel } = require('@xeplr/db');

// The document. Mounted through genericRoute as the parent of `steps` — one
// POST /workflows/save writes the workflow and its whole step list in a
// single transaction (see routes/index.js). Everything about a RUN of this
// document — WorkflowRun, WorkflowStepRun, WorkflowResumeKey,
// WorkflowRunEdge — is deliberately a separate model family, not part of
// this hierarchy: a run is not something you edit by saving the workflow.

var SYNC_IDS = '__workflowScheduleIds';

class Workflow extends BaseModel {
  static get tableName() { return 'workflows'; }
  static get idColumn() { return 'id'; }

  static get jsonSchema() {
    return {
      type: 'object',
      required: ['id', 'name'],
      properties: {
        id: { type: 'string', maxLength: 25 },
        name: { type: 'string', maxLength: 255 },
        // A STABLE, AUTHOR-CHOSEN HANDLE, and only a FLOW has one. The flows
        // facade addresses a flow by key in its URLs (GET /flows/:key), so the
        // app that designs the screens refers to it by a name it chose rather
        // than by an id this database minted. Null for every ordinary
        // workflow — the builder finds those by id. See migrations/0013.
        key: { type: ['string', 'null'], maxLength: 64 },
        description: { type: ['string', 'null'], maxLength: 1000 },
        // [{ name, type, required, default, description, order }]
        params: { type: ['array', 'null'] },
        // WHAT STARTS A RUN — { kind, … }, one shape per kind (migrations/0014),
        // acted on by lib/triggers.js: manual, api, schedule, job, and any kind
        // a host registers. Checked on every write (below), so a trigger that
        // could never fire is refused when it is saved, not discovered later.
        trigger: { type: ['object', 'null'] },
        // How many times one step may run in one run before it is stopped as a loop (null: 100).
        maxStepRuns: { type: ['integer', 'null'], minimum: 1 },
        status: { type: 'string', maxLength: 20 },
        // WHAT THE BUILDER OFFERS, not what the engine does — 'workflow' (the
        // action catalogue), 'jobs' (the job list), or 'screens' (a flow,
        // designed in another app entirely through the /flows facade and
        // read-only in this product's own builder). workflowRunner never reads
        // it. See migrations/0012 and 0013.
        kind: { type: 'string', enum: ['workflow', 'jobs', 'screens'] },
        // WHERE A CLIENT'S COPY CAME FROM (0029): the default's id and the
        // version it had when copied, so "the default has changed since" can
        // be said. Null on a default and on anything never copied.
        copiedFromId: { type: ['string', 'null'], maxLength: 25 },
        copiedFromVersion: { type: ['integer', 'null'] },
        copiedAt: { type: ['string', 'null'] },
        isActive: { type: 'boolean' },
        recordCreatedDate: { type: ['string', 'null'] },
        recordModifiedDate: { type: ['string', 'null'] },
        recordCreatedBy: { type: ['string', 'null'], maxLength: 25 },
        recordModifiedBy: { type: ['string', 'null'], maxLength: 25 }
      }
    };
  }

  $beforeInsert(queryContext) {
    super.$beforeInsert(queryContext);
    if (!this.status) this.status = 'draft';
    if (this.trigger !== undefined) this.trigger = require('../lib/triggers').validate(this.trigger);
  }

  $beforeUpdate(opt, ctx) {
    super.$beforeUpdate(opt, ctx);
    if (this.trigger !== undefined) this.trigger = require('../lib/triggers').validate(this.trigger);
  }

  // A WORKFLOW "ON A SCHEDULE" IS A JOB (lib/schedules.js). Every write that
  // can change whether it has one — a save, a publish, a trigger switched off,
  // a delete (a soft one: isActive = false) — keeps that job in line, after
  // the save commits. The ids are taken BEFORE an update: afterwards a deleted
  // row no longer matches the query's own isActive filter.
  static async beforeUpdate(args) {
    var rows = await args.asFindQuery().select(this.tableName + '.id');
    args.context[SYNC_IDS] = (args.context[SYNC_IDS] || []).concat(rows.map(function(r) { return r.id; }));
  }

  static async afterUpdate(args) {
    var ids = args.context[SYNC_IDS] || [];
    args.context[SYNC_IDS] = [];
    await require('../lib/schedules').syncLater(ids, args.context, args.transaction);
  }

  static async afterInsert(args) {
    var ids = (args.inputItems || []).map(function(w) { return w.id; });
    await require('../lib/schedules').syncLater(ids, args.context, args.transaction);
  }

  static async beforeDelete(args) {
    var rows = await args.asFindQuery().select(this.tableName + '.id');
    args.context[SYNC_IDS] = (args.context[SYNC_IDS] || []).concat(rows.map(function(r) { return r.id; }));
  }

  static async afterDelete(args) {
    var ids = args.context[SYNC_IDS] || [];
    args.context[SYNC_IDS] = [];
    await require('../lib/schedules').syncLater(ids, args.context, args.transaction);
  }

  static get relationMappings() {
    var WorkflowStep = require('./WorkflowStep');
    return {
      steps: {
        relation: BaseModel.HasManyRelation,
        modelClass: WorkflowStep,
        join: { from: 'workflows.id', to: 'workflow_steps.workflowId' }
      }
    };
  }
}

module.exports = Workflow;
