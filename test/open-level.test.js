// An open level: '*' in a request header means "do not filter by this level",
// honoured only while another of the table's levels is pinned to a real id.
// Live Postgres: creates and drops its own database. The requests go through
// the real mtMiddleware(), the rows through real Objection models, and every
// check of what was written reads the table back with plain knex.
//
// Run:  PG_HOST=localhost PG_PORT=5432 PG_USER=$USER PG_PASSWORD= node --test test/open-level.test.js

var test = require('node:test');
var assert = require('node:assert');
var knexLib = require('knex');
var BaseModel = require('../lib/BaseModel');
var { registerMTs, registerApplication, mtMiddleware, getMtContext, openLevels, tenantWhere } = BaseModel;

var CONN = {
  host:     process.env.PG_HOST     || 'localhost',
  port:     +(process.env.PG_PORT   || 5435),
  user:     process.env.PG_USER     || 'postgres',
  password: process.env.PG_PASSWORD === '' ? '' : (process.env.PG_PASSWORD || 'postgres')
};
var DB = 'xeplr_db_open_level_test';
var knex;

// Both levels: studio (l1) and client (l2), as an app like Archmatic has them.
class Job extends BaseModel {
  static get tableName() { return 'jobs'; }
}
// The studio's own list: one level only, it has no client.
class Template extends BaseModel {
  static get tableName() { return 'templates'; }
  static get mtLevels() { return 1; }
}

async function admin(sql) {
  var a = knexLib({ client: 'pg', connection: Object.assign({}, CONN, { database: 'postgres' }), pool: { min: 0, max: 1 } });
  try { await a.raw(sql); } finally { await a.destroy(); }
}

function asRequest(headers, fn) {
  return new Promise(function (resolve, reject) {
    mtMiddleware()({ headers: headers, user: { id: 'u1' } }, {}, function () {
      Promise.resolve().then(fn).then(resolve, reject);
    });
  });
}
function ids(list) { return list.map(function (r) { return r.id; }).sort(); }

var CLIENT_C1 = { 'x-studio-id': '*', 'x-client-id': 'c1' };          // a client, every studio
var STUDIO_S1 = { 'x-studio-id': 's1', 'x-client-id': '*' };          // an architect, every client

test.before(async function () {
  await admin('DROP DATABASE IF EXISTS ' + DB);
  await admin('CREATE DATABASE ' + DB);
  knex = knexLib({ client: 'pg', connection: Object.assign({}, CONN, { database: DB }), pool: { min: 0, max: 2 } });
  BaseModel.knex(knex);
  registerApplication('test-app');
  registerMTs({ l1: { name: 'studioId', header: 'x-studio-id' }, l2: { name: 'clientId', header: 'x-client-id' } });
  var cols = '(id text primary key, name text, "mtId1" text, "mtId2" text, "isActive" boolean, "recordCreatedDate" text, "recordModifiedDate" text)';
  await knex.raw('CREATE TABLE jobs ' + cols);
  await knex.raw('CREATE TABLE templates ' + cols);
  var row = function (id, s, c) { return { id: id, name: id, mtId1: s, mtId2: c, isActive: true }; };
  await knex('jobs').insert([
    row('s1-c1', 's1', 'c1'), row('s2-c1', 's2', 'c1'),   // client c1 in two studios
    row('s1-c2', 's1', 'c2'), row('s2-c2', 's2', 'c2'),   // another client
    row('s1-shared', 's1', '*'),                          // every client of s1
    row('everyone', '*', '*')                             // every tenant's: a screen's design, a workflow
  ]);
  await knex('templates').insert([row('t-s1', 's1', null), row('t-s2', 's2', null)]);
});

test.after(async function () {
  if (knex) await knex.destroy();
  await admin('DROP DATABASE IF EXISTS ' + DB);
});

test('the context: a header "*" leaves the level empty and names it open', async function () {
  await asRequest(CLIENT_C1, function () {
    var ctx = getMtContext();
    assert.strictEqual(ctx.mtId1, undefined);
    assert.strictEqual(ctx.mtId2, 'c1');
    assert.deepStrictEqual(openLevels(ctx), [1]);
    assert.deepStrictEqual(Object.keys(ctx), ['mtId2']);   // the mark is not copied by a spread
  });
});

function contextOf(headers) {
  var ctx;
  mtMiddleware()({ headers: headers }, {}, function () { ctx = getMtContext(); });
  return ctx;
}

