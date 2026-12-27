const { test } = require('node:test');
const assert = require('node:assert/strict');
const { call, goal, makeCycle, makeSheet, people } = require('./support/setup');
const AuditLog = require('../models/AuditLog');
const GoalSheet = require('../models/GoalSheet');
const Goal = require('../models/Goal');
const Achievement = require('../models/Achievement');
const Cycle = require('../models/Cycle');

const REASON = 'Please rework the second goal.';
const act = (who, sheet, action, body = {}) => call(who, 'POST', `/sheets/${sheet._id}/${action}`, body);
const requestEdit = (who, sheet) => call(who, 'PATCH', `/sheets/${sheet._id}/request-edit`, { reason: 'Targets changed' });
const reload = (sheet) => GoalSheet.findById(sheet._id);

test('nobody approves their own sheet; an admin approves a manager\'s sheet', async () => {
  for (const who of [people.managerA, people.admin]) {
    const { sheet } = await makeSheet(who, 'submitted');
    for (const action of ['approve', 'approve-with-edits', 'return'])
      assert.equal((await act(who, sheet, action, { edits: [], comment: REASON })).status, 403);
    assert.equal((await reload(sheet)).status, 'submitted');
  }
  const { sheet } = await makeSheet(people.managerA, 'submitted');
  assert.equal((await act(people.admin, sheet, 'approve')).status, 200);
});

test('another manager, the owner and other employees cannot review a sheet', async () => {
  const { sheet } = await makeSheet(people.emp1, 'submitted');
  for (const who of [people.managerB, people.emp1, people.emp2])
    for (const action of ['approve', 'approve-with-edits', 'return', 'approve-edit', 'reject-edit', 'unlock'])
      assert.equal((await act(who, sheet, action, { edits: [], comment: REASON, reason: REASON })).status, 403, action);
  assert.equal((await act(people.managerA, sheet, 'unlock')).status, 403);
});

test('actions are refused outside their state, and nothing is logged', async () => {
  const body = { edits: [], comment: REASON, reason: REASON };
  const refused = {
    draft: ['approve', 'approve-with-edits', 'return', 'approve-edit', 'reject-edit', 'unlock'],
    returned: ['approve', 'approve-with-edits', 'return', 'approve-edit', 'reject-edit', 'unlock'],
    submitted: ['approve-edit', 'reject-edit', 'unlock'],
    approved_locked: ['approve', 'approve-with-edits', 'return', 'approve-edit', 'reject-edit'],
  };
  for (const [status, actions] of Object.entries(refused)) {
    const { sheet } = await makeSheet(people.emp1, status);
    for (const action of actions) assert.equal((await act(people.admin, sheet, action, body)).status, 409, `${status} ${action}`);
    if (status !== 'approved_locked') assert.equal((await requestEdit(people.emp1, sheet)).status, 409);
    assert.equal((await reload(sheet)).status, status);
    assert.equal(await AuditLog.countDocuments({ entity_id: String(sheet._id) }), 0);
  }
});

