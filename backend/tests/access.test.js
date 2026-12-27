const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { call, ctx, goal, makeCycle, makeSheet, makeUser, people } = require('./support/setup');
const Achievement = require('../models/Achievement');
const Goal = require('../models/Goal');
const GoalSheet = require('../models/GoalSheet');

const uploads = path.join(process.cwd(), 'uploads');
const uploadedFiles = () => (fs.existsSync(uploads) ? fs.readdirSync(uploads) : []);

test('sheets, goals, check-ins and comments: owner, own manager and admin only', async () => {
  const { sheet, goals } = await makeSheet(people.emp2, 'approved_locked');
  const routes = [
    `/goals?sheetId=${sheet._id}`,
    `/sheets/${sheet._id}`,
    `/sheets/${sheet._id}/comments`,
    `/achievements?goalId=${goals[0]._id}`,
    `/achievements/sheet/${sheet._id}`,
    `/achievements/comments?goalId=${goals[0]._id}`,
  ];
  const expected = { emp1: 403, managerB: 403, emp2: 200, managerA: 200, admin: 200 };
  for (const route of routes) {
    for (const [who, status] of Object.entries(expected))
      assert.equal((await call(people[who], 'GET', route)).status, status, `${who} ${route}`);
    assert.equal((await call(null, 'GET', route)).status, 401);
  }
});

test('query operators in the address are refused', async () => {
  const { sheet, goals } = await makeSheet(people.emp2);
  for (const route of [`/goals?sheetId[$ne]=${sheet._id}`, `/achievements?goalId[$ne]=${goals[0]._id}`, `/achievements/comments?goalId[$ne]=${goals[0]._id}`])
    assert.equal((await call(people.emp1, 'GET', route)).status, 400, route);
});

test('unknown and malformed ids return 404', async () => {
  for (const id of ['nope', '6b0000000000000000000000'])
    for (const route of [`/goals?sheetId=${id}`, `/sheets/${id}`, `/sheets/${id}/comments`, `/achievements?goalId=${id}`, `/achievements/sheet/${id}`, `/achievements/comments?goalId=${id}`])
      assert.equal((await call(people.admin, 'GET', route)).status, 404, route);
});

test('an employee logs progress; their manager reads it and comments, another manager cannot', async () => {
  const { goals } = await makeSheet(people.emp1, 'approved_locked');
  const goalId = goals[0]._id;
  const log = await call(people.emp1, 'POST', '/achievements/upsert', { goalId, quarter: 'Q1', actualValue: 5, status: 'on_track' });
  assert.equal(log.status, 200);
  assert.equal(log.body.score, 50);
  assert.equal((await call(people.emp2, 'POST', '/achievements/upsert', { goalId, quarter: 'Q1', actualValue: 1, status: 'on_track' })).status, 403);

  assert.equal((await call(people.managerA, 'GET', `/achievements?goalId=${goalId}`)).body[0].actual_value, 5);
  const comment = { goalId, quarter: 'Q1', comment: 'Well done' };
  assert.equal((await call(people.managerB, 'POST', '/achievements/comment', comment)).status, 403);
  assert.equal((await call(people.emp1, 'POST', '/achievements/comment', comment)).status, 403);
  assert.equal((await call(people.managerA, 'POST', '/achievements/comment', comment)).status, 201);
  const read = await call(people.emp1, 'GET', `/achievements/comments?goalId=${goalId}`);
  assert.equal(read.body[0].manager_id.full_name, 'ManagerA Test');
});

test('quarter Q9 is refused', async () => {
  const { goals } = await makeSheet(people.emp1, 'approved_locked');
  const body = { goalId: goals[0]._id, quarter: 'Q9', status: 'on_track', actualValue: 1 };
  assert.equal((await call(people.emp1, 'POST', '/achievements/upsert', body)).status, 400);
  assert.equal(await Achievement.countDocuments({ goal_id: goals[0]._id }), 0);
});

