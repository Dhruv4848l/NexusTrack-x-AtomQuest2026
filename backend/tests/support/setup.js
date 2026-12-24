// Starts the app on a free port against an in-memory MongoDB. Never touches a real database.
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'made-up-secret-for-tests';
for (const key of ['MONGODB_URI', 'GMAIL_USER', 'GMAIL_PASS', 'DEMO_USER_EMAIL', 'PASSWORD_RESET_ENABLED'])
  delete process.env[key];

const { after, before } = require('node:test');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const User = require('../../models/User');
const Cycle = require('../../models/Cycle');
const GoalSheet = require('../../models/GoalSheet');
const Goal = require('../../models/Goal');

const PASSWORD = 'Made-Up-Pass1!';
const people = {};
const ctx = { people, cycle: null, url: '' };
let mongod;
let server;

const makeUser = (first_name, roles, extra = {}) =>
  User.create({
    first_name, last_name: 'Test', email: `${first_name.toLowerCase()}@example.test`,
    password: PASSWORD, roles, is_first_login: false, ...extra,
  });

const makeCycle = (name) => {
  const day = 24 * 60 * 60 * 1000;
  const dates = {};
  for (const phase of ['phase1', 'q1', 'q2', 'q3', 'q4']) {
    dates[`${phase}_open`] = new Date(Date.now() - day);
    dates[`${phase}_close`] = new Date(Date.now() + day);
  }
  return Cycle.create({ name, ...dates });
};

const goal = (title = 'Goal', weightage = 50, extra = {}) => ({
  thrust_area: 'Delivery', title, uom_type: 'numeric_min', target: 10, weightage, ...extra,
});

// Creates a sheet directly in the database, in its own cycle so tests stay independent.
const makeSheet = async (owner, status = 'draft', extra = {}) => {
  const cycle = await makeCycle(`Cycle for ${owner.first_name}`);
  const sheet = await GoalSheet.create({ owner_id: owner._id, cycle_id: cycle._id, status, ...extra });
  const goals = await Goal.create([
    { ...goal('One'), sheet_id: sheet._id, position: 0 },
    { ...goal('Two'), sheet_id: sheet._id, position: 1 },
  ]);
  return { sheet, goals, cycle };
};

const tokenFor = (user) => jwt.sign({ id: user._id }, process.env.JWT_SECRET);

// call(user | token | null, 'POST', '/sheets/save', body) → { status, body }
const call = async (who, method, path, body) => {
  const headers = {};
  if (who) headers.authorization = `Bearer ${typeof who === 'string' ? who : tokenFor(who)}`;
  if (body !== undefined && !(body instanceof FormData)) headers['content-type'] = 'application/json';
  const res = await fetch(`${ctx.url}${path}`, {
    method, headers, body: body === undefined || body instanceof FormData ? body : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
};

before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  await Promise.all(Object.values(mongoose.models).map((m) => m.init()));
  people.admin = await makeUser('Admin', ['admin']);
  people.managerA = await makeUser('ManagerA', ['manager']);
  people.managerB = await makeUser('ManagerB', ['manager']);
  people.emp1 = await makeUser('Emp1', ['employee'], { manager_id: people.managerA._id });
  people.emp2 = await makeUser('Emp2', ['employee'], { manager_id: people.managerA._id });
  people.emp3 = await makeUser('Emp3', ['employee'], { manager_id: people.managerB._id });
  ctx.cycle = await makeCycle('Main cycle');
  const app = require('../../app');
  server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  ctx.url = `http://127.0.0.1:${server.address().port}/api`;
});

after(async () => {
  server?.closeAllConnections();
  server?.close();
  await mongoose.disconnect();
  await mongod?.stop();
});

module.exports = { PASSWORD, call, ctx, goal, makeCycle, makeSheet, makeUser, people };
