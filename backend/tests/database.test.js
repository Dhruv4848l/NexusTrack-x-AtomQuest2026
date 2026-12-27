const { test } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { PASSWORD, call, ctx, goal, makeCycle, makeSheet, makeUser, people } = require('./support/setup');
const User = require('../models/User');
const Goal = require('../models/Goal');
const GoalSheet = require('../models/GoalSheet');
const Achievement = require('../models/Achievement');

test('an empty employee ID is left out, so several users can have none', async () => {
  for (const [i, employee_id] of [null, '', undefined].entries()) {
    const user = await makeUser(`NoId${i}`, ['employee'], { employee_id });
    const stored = await User.collection.findOne({ _id: user._id });
    assert.equal('employee_id' in stored, false);
  }
});

test('clearing an employee ID twice works, and a duplicate ID is a 409', async () => {
  const a = await makeUser('IdA', ['employee'], { employee_id: 'ID-1' });
  const b = await makeUser('IdB', ['employee'], { employee_id: 'ID-2' });
  assert.equal((await call(people.admin, 'PATCH', `/users/${b._id}`, { employee_id: 'ID-1' })).status, 409);
  for (const u of [a, b]) {
    const res = await call(people.admin, 'PATCH', `/users/${u._id}`, { employee_id: '', department: 'Ops' });
    assert.equal(res.status, 200);
    assert.equal(res.body.department, 'Ops');
    assert.equal('employee_id' in (await User.collection.findOne({ _id: u._id })), false);
  }
});

test('a draft with an unfinished goal is refused without losing the saved goals', async () => {
  const { sheet, goals, cycle } = await makeSheet(people.emp1);
  const res = await call(people.emp1, 'POST', '/sheets/save', {
    sheetId: sheet._id, cycleId: cycle._id, goals: [...goals, goal('', 0)],
  });
  assert.equal(res.status, 400);
  assert.match(res.body.message, /^Goal 3: .*title is required/);
  assert.equal(await Goal.countDocuments({ sheet_id: sheet._id }), 2);
});

test('saving keeps goal ids, check-ins and shared links; adds new goals; removes deleted ones', async () => {
  const { sheet, goals, cycle } = await makeSheet(people.emp1);
  const parent = new mongoose.Types.ObjectId();
  await Goal.updateOne({ _id: goals[0]._id }, { shared_parent_id: parent });
  await Achievement.create({ goal_id: goals[1]._id, quarter: 'Q1' });
  await Achievement.create({ goal_id: goals[0]._id, quarter: 'Q1' });
  const res = await call(people.emp1, 'POST', '/sheets/save', {
    sheetId: sheet._id, cycleId: cycle._id,
    goals: [{ ...goal('One', 40), _id: goals[0]._id }, goal('New', 60)],
  });
  assert.equal(res.status, 200);
  const saved = await Goal.find({ sheet_id: sheet._id }).sort({ position: 1 });
  assert.deepEqual(saved.map((g) => g.title), ['One', 'New']);
  assert.equal(String(saved[0]._id), String(goals[0]._id));
  assert.equal(String(saved[0].shared_parent_id), String(parent));
  assert.ok(saved[1].createdAt && saved[1].updatedAt);
  assert.equal(saved[0].weightage, 40);
  assert.equal(await Achievement.countDocuments({ goal_id: saved[0]._id }), 1);
  assert.equal(await Achievement.countDocuments({ goal_id: goals[1]._id }), 0);
});

test('a goal id from another sheet is not taken over by a save', async () => {
  const mine = await makeSheet(people.emp1);
  const theirs = await makeSheet(people.emp2);
  const res = await call(people.emp1, 'POST', '/sheets/save', {
    sheetId: mine.sheet._id, cycleId: mine.cycle._id, goals: [{ ...goal('Stolen'), _id: theirs.goals[0]._id }],
  });
  assert.equal(res.status, 200);
  const untouched = await Goal.findById(theirs.goals[0]._id);
  assert.equal(untouched.title, 'One');
  assert.equal(String(untouched.sheet_id), String(theirs.sheet._id));
});

test('first saves sent together, or with an outdated sheet id, share one sheet', async () => {
  const cycle = await makeCycle('Parallel');
  const save = (extra) => call(people.emp1, 'POST', '/sheets/save', { cycleId: cycle._id, goals: [], ...extra });
  const results = await Promise.all([save(), save(), save(), save()]);
  results.push(await save({ sheetId: new mongoose.Types.ObjectId() }));
  assert.deepEqual(results.map((r) => r.status), [200, 200, 200, 200, 200]);
  assert.equal(new Set(results.map((r) => r.body.sheetId)).size, 1);
  assert.equal(await GoalSheet.countDocuments({ cycle_id: cycle._id }), 1);
});

test('a malformed id is not a server error', async () => {
  for (const path of ['/users/nope', '/sheets/nope', '/sheets/my?cycleId=nope'])
    assert.ok([400, 404].includes((await call(people.admin, 'GET', path)).status), path);
});

test('sheets of a deleted user do not break the sheet list', async () => {
  const leaver = await makeUser('Leaver', ['employee']);
  const { sheet } = await makeSheet(leaver);
  assert.equal((await call(people.admin, 'DELETE', `/users/${leaver._id}`)).status, 200);
  const list = await call(people.admin, 'GET', '/sheets');
  assert.equal(list.status, 200);
  assert.ok(list.body.length > 0 && list.body.every((s) => s.owner_id));
  assert.equal((await call(people.admin, 'GET', `/sheets/${sheet._id}`)).status, 200);
});

test('the audit log names the person who acted', async () => {
  await call(people.emp1, 'POST', '/sheets/save', { cycleId: ctx.cycle._id, goals: [] });
  const { body } = await call(people.admin, 'GET', '/audit');
  assert.equal(body.logs[0].actor_id.full_name, 'Emp1 Test');
});

test('login ignores case and spaces around the email', async () => {
  const res = await call(null, 'POST', '/auth/login', { email: ' EMP1@Example.test ', password: PASSWORD });
  assert.equal(res.status, 200);
});
