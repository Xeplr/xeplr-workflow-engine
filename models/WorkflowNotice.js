var { BaseModel } = require('@xeplr/db');

// A message the engine wants sent — see 0030_people_and_notices.sql and
// lib/notices.js. Written by the engine when a task is assigned, reminded,
// escalated or has nobody to go to; delivered by the sweep through the host.

class WorkflowNotice extends BaseModel {
  static get tableName() { return 'workflow_notices'; }
  static get idColumn() { return 'id'; }

  static get jsonSchema() {
    return {
      type: 'object',
      required: ['id', 'event', 'dedupeKey', 'status'],
      properties: {
        id: { type: 'string', maxLength: 25 },
        event: { type: 'string', maxLength: 32 },
        taskId: { type: ['string', 'null'], maxLength: 25 },
        runId: { type: ['string', 'null'], maxLength: 25 },
        caseId: { type: ['string', 'null'], maxLength: 25 },
        stepKey: { type: ['string', 'null'], maxLength: 64 },
        to: { type: ['array', 'null'] },
        cc: { type: ['array', 'null'] },
        info: { type: ['object', 'null'] },
        dedupeKey: { type: 'string', maxLength: 160 },
        status: { type: 'string', enum: ['pending', 'held', 'sent', 'failed', 'dropped', 'nobody'] },
        attempts: { type: 'integer' },
        nextAttemptAt: { type: ['string', 'null'] },
        lastError: { type: ['string', 'null'] },
        sentAt: { type: ['string', 'null'] },
        sentTo: { type: ['array', 'null'] },
        isActive: { type: 'boolean' },
        recordCreatedDate: { type: ['string', 'null'] },
        recordModifiedDate: { type: ['string', 'null'] },
        recordCreatedBy: { type: ['string', 'null'], maxLength: 25 },
        recordModifiedBy: { type: ['string', 'null'], maxLength: 25 }
      }
    };
  }
}

module.exports = WorkflowNotice;
