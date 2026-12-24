require('dotenv').config();
const connectDB = require('./config/db');
const app = require('./app');

const PORT = process.env.PORT || 5000;

// Accept requests only once the database is ready. Otherwise the first requests after a
// cold start wait in Mongoose's buffer and fail with "buffering timed out after 10000ms".
connectDB().then(() => {
  app.listen(PORT, () => {
    console.log(`\n🚀 AtomQuest API running on http://localhost:${PORT}`);
    console.log(`📡 Environment: ${process.env.NODE_ENV || 'development'}`);
  });
});
