var { BaseModel } = require('@xeplr/db');

// A record going through a workflow — see 0029_cases_and_copies.sql and
// lib/cases.js. Written by the engine only: started by cases.start(), kept up
// to date by the runner (cases.runChanged), never edited through a document.

class WorkflowCase extends BaseModel {
  static get tableName() { return 'workflow_cases'; }
  static get idColumn() { return 'id'; }

  static get jsonSchema() {
    return {
      type: 'object',
      required: ['id', 'subjectType', 'subjectId', 'flowKey', 'workflowId'],
      properties: {
        id: { type: 'string', maxLength: 25 },
        subjectType: { type: 'string', maxLength: 64 },
        subjectId: { type: 'string', maxLength: 64 },
        flowKey: { type: 'string', maxLength: 64 },
        workflowId: { type: 'string', maxLength: 25 },
        runId: { type: ['string', 'null'], maxLength: 25 },
        status: { type: 'string', enum: ['open', 'done', 'failed', 'cancelled'] },
        currentSteps: { type: ['array', 'null'] },
        assignees: { type: ['array', 'null'] },
        dueAt: { type: ['string', 'null'] },
        ownerUserId: { type: ['string', 'null'], maxLength: 25 },
        reopenedCount: { type: 'integer' },
        closedAt: { type: ['string', 'null'] },
        isActive: { type: 'boolean' },
        recordCreatedDate: { type: ['string', 'null'] },
        recordModifiedDate: { type: ['string', 'null'] },
        recordCreatedBy: { type: ['string', 'null'], maxLength: 25 },
        recordModifiedBy: { type: ['string', 'null'], maxLength: 25 }
      }
    };
  }
}

module.exports = WorkflowCase;
