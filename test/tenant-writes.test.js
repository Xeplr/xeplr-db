// A save may not choose its tenant. Live Postgres: creates and drops its own
// database. The requests go through the real mtMiddleware(), the rows through
// real Objection models, and every check reads the table back with plain knex.
//
// Run:  PG_HOST=localhost PG_PORT=5432 PG_USER=$USER PG_PASSWORD= node --test test/tenant-writes.test.js

var test = require('node:test');
var assert = require('node:assert');
var knexLib = require('knex');
var BaseModel = require('../lib/BaseModel');
var { registerMTs, registerApplication, mtMiddleware, runWithMt } = BaseModel;

var CONN = {
  host:     process.env.PG_HOST     || 'localhost',
  port:     +(process.env.PG_PORT   || 5435),
  user:     process.env.PG_USER     || 'postgres',
  password: process.env.PG_PASSWORD === '' ? '' : (process.env.PG_PASSWORD || 'postgres')
};
var DB = 'xeplr_db_tenant_writes_test';
var knex;

class Thing extends BaseModel {
  static get tableName() { return 'things'; }
  static get jsonSchema() {
    return { type: 'object', properties: {
      id: { type: 'string' }, name: { type: 'string' },
      recordCreatedBy: { type: ['string', 'null'] }, recordModifiedBy: { type: ['string', 'null'] }
    } };
  }
}

class Shared extends BaseModel {
  static get tableName() { return 'shared'; }
  static get applicationScoped() { return true; }
  static get multiTenant() { return false; }
}

async function admin(sql) {
  var a = knexLib({ client: 'pg', connection: Object.assign({}, CONN, { database: 'postgres' }), pool: { min: 0, max: 1 } });
  try { await a.raw(sql); } finally { await a.destroy(); }
}

// One request through the real middleware: headers as a client sends them.
function asRequest(headers, user, fn) {
  return new Promise(function (resolve, reject) {
    mtMiddleware()({ headers: headers, user: user }, {}, function () {
      Promise.resolve().then(fn).then(resolve, reject);
    });
  });
}
var A = { 'x-company-id': 'compA', 'x-workspace-id': 'wsA' };
var ALICE = { id: 'alice' };

async function rows() { return knex('things').orderBy('id'); }

test.before(async function () {
  await admin('DROP DATABASE IF EXISTS ' + DB);
  await admin('CREATE DATABASE ' + DB);
  knex = knexLib({ client: 'pg', connection: Object.assign({}, CONN, { database: DB }), pool: { min: 0, max: 2 } });
  BaseModel.knex(knex);
  registerApplication('test-app');
  registerMTs({ l1: { name: 'companyId', header: 'x-company-id' }, l2: { name: 'workspaceId', header: 'x-workspace-id' } });
  await knex.raw('CREATE TABLE things (id text primary key, name text, "mtId1" text, "mtId2" text, "isActive" boolean, ' +
    '"recordCreatedDate" text, "recordModifiedDate" text, "recordCreatedBy" text, "recordModifiedBy" text)');
  await knex.raw('CREATE TABLE shared (id text primary key, name text, "applicationId" text, "isActive" boolean, ' +
    '"recordCreatedDate" text, "recordModifiedDate" text)');
});

test.after(async function () {
  if (knex) await knex.destroy();
  await admin('DROP DATABASE IF EXISTS ' + DB);
});

test('a body mtId1 of "*" is refused, and nothing is written', async function () {
  await assert.rejects(asRequest(A, ALICE, function () {
    return Thing.query().insert({ id: 't1', name: 'everyone', mtId1: '*', mtId2: '*' });
  }), function (err) { return err.status === 403 && err.code === 'TENANT_MISMATCH'; });
  assert.strictEqual((await knex('things').where({ id: 't1' })).length, 0);
});

test('a body naming another company is refused', async function () {
  await assert.rejects(asRequest(A, ALICE, function () {
    return Thing.query().insert({ id: 't2', name: 'planted', mtId1: 'compB' });
  }), function (err) { return err.status === 403 && /compB/.test(err.message); });
  await assert.rejects(asRequest(A, ALICE, function () {
    return Thing.query().insert({ id: 't2', name: 'planted', mtId2: 'wsB' });
  }), function (err) { return err.status === 403; });
  assert.strictEqual((await knex('things').where({ id: 't2' })).length, 0);
});