test('two approvals sent together give one 200 and one 409', async () => {
  const { sheet } = await makeSheet(people.emp1, 'submitted');
  const results = await Promise.all([act(people.managerA, sheet, 'approve'), act(people.admin, sheet, 'approve')]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
  assert.equal(await AuditLog.countDocuments({ entity_id: String(sheet._id), action: 'approved_locked' }), 1);
});

test('request an edit, reject it, request again, approve it', async () => {
  const { sheet } = await makeSheet(people.emp1, 'approved_locked');
  assert.equal((await requestEdit(people.emp2, sheet)).status, 403);
  assert.equal((await requestEdit(people.emp1, sheet)).status, 200);
  assert.equal((await requestEdit(people.emp1, sheet)).status, 409);
  assert.equal((await act(people.managerA, sheet, 'reject-edit', { reason: REASON })).status, 200);
  assert.equal((await reload(sheet)).status, 'approved_locked');
  assert.equal((await requestEdit(people.emp1, sheet)).status, 200);
  assert.equal((await act(people.managerA, sheet, 'approve-edit')).status, 200);
  const done = await reload(sheet);
  assert.equal(done.status, 'returned');
  assert.equal(done.is_edit_requested, false);
});

test('an admin unlock returns the sheet to draft and closes an open edit request', async () => {
  const { sheet } = await makeSheet(people.emp1, 'approved_locked', { is_edit_requested: true });
  assert.equal((await act(people.admin, sheet, 'unlock')).status, 200);
  const done = await reload(sheet);
  assert.equal(done.status, 'draft');
  assert.equal(done.is_edit_requested, false);
});

const goalValues = async (sheet) =>
  (await Goal.find({ sheet_id: sheet._id }).sort({ position: 1 })).map((g) => [g.target, g.weightage]);

test('approve with edits writes nothing when any edit is wrong', async () => {
  const { sheet, goals: [one, two] } = await makeSheet(people.emp1, 'submitted');
  const other = await makeSheet(people.emp3, 'submitted');
  const bad = {
    'goal of another sheet': [{ goalId: one._id, target: 99 }, { goalId: other.goals[0]._id, target: 99 }],
    'wrong total': [{ goalId: one._id, weightage: 60 }],
    'weightage too low': [{ goalId: one._id, weightage: 95 }, { goalId: two._id, weightage: 5 }],
    'not a number': [{ goalId: one._id, target: 'lots' }],
    'not a list': { goalId: one._id },
    'empty entry': [null],
  };
  for (const [name, edits] of Object.entries(bad))
    assert.equal((await act(people.managerA, sheet, 'approve-with-edits', { edits })).status, 400, name);
  assert.equal((await reload(sheet)).status, 'submitted');
  assert.deepEqual(await goalValues(sheet), [[10, 50], [10, 50]]);
  assert.deepEqual(await goalValues(other.sheet), [[10, 50], [10, 50]]);
});

test('draft, submit, return, resubmit, approve with edits', async () => {
  const { sheet, goals, cycle } = await makeSheet(people.emp1);
  const save = (submit) => call(people.emp1, 'POST', '/sheets/save', { sheetId: sheet._id, cycleId: cycle._id, goals, submit });
  assert.equal((await save(false)).status, 200);
  assert.equal((await save(true)).status, 200);
  assert.equal((await act(people.managerA, sheet, 'return', { comment: REASON })).status, 200);
  assert.equal((await call(people.emp1, 'GET', `/sheets/${sheet._id}/comments`)).body[0].comment, REASON);
  assert.equal((await save(true)).status, 200);
  const edits = [{ goalId: goals[0]._id, target: 20, weightage: 60 }, { goalId: goals[1]._id, weightage: 40 }];
  assert.equal((await act(people.managerA, sheet, 'approve-with-edits', { edits })).status, 200);
  assert.deepEqual(await goalValues(sheet), [[20, 60], [10, 40]]);
  const done = await reload(sheet);
  assert.equal(done.status, 'approved_locked');
  assert.equal(String(done.approved_by), String(people.managerA._id));
});

test('a sheet under review or approved cannot be saved', async () => {
  for (const status of ['submitted', 'approved_locked', 'completed']) {
    const { sheet, cycle } = await makeSheet(people.emp1, status);
    for (const submit of [false, true]) {
      const res = await call(people.emp1, 'POST', '/sheets/save', {
        sheetId: sheet._id, cycleId: cycle._id, submit,
        goals: [{ thrust_area: 'X', title: 'Changed', uom_type: 'numeric_min', target: 1, weightage: 100 }],
      });
      assert.equal(res.status, 409);
    }
    assert.deepEqual(await goalValues(sheet), [[10, 50], [10, 50]]);
    assert.equal((await reload(sheet)).status, status);
  }
});

test('a save needs valid ids, a list of goals and the owner', async () => {
  const { sheet, cycle, goals } = await makeSheet(people.emp1);
  const save = (who, body) => call(who, 'POST', '/sheets/save', { sheetId: sheet._id, cycleId: cycle._id, goals, ...body });
  for (const body of [{ cycleId: { $ne: null } }, { sheetId: { $ne: null } }, { sheetId: 'nope' }, { goals: undefined }, { goals: 'x' }, { goals: [null], submit: true }, { goals: [{ title: 5, weightage: 100 }], submit: true }])
    assert.equal((await save(people.emp1, body)).status, 400, JSON.stringify(body));
  assert.equal((await save(people.emp2, {})).status, 403);
  assert.deepEqual(await goalValues(sheet), [[10, 50], [10, 50]]);
});

// Pushes one goal to both employees of managerA and returns each copy with its owner.
const pushShared = async () => {
  const cycle = await makeCycle('Shared goals');
  const body = { ...goal('Team KPI'), cycleId: cycle._id, ownerIds: [people.emp1._id, people.emp2._id], defaultWeightage: 100 };
  assert.equal((await call(people.managerA, 'POST', '/goals/push-shared', body)).body.pushed, 2);
  const copies = [];
  for (const owner of [people.emp1, people.emp2]) {
    const sheet = await GoalSheet.findOne({ owner_id: owner._id, cycle_id: cycle._id });
    copies.push({ owner, sheet, goal: await Goal.findOne({ sheet_id: sheet._id }) });
  }
  return { cycle, copies };
};

test('a check-in on any copy of a shared goal reaches the other copies, and each owner keeps their notes', async () => {
  const { cycle, copies } = await pushShared();
  await GoalSheet.updateMany({ cycle_id: cycle._id }, { status: 'approved_locked' });
  for (const [i, { owner, goal: g }] of copies.entries()) {
    const actualValue = 5 + i;
    const res = await call(owner, 'POST', '/achievements/upsert', { goalId: g._id, quarter: 'Q1', actualValue, status: 'on_track', notes: owner.first_name });
    assert.equal(res.status, 200);
    for (const copy of copies)
      assert.equal((await Achievement.findOne({ goal_id: copy.goal._id, quarter: 'Q1' }))?.actual_value, actualValue);
  }
  for (const { owner, goal: g } of copies)
    assert.equal((await Achievement.findOne({ goal_id: g._id, quarter: 'Q1' })).notes, owner.first_name);
});

test('the owner of a shared goal can change only its weightage, and cannot remove it', async () => {
  const { cycle, copies } = await pushShared();
  for (const { owner, sheet, goal: g } of copies) {
    const save = (goals) => call(owner, 'POST', '/sheets/save', { sheetId: sheet._id, cycleId: cycle._id, goals });
    assert.equal((await save([{ ...goal('Easier KPI', 60, { target: 1 }), _id: g._id }, goal('Own', 40)])).status, 200);
    const saved = await Goal.findById(g._id);
    assert.deepEqual([saved.title, saved.target, saved.weightage], ['Team KPI', 10, 60]);
    assert.equal((await save([goal('Own', 100)])).status, 400);
    assert.equal(await Goal.countDocuments({ sheet_id: sheet._id }), 2);
  }
});

test('only one cycle is active after creating, editing or activating one', async () => {
  const dates = {};
  for (const p of ['phase1', 'q1', 'q2', 'q3', 'q4']) dates[`${p}_open`] = dates[`${p}_close`] = '2026-04-01';
  const active = async () => (await Cycle.find({ is_active: true })).map((c) => c.name);
  const create = async (name, is_active) => (await call(people.admin, 'POST', '/cycles', { name, is_active, ...dates })).body;

  const a = await create('A', true);
  const b = await create('B', true);
  assert.deepEqual(await active(), ['B']);
  await create('C', false);
  assert.deepEqual(await active(), ['B']);
  await call(people.admin, 'PATCH', `/cycles/${a._id}`, { is_active: true });
  assert.deepEqual(await active(), ['A']);
  await call(people.admin, 'PATCH', `/cycles/${b._id}/activate`, { active: true });
  assert.deepEqual(await active(), ['B']);
});