test('tenantWhere: open levels are skipped, but something must be pinned', function () {
  var both = tenantWhere(2, contextOf({ 'x-studio-id': 's1', 'x-client-id': 'c1' }));
  assert.deepStrictEqual(both.slice(), [['mtId1', 's1'], ['mtId2', 'c1']]);
  assert.strictEqual(both.exact, false);                                                              // nothing open: shared rows count
  assert.strictEqual(tenantWhere(2, contextOf({ 'x-studio-id': 's1' })), null);                       // a level missing: nothing
  var open = tenantWhere(2, contextOf(CLIENT_C1));
  assert.deepStrictEqual(open.slice(), [['mtId2', 'c1']]);
  assert.strictEqual(open.exact, true);                                                               // and exact: no shared rows
  var none = tenantWhere(2, contextOf({ 'x-studio-id': '*', 'x-client-id': '*' }));                 // all open: only everyone's rows
  assert.deepStrictEqual([none.slice(), none.exact], [[], true]);
  var one = tenantWhere(1, contextOf(CLIENT_C1));                                                     // a one-level table: only everyone's rows
  assert.deepStrictEqual([one.slice(), one.exact], [[], true]);
});

test('a client (studio "*", client c1) reads their rows in every studio, and nobody else\'s', async function () {
  var got = await asRequest(CLIENT_C1, function () { return Job.query(); });
  assert.deepStrictEqual(ids(got), ['everyone', 's1-c1', 's2-c1']);
});

test('an architect (studio s1, client "*") reads every client of s1, and nothing of s2', async function () {
  var got = await asRequest(STUDIO_S1, function () { return Job.query(); });
  assert.deepStrictEqual(ids(got), ['everyone', 's1-c1', 's1-c2', 's1-shared']);
});

test('with a level open, rows shared with "*" at the pinned level are not theirs', async function () {
  // s1-shared is (s1, '*'): every client OF S1. A client with the studio open
  // must not see it — nor any other studio's — just because the client is '*'.
  var got = await asRequest(CLIENT_C1, function () { return Job.query(); });
  assert.strictEqual(ids(got).indexOf('s1-shared'), -1);
  // Without an open level the shared rows are still there, as always.
  var plain = await asRequest({ 'x-studio-id': 's1', 'x-client-id': 'c1' }, function () { return Job.query(); });
  assert.deepStrictEqual(ids(plain), ['everyone', 's1-c1', 's1-shared']);
});

test('every level open reads only the rows shared with everyone; a level left out reads nothing', async function () {
  assert.deepStrictEqual(ids(await asRequest({ 'x-studio-id': '*', 'x-client-id': '*' }, function () { return Job.query(); })), ['everyone']);
  assert.deepStrictEqual(await asRequest({ 'x-studio-id': '*' }, function () { return Job.query(); }), []);   // client header left out
  assert.deepStrictEqual(await asRequest({}, function () { return Job.query(); }), []);
});

test('a one-level table is closed to a client: the studio is open and it has no client to pin', async function () {
  assert.deepStrictEqual(await asRequest(CLIENT_C1, function () { return Template.query(); }), []);   // no '*' template here
  assert.deepStrictEqual(ids(await asRequest({ 'x-studio-id': 's1' }, function () { return Template.query(); })), ['t-s1']);
});

test('"*" never names the owner of a write: refused, with or without the body naming one', async function () {
  await assert.rejects(asRequest(CLIENT_C1, function () { return Job.query().insert({ id: 'new1', name: 'x' }); }),
    function (err) { return err.status === 403 && err.code === 'TENANT_OPEN_WRITE'; });
  await assert.rejects(asRequest(CLIENT_C1, function () { return Job.query().insert({ id: 'new2', name: 'x', mtId1: 's2' }); }),
    function (err) { return err.status === 403 && err.code === 'TENANT_OPEN_WRITE'; });
  assert.strictEqual((await knex('jobs').whereIn('id', ['new1', 'new2'])).length, 0);
});

test('updates and deletes stay inside the pinned level', async function () {
  await asRequest(CLIENT_C1, function () { return Job.query().patch({ name: 'seen by c1' }); });
  var named = await knex('jobs').where({ name: 'seen by c1' });
  assert.deepStrictEqual(ids(named), ['s1-c1', 's2-c1']);
  // Read through the open level, never changed through it: the row shared with everyone.
  assert.strictEqual((await knex('jobs').where({ id: 'everyone' }))[0].name, 'everyone');
  assert.strictEqual(await asRequest(CLIENT_C1, function () { return Job.query().deleteById('everyone'); }), 0);
  // A patch cannot move the row to another studio or client either.
  await asRequest(CLIENT_C1, function () { return Job.query().findById('s1-c1').patch({ mtId1: 's9', mtId2: 'c9' }); });
  var r = (await knex('jobs').where({ id: 's1-c1' }))[0];
  assert.deepStrictEqual([r.mtId1, r.mtId2], ['s1', 'c1']);
  // A delete by id outside c1 finds nothing to delete.
  var n = await asRequest(CLIENT_C1, function () { return Job.query().deleteById('s1-c2'); });
  assert.strictEqual(n, 0);
  assert.strictEqual((await knex('jobs').where({ id: 's1-c2' })).length, 1);
});

test('a raw query on the open level fails closed: the value is not there to compare', async function () {
  await asRequest(CLIENT_C1, async function () {
    var ctx = getMtContext();
    await assert.rejects(knex('jobs').where({ mtId1: ctx.mtId1 }), /Undefined binding/);
  });
});
