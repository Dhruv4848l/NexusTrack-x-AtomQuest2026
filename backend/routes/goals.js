const express = require('express');
const router = express.Router();
const Goal = require('../models/Goal');
const GoalSheet = require('../models/GoalSheet');
const User = require('../models/User');
const AuditLog = require('../models/AuditLog');
const { protect, requireRole } = require('../middleware/auth');
const { sendError } = require('../utils/errors');
const { canReadSheet, loadSheet } = require('../utils/access');
const { isId } = require('../utils/input');

const logAudit = (actorId, action, entityId, details = {}) =>
  AuditLog.create({ actor_id: actorId, entity: 'goal', entity_id: entityId?.toString(), action, details });

// GET /api/goals?sheetId=... — get goals for a sheet
router.get('/', protect, async (req, res) => {
  try {
    const { sheetId } = req.query;
    if (!sheetId) return res.status(400).json({ message: 'sheetId query param required' });
    const sheet = await loadSheet(sheetId);
    if (!sheet) return res.status(404).json({ message: 'Sheet not found' });
    if (!(await canReadSheet(req.user, sheet))) return res.status(403).json({ message: 'Forbidden' });
    const goals = await Goal.find({ sheet_id: sheet._id }).sort({ position: 1 });
    res.json(goals);
  } catch (err) {
    sendError(res, err);
  }
});

// POST /api/goals/push-shared — push shared goal to multiple employees (admin, or a manager to their own team)
router.post('/push-shared', protect, requireRole('admin', 'manager'), async (req, res) => {
  try {
    const { cycleId, ownerIds, thrust_area, title, description, uom_type, target, target_date, defaultWeightage } = req.body;
    if (!isId(cycleId) || !Array.isArray(ownerIds) || !ownerIds.length || !ownerIds.every(isId))
      return res.status(400).json({ message: 'cycleId and ownerIds required' });

    // Check every recipient before writing anything
    const recipients = [...new Set(ownerIds)];
    const allowed = { _id: { $in: recipients } };
    if (!req.user.roles.includes('admin')) allowed.manager_id = req.user._id;
    if ((await User.countDocuments(allowed)) !== recipients.length)
      return res.status(403).json({ message: 'You can only push goals to your own team' });

    let pushed = 0;
    for (const ownerId of recipients) {
      // Find or create draft sheet for the employee
      const sheet = await GoalSheet.findOrCreate(ownerId, cycleId);
      if (!['draft', 'returned'].includes(sheet.status)) continue;

      const count = await Goal.countDocuments({ sheet_id: sheet._id });
      if (count >= 8) continue;

      const newGoal = await Goal.create({
        sheet_id: sheet._id,
        thrust_area,
        title,
        description: description ?? null,
        uom_type,
        target: target ?? null,
        target_date: target_date ?? null,
        weightage: defaultWeightage || 10,
        position: count,
      });

      // Mark as shared goal — link back to itself as parent (manager can set actual parent_id later)
      // For now store the first created goal id as shared_parent_id for subsequent pushes
      if (pushed === 0) {
        await Goal.findByIdAndUpdate(newGoal._id, { shared_parent_id: newGoal._id });
      }
      pushed++;
    }

    await logAudit(req.user._id, 'shared_goal_pushed', null, { count: pushed, title });
    res.json({ pushed });
  } catch (err) {
    sendError(res, err);
  }
});

module.exports = router;
