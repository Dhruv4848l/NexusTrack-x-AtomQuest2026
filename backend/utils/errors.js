// Replies with the right status for a database error instead of a blanket 500.
const sendError = (res, err) => {
  if (err.name === 'ValidationError' || err.name === 'CastError')
    return res.status(400).json({ message: err.message });
  if (err.code === 11000) {
    const field = Object.keys(err.keyPattern || {}).join(', ') || 'value';
    return res.status(409).json({ message: `Already in use: ${field}` });
  }
  console.error(err);
  return res.status(500).json({ message: err.message });
};

module.exports = { sendError };
