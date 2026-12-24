const { test } = require('node:test');
const assert = require('node:assert/strict');
const { call, makeSheet, people } = require('./support/setup');
const AuditLog = require('../models/AuditLog');
const GoalSheet = require('../models/GoalSheet');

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

const Goal = require('../models/Goal');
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
