const { validatePassword } = require('./validation');

const stop = (message) => {
  console.error(`❌ ${message}`);
  process.exit(1);
};

const requireEnv = (name) => process.env[name]?.trim() || stop(`Set ${name} before running this script.`);

const requirePassword = (name) => {
  const password = process.env[name] || stop(`Set ${name} before running this script.`);
  if (!validatePassword(password))
    stop(`${name} must be 8-30 characters with upper and lower case letters, a number and a special character.`);
  return password;
};

// True only when every host in the connection string is this computer.
const isLocalDatabase = (uri = '') => {
  const authority = uri.match(/^mongodb:\/\/([^/?]+)/)?.[1];
  if (!authority) return false;
  const hosts = authority.slice(authority.lastIndexOf('@') + 1).split(',');
  return hosts.every((host) => ['localhost', '127.0.0.1'].includes(host.replace(/:\d+$/, '')));
};

const requireLocalDatabase = () => {
  if (!isLocalDatabase(process.env.MONGODB_URI) && process.env.ALLOW_REMOTE_SEED !== 'yes')
    stop('This script wipes data, so it only runs on a local database. Set ALLOW_REMOTE_SEED=yes to run it on another one.');
};

module.exports = { isLocalDatabase, requireEnv, requireLocalDatabase, requirePassword };
