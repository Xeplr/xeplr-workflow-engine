// WHOSE WORKFLOW IS THIS — the default every tenant gets, or one tenant's copy.
//
// A flow saved for everyone has '*' in its tenant columns; @xeplr/db's query()
// already reads '*' as "every tenant" (`mtIdN = <request's> OR mtIdN = '*'`),
// so a request sees the default AND its own copies of one key side by side.
// Which of them it means is the MOST SPECIFIC one: a row naming the request's
// own tenant at more levels beats one that names it at fewer.
//
//   ('*', '*')            the default        level 0
//   (client, '*')         a client's copy    level 1
//   (client, plant)       a plant's copy     level 2
//
// This module only answers that question and says what tenant values a copy
// at a given level is written with. It holds no rows and does no queries.

var dbLib = require('@xeplr/db');

var MT_ALL = dbLib.MT_ALL || '*';

function config() {
  return (dbLib.getMtConfig && dbLib.getMtConfig()) || { enabled: false, levels: 0, slots: {} };
}

function context() {
  return (dbLib.getMtContext && dbLib.getMtContext()) || {};
}

/**
 * How many leading tenant levels `row` names for itself (rather than '*').
 * 0 for a default. A row with a gap ('*' then a value) counts only up to the
 * gap — it is not a shape this engine writes.
 */
function levelOf(row) {
  var cfg = config();
  if (!cfg.enabled) return 0;
  var n = 0;
  for (var lvl = 1; lvl <= cfg.levels; lvl++) {
    var v = row && row['mtId' + lvl];
    if (!v || v === MT_ALL) break;
    n = lvl;
  }
  return n;
}

/** 'default' for level 0, else the tenancy level's own name ('client', 'plant'). */
function nameOfLevel(level) {
  if (!level) return 'default';
  var slot = config().slots['l' + level];
  var name = slot && slot.name ? String(slot.name) : 'l' + level;
  return name.replace(/Id$/, '');
}

/** What a row is, as an app says it: { level, scope: 'default' | 'client' | … }. */
function describe(row) {
  var level = levelOf(row);
  return { level: level, scope: nameOfLevel(level) };
}

/**
 * The most specific of `rows` for the current request — rows a scoped query
 * returned, so each is either the request's own at a level or '*'. Ties (two
 * rows at one level — not something this engine writes) keep the first.
 */
function mostSpecific(rows) {
  var best = null;
  var bestLevel = -1;
  (rows || []).forEach(function(r) {
    var l = levelOf(r);
    if (l > bestLevel) { best = r; bestLevel = l; }
  });
  return best;
}

/**
 * The deepest level the current request can write a copy at: the number of
 * tenancy levels registered (and present in the request). 0 when the app is
 * not multi-tenant — then there is only ever the one workflow per key.
 */
function deepestLevel() {
  var cfg = config();
  if (!cfg.enabled) return 0;
  var ctx = context();
  var n = 0;
  for (var lvl = 1; lvl <= cfg.levels; lvl++) {
    if (!ctx['mtId' + lvl]) break;
    n = lvl;
  }
  return n;
}

/** 'default' | 'client' | 'plant' | a number → the level, or null if unknown. */
function levelFor(scope) {
  if (scope === undefined || scope === null || scope === '') return null;
  if (typeof scope === 'number') return scope;
  if (/^\d+$/.test(String(scope))) return Number(scope);
  if (scope === 'default' || scope === MT_ALL) return 0;
  var cfg = config();
  for (var lvl = 1; lvl <= cfg.levels; lvl++) {
    if (nameOfLevel(lvl) === scope) return lvl;
  }
  return null;
}

/**
 * The tenant columns a row at `level` is written with, from the request:
 * the request's own ids down to `level`, '*' below it. Written through
 * unscopedQuery() — a scoped insert refuses '*' by design.
 */
function columnsFor(level) {
  var cfg = config();
  var ctx = context();
  var out = {};
  if (!cfg.enabled) return out;
  for (var lvl = 1; lvl <= cfg.levels; lvl++) {
    out['mtId' + lvl] = lvl <= level ? ctx['mtId' + lvl] : MT_ALL;
  }
  return out;
}

module.exports = {
  MT_ALL: MT_ALL,
  levelOf: levelOf,
  nameOfLevel: nameOfLevel,
  describe: describe,
  mostSpecific: mostSpecific,
  deepestLevel: deepestLevel,
  levelFor: levelFor,
  columnsFor: columnsFor
};
