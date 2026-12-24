const jwt = require('jsonwebtoken');

const signToken = (user) =>
  jwt.sign({ id: user._id, v: user.token_version || 0 }, process.env.JWT_SECRET, {
    expiresIn: process.env.JWT_EXPIRES_IN || '7d',
  });

module.exports = { signToken };
