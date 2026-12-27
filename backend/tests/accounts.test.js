const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { PASSWORD, call, makeUser, people } = require('./support/setup');
const { isLocalDatabase } = require('../utils/scriptEnv');
const User = require('../models/User');
const AuditLog = require('../models/AuditLog');

const details = (email, extra = {}) => ({ first_name: 'New', last_name: 'Person', email, password: PASSWORD, ...extra });

afterEach(() => { delete process.env.DEMO_USER_EMAIL; });

test('public sign-up is gone', async () => {
  const res = await call(null, 'POST', '/auth/register', details('intruder@example.test', { roles: ['admin'] }));
  assert.equal(res.status, 404);
  assert.equal(await User.countDocuments({ email: 'intruder@example.test' }), 0);
});

test('creating a user needs an admin', async () => {
  const body = details('blocked@example.test');
  assert.equal((await call(null, 'POST', '/users', body)).status, 401);
  assert.equal((await call(people.emp1, 'POST', '/users', body)).status, 403);
  assert.equal((await call(people.managerA, 'POST', '/users', body)).status, 403);
});

test('an admin creates two users with no employee ID; the user signs in and changes the password', async () => {
  for (const email of ['first@example.test', 'second@example.test'])
    assert.equal((await call(people.admin, 'POST', '/users', details(email, { employee_id: '', department: '' }))).status, 201);
  assert.equal((await call(people.admin, 'POST', '/users', details('FIRST@example.test'))).status, 409);
  assert.equal(await AuditLog.countDocuments({ action: 'user_created' }), 2);

  const login = await call(null, 'POST', '/auth/login', { email: 'first@example.test', password: PASSWORD });
  assert.equal(login.body.is_first_login, true);
  const change = await call(login.body.token, 'POST', '/auth/change-password', {
    currentPassword: PASSWORD, newPassword: 'Another-Pass2!', repeatPassword: 'Another-Pass2!',
  });
  assert.equal(change.status, 200);
  assert.equal((await call(login.body.token, 'GET', '/auth/me')).status, 401);
  assert.equal((await call(change.body.token, 'GET', '/auth/me')).body.user.is_first_login, false);
});

test('user creation refuses bad roles and weak passwords', async () => {
  for (const extra of [{ roles: ['owner'] }, { roles: [] }, { roles: 'admin' }, { password: 'short' }, { password: { $ne: 1 } }])
    assert.equal((await call(people.admin, 'POST', '/users', details('bad@example.test', extra))).status, 400);
});

test('the demo opens only a preset account that is just an employee', async () => {
  assert.equal((await call(null, 'POST', '/auth/demo')).status, 404);
  const both = await makeUser('DemoBoth', ['employee', 'admin']);
  const fresh = await makeUser('DemoFresh', ['employee'], { is_first_login: true });
  for (const email of [people.managerA.email, people.admin.email, both.email, fresh.email]) {
    process.env.DEMO_USER_EMAIL = email;
    assert.equal((await call(null, 'POST', '/auth/demo')).status, 404);
  }
  process.env.DEMO_USER_EMAIL = people.emp3.email;
  const res = await call(null, 'POST', '/auth/demo');
  assert.equal(res.status, 200);
  assert.equal((await call(res.body.token, 'GET', '/auth/me')).body.user.email, people.emp3.email);
});

test('the wiping seed script recognises only local databases', () => {
  for (const uri of ['mongodb://localhost:27017/x', 'mongodb://u:p@127.0.0.1/x', 'mongodb://localhost:1,127.0.0.1:2/x'])
    assert.equal(isLocalDatabase(uri), true, uri);
  for (const uri of [undefined, 'mongodb+srv://u:p@c.example.net/x', 'mongodb://localhost,db.example.net/x', 'mongodb://localhost@db.example.net/x', 'mongodb://localhost.example.net/x'])
    assert.equal(isLocalDatabase(uri), false, String(uri));
});

test('a database admin manages roles but cannot give the admin role', async () => {
  const dba = await makeUser('RoleDba', ['database_admin']);
  const user = await makeUser('RoleUser', ['employee']);
  const setRoles = (who, id, roles) => call(who, 'PATCH', `/users/${id}/roles`, { roles });
  assert.equal((await setRoles(dba, dba._id, ['admin'])).status, 403);
  assert.equal((await setRoles(dba, user._id, ['employee', 'admin'])).status, 403);
  assert.equal((await call(dba, 'POST', '/users', details('newadmin@example.test', { roles: ['admin'] }))).status, 403);
  assert.equal((await setRoles(dba, user._id, ['manager'])).status, 200);
  assert.equal((await setRoles(people.admin, user._id, ['admin'])).status, 200);
});