test('a request that leaves out a header cannot fill it from the body', async function () {
  await assert.rejects(asRequest({ 'x-company-id': 'compA' }, ALICE, function () {
    return Thing.query().insert({ id: 't3', name: 'x', mtId2: 'wsB' });
  }), /x-workspace-id/);
  await assert.rejects(asRequest({}, ALICE, function () {
    return Thing.query().insert({ id: 't3', name: 'x', mtId1: 'compB', mtId2: 'wsB' });
  }), /x-company-id/);
  assert.strictEqual((await knex('things').where({ id: 't3' })).length, 0);
});

test('an empty or agreeing body is stamped with the request tenant and its user', async function () {
  await asRequest(A, ALICE, function () {
    return Thing.query().insert({ id: 't4', name: 'mine' }).then(function () {
      return Thing.query().insert({ id: 't5', name: 'mine too', mtId1: 'compA', mtId2: 'wsA' });
    });
  });
  var got = await knex('things').whereIn('id', ['t4', 't5']).orderBy('id');
  assert.deepStrictEqual(got.map(function (r) { return [r.mtId1, r.mtId2, r.recordCreatedBy, r.recordModifiedBy]; }),
    [['compA', 'wsA', 'alice', 'alice'], ['compA', 'wsA', 'alice', 'alice']]);
});

test('a patch cannot move a row to another tenant, nor change its maker', async function () {
  await asRequest(A, { id: 'bob' }, function () {
    return Thing.query().findById('t4').patch({ name: 'renamed', mtId1: 'compB', mtId2: '*', recordCreatedBy: 'mallory' });
  });
  var r = (await knex('things').where({ id: 't4' }))[0];
  assert.strictEqual(r.name, 'renamed');
  assert.strictEqual(r.mtId1, 'compA');
  assert.strictEqual(r.mtId2, 'wsA');
  assert.strictEqual(r.recordCreatedBy, 'alice');
  assert.strictEqual(r.recordModifiedBy, 'bob');
});

test('server-chosen contexts still work: runWithMt, unscopedQuery, and no context at all', async function () {
  // Server code acting for another tenant sets that context itself.
  await asRequest(A, ALICE, function () {
    // (await inside: a builder returned unawaited would run after the
    // context has ended, in the outer one.)
    return runWithMt({ mtId1: 'compB', mtId2: '*' }, async function () {
      await Thing.query().insert({ id: 't6', name: 'for B' });
    });
  });
  // The greppable cross-tenant escape keeps the row's own ids.
  await asRequest(A, ALICE, function () {
    return Thing.unscopedQuery().insert({ id: 't7', name: 'system', mtId1: '*', mtId2: '*' });
  });
  // A migration or seed with no request writes '*' rows as before.
  await Thing.query().insert({ id: 't8', name: 'seed', mtId1: '*', mtId2: '*' });
  // ...and still refuses a row with no tenant at all.
  await assert.rejects(Thing.query().insert({ id: 't9', name: 'nobody' }), /x-company-id/);

  var got = await knex('things').whereIn('id', ['t6', 't7', 't8']).orderBy('id');
  assert.deepStrictEqual(got.map(function (r) { return [r.id, r.mtId1, r.mtId2]; }),
    [['t6', 'compB', '*'], ['t7', '*', '*'], ['t8', '*', '*']]);
});

test('applicationId: another application is refused in a request, and a patch cannot change it', async function () {
  await assert.rejects(asRequest(A, ALICE, function () {
    return Shared.query().insert({ id: 's1', name: 'x', applicationId: '*' });
  }), function (err) { return err.status === 403 && err.code === 'APPLICATION_MISMATCH'; });
  await asRequest(A, ALICE, function () { return Shared.query().insert({ id: 's2', name: 'mine' }); });
  await asRequest(A, ALICE, function () { return Shared.query().findById('s2').patch({ applicationId: 'other-app', name: 'y' }); });
  var r = (await knex('shared').where({ id: 's2' }))[0];
  assert.strictEqual(r.applicationId, 'test-app');
  assert.strictEqual(r.name, 'y');
  assert.strictEqual((await knex('shared').where({ id: 's1' })).length, 0);
});
