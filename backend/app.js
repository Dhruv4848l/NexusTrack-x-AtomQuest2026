const express = require('express');
const cors = require('cors');
const path = require('path');

const app = express();
app.set('query parser', 'simple'); // keeps ?id[$ne]=... from becoming a database query

// Middleware
const allowedOrigins = [
  'http://localhost:8080',
  'http://localhost:5173',
  'http://localhost:3000',
  'https://nexus-track-x-atom-quest2026.vercel.app',
  process.env.FRONTEND_URL,
].filter(Boolean);

app.use(cors({
  origin: (origin, callback) => {
    // Allow requests with no origin (mobile apps, Postman, server-to-server)
    if (!origin) return callback(null, true);
    if (allowedOrigins.includes(origin)) return callback(null, true);
    return callback(new Error(`CORS: origin ${origin} not allowed`));
  },
  credentials: true,
}));
app.use(express.json());
app.use(express.urlencoded({ extended: false }));
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

// Rate Limiting (Suggestion 3)
const rateLimit = require('express-rate-limit');
const skip = () => process.env.NODE_ENV === 'test'; // the test suite sends more requests than the limits allow

const generalLimiter = rateLimit({
  skip,
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 100, // Limit each IP to 100 requests per window
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'Too many requests from this IP, please try again after 15 minutes' }
});

const authLimiter = rateLimit({
  skip,
  windowMs: 5 * 60 * 1000, // 5 minutes
  max: 30, // Limit each IP to 30 login attempts per 5 minutes
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'Too many login attempts, please try again after a few minutes' }
});

// Apply limiters
app.use('/api/auth', authLimiter);
app.use('/api', generalLimiter);

// Health check
app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok', message: 'AtomQuest API is running 🚀', timestamp: new Date().toISOString() });
});

// Routes
app.use('/api/auth/entra', require('./routes/entra')); // Microsoft SSO
app.use('/api/auth', require('./routes/auth'));
app.use('/api/users', require('./routes/users'));
app.use('/api/cycles', require('./routes/cycles'));
app.use('/api/sheets', require('./routes/sheets'));
app.use('/api/goals', require('./routes/goals'));
app.use('/api/achievements', require('./routes/achievements'));
app.use('/api/audit', require('./routes/audit'));

// Global error handler
app.use((err, _req, res, _next) => {
  // A file that is too big, a wrong file type or broken JSON is the sender's mistake, not a server error
  const status = err.name === 'MulterError' ? 400 : err.status;
  if (status >= 400 && status < 500) return res.status(status).json({ message: err.message });
  console.error(err.stack);
  res.status(500).json({ message: err.message || 'Internal server error' });
});

// 404 handler
app.use((_req, res) => {
  res.status(404).json({ message: 'Route not found' });
});

module.exports = app;
