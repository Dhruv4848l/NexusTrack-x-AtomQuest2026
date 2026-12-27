const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

// Catch emails instead of sending them. Must happen before the app is loaded.
const sent = [];
require('../utils/notificationService').sendEmail = async (mail) => { sent.push(mail); };

const { PASSWORD, call, makeUser, people } = require('./support/setup');
const User = require('../models/User');

const NEW_PASSWORD = 'Another-Pass2!';
const request = (identifier) => call(null, 'POST', '/auth/forgot-password/request', { identifier });
const verify = (identifier, otp) =>
  call(null, 'POST', '/auth/forgot-password/verify', { identifier, otp, newPassword: NEW_PASSWORD, repeatPassword: NEW_PASSWORD });
const lastCode = () => sent.at(-1).html.match(/\d{6}/)[0];
const wrong = (code) => (code === '111111' ? '222222' : '111111');
const login = (email, password) => call(null, 'POST', '/auth/login', { email, password });

beforeEach(() => { sent.length = 0; process.env.PASSWORD_RESET_ENABLED = 'true'; });

test('reset is refused while it is switched off', async () => {
  delete process.env.PASSWORD_RESET_ENABLED;
  assert.equal((await request(people.emp1.email)).status, 503);
  assert.equal((await verify(people.emp1.email, '123456')).status, 503);
  assert.equal(sent.length, 0);
});

test('an object as the code or the email returns 400', async () => {
  const user = await makeUser('Objects', ['employee']);
  await request(user.email);
  for (const res of [
    await verify(user.email, { $ne: null }),
    await verify({ $ne: null }, lastCode()),
    await request({ $ne: null }),
    await call(null, 'POST', '/auth/login', { email: { $ne: null }, password: PASSWORD }),
    await call(null, 'POST', '/auth/login', { email: user.email, password: { $ne: null } }),
  ]) assert.equal(res.status, 400);
  assert.equal((await login(user.email, PASSWORD)).status, 200);
});

test('the right code fails after five wrong tries', async () => {
  const user = await makeUser('Guesser', ['employee']);
  await request(user.email);
  const code = lastCode();
  for (let i = 0; i < 5; i++) assert.equal((await verify(user.email, wrong(code))).status, 400);
  assert.equal((await verify(user.email, code)).status, 400);
});

test('known and unknown emails get the same reply, and a second request within a minute sends nothing', async () => {
  const user = await makeUser('Known', ['employee']);
  const known = await request(user.email);
  assert.deepEqual(await request('nobody@example.test'), known);
  assert.deepEqual(await request(user.email), known);
  assert.equal(sent.length, 1);
});

test('the right code resets the password once and ends old sessions', async () => {
  const user = await makeUser('Reset', ['employee']);
  const old = (await login(user.email, PASSWORD)).body.token;
  await request(user.email);
  const stored = await User.collection.findOne({ _id: user._id });
  assert.equal(JSON.stringify(stored).includes(lastCode()), false);
  assert.equal((await verify(user.email, lastCode())).status, 200);
  assert.equal((await verify(user.email, lastCode())).status, 400);
  assert.equal((await call(old, 'GET', '/auth/me')).status, 401);
  assert.equal((await login(user.email, PASSWORD)).status, 401);
  assert.equal((await login(user.email, NEW_PASSWORD)).status, 200);
});

test('changing the password ends the old session and returns a working token', async () => {
  const user = await makeUser('Changer', ['employee']);
  const old = (await login(user.email, PASSWORD)).body.token;
  const res = await call(old, 'POST', '/auth/change-password', {
    currentPassword: PASSWORD, newPassword: NEW_PASSWORD, repeatPassword: NEW_PASSWORD,
  });
  assert.equal(res.status, 200);
  assert.equal((await call(old, 'GET', '/auth/me')).status, 401);
  assert.equal((await call(res.body.token, 'GET', '/auth/me')).status, 200);
});

test('user records in replies carry no reset or session fields, including old plain codes', async () => {
  await User.collection.updateOne({ _id: people.emp3._id }, { $set: { otp_code: '654321' } });
  await request(people.emp3.email);
  for (const res of [await call(people.emp3, 'GET', '/auth/me'), await call(people.admin, 'GET', '/users')])
    assert.doesNotMatch(JSON.stringify(res.body), /otp_|token_version|"password"/);
});

test('requests sent together: one code goes out, and it works once', async () => {
  const user = await makeUser('Together', ['employee']);
  await Promise.all([request(user.email), request(user.email), request(user.email)]);
  assert.equal(sent.length, 1);
  const results = await Promise.all([verify(user.email, lastCode()), verify(user.email, lastCode()), verify(user.email, lastCode())]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 400, 400]);
});

test('changing the password cancels a reset code sent earlier', async () => {
  const user = await makeUser('Cancel', ['employee']);
  await request(user.email);
  const { token } = (await login(user.email, PASSWORD)).body;
  const body = { currentPassword: PASSWORD, newPassword: 'Third-Pass3!', repeatPassword: 'Third-Pass3!' };
  assert.equal((await call(token, 'POST', '/auth/change-password', body)).status, 200);
  assert.equal((await verify(user.email, lastCode())).status, 400);
  assert.equal((await login(user.email, 'Third-Pass3!')).status, 200);
});

test('two password changes at once leave only one working session', async () => {
  const user = await makeUser('Twice', ['employee']);
  const { token } = (await login(user.email, PASSWORD)).body;
  const body = { currentPassword: PASSWORD, newPassword: NEW_PASSWORD, repeatPassword: NEW_PASSWORD };
  const results = await Promise.all([1, 2].map(() => call(token, 'POST', '/auth/change-password', body)));
  const tokens = [token, ...results.map((r) => r.body.token).filter(Boolean)];
  const alive = await Promise.all(tokens.map((t) => call(t, 'GET', '/auth/me')));
  assert.equal(alive.filter((r) => r.status === 200).length, 1);
});

test('a wrong current password is a 400, because a 401 would sign the user out', async () => {
  const body = { currentPassword: 'Wrong-Pass9!', newPassword: 'Another-Pass2!', repeatPassword: 'Another-Pass2!' };
  assert.equal((await call(people.emp1, 'POST', '/auth/change-password', body)).status, 400);
});
