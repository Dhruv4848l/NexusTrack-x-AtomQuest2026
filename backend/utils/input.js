const mongoose = require('mongoose');

// Returns a trimmed string, or null when the client sent anything that is not a string.
const text = (value) => (typeof value === 'string' && value.trim() ? value.trim() : null);

// True only for a string that is a valid MongoDB id.
const isId = (value) => typeof value === 'string' && mongoose.isValidObjectId(value);

module.exports = { text, isId };