test('proof can be uploaded only by the owner, and a refused file is never saved', async (t) => {
  const { goals } = await makeSheet(people.emp1, 'approved_locked');
  const entry = await Achievement.create({ goal_id: goals[0]._id, quarter: 'Q1', status: 'completed' });
  const file = () => { const f = new FormData(); f.append('file', new Blob(['%PDF-']), 'proof.pdf'); return f; };
  const before = uploadedFiles();
  for (const who of [people.emp2, people.managerA, people.admin])
    assert.equal((await call(who, 'POST', `/achievements/${entry._id}/proof`, file())).status, 403);
  assert.deepEqual(uploadedFiles(), before);

  const ok = await call(people.emp1, 'POST', `/achievements/${entry._id}/proof`, file());
  t.after(() => { if (ok.body.achievement) fs.unlinkSync(path.join(uploads, path.basename(ok.body.achievement.proof_url))); });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.achievement.proof_name, 'proof.pdf');
});

test('shared goals go only to a manager\'s own team, and only to sheets that can be edited', async () => {
  const cycle = await makeCycle('Shared');
  const push = (who, ownerIds) => call(who, 'POST', '/goals/push-shared', { ...goal('Shared'), cycleId: cycle._id, ownerIds, defaultWeightage: 10 });
  const ids = (...users) => users.map((u) => u._id);

  assert.equal((await push(people.managerA, ids(people.emp1, people.emp3))).status, 403);
  assert.equal((await push(people.emp1, ids(people.emp1))).status, 403);
  assert.equal((await push(people.managerA, { $ne: null })).status, 400);
  assert.equal(await GoalSheet.countDocuments({ cycle_id: cycle._id }), 0);

  assert.equal((await push(people.managerA, ids(people.emp1, people.emp2))).body.pushed, 2);
  assert.equal((await push(people.admin, ids(people.emp3))).body.pushed, 1);

  const sheet = await GoalSheet.findOneAndUpdate({ owner_id: people.emp1._id, cycle_id: cycle._id }, { status: 'submitted' });
  assert.equal((await push(people.managerA, ids(people.emp1))).body.pushed, 0);
  assert.equal(await Goal.countDocuments({ sheet_id: sheet._id }), 1);
});

test('the sheet list shows only sheets the user may open', async () => {
  const dba = await makeUser('ListDba', ['database_admin']);
  const dbaManager = await makeUser('ListDbaManager', ['database_admin', 'manager']);
  const report = await makeUser('ListReport', ['employee'], { manager_id: dbaManager._id });
  const own = await makeSheet(dba);
  const team = await makeSheet(report, 'submitted');
  await makeSheet(people.emp3, 'submitted');

  const listed = async (who) => (await call(who, 'GET', '/sheets')).body.map((s) => s._id);
  assert.deepEqual(await listed(dba), [String(own.sheet._id)]);
  assert.deepEqual(await listed(dbaManager), [String(team.sheet._id)]);
  assert.equal((await listed(people.admin)).length, await GoalSheet.countDocuments());
  for (const who of [dba, dbaManager, people.managerA, people.emp1])
    for (const id of await listed(who))
      assert.equal((await call(who, 'GET', `/sheets/${id}`)).status, 200);
});

test('proof of the wrong type or size is refused with a 400', async () => {
  const { goals } = await makeSheet(people.emp1, 'approved_locked');
  const entry = await Achievement.create({ goal_id: goals[0]._id, quarter: 'Q1', status: 'completed' });
  const before = uploadedFiles();
  for (const [content, name] of [['x', 'program.exe'], ['x'.repeat(5 * 1024 * 1024 + 1), 'big.pdf']]) {
    const f = new FormData();
    f.append('file', new Blob([content]), name);
    assert.equal((await call(people.emp1, 'POST', `/achievements/${entry._id}/proof`, f)).status, 400, name);
  }
  assert.deepEqual(uploadedFiles(), before);
});
