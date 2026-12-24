const express = require('express');
const router = express.Router();
const AuditLog = require('../models/AuditLog');
const { protect, requireRole } = require('../middleware/auth');
const { sendError } = require('../utils/errors');

// GET /api/audit — get audit log (admin only)
router.get('/', protect, requireRole('admin'), async (req, res) => {
  try {
    const { entity, limit = 100, skip = 0 } = req.query;
    const filter = entity ? { entity } : {};
    const logs = await AuditLog.find(filter)
      .populate('actor_id', 'first_name last_name email')
      .sort({ createdAt: -1 })
      .limit(Number(limit))
      .skip(Number(skip));
    const total = await AuditLog.countDocuments(filter);
    res.json({ logs, total });
  } catch (err) {
    sendError(res, err);
  }
});

module.exports = router;
