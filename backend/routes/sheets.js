const express = require('express');
const router = express.Router();
const GoalSheet = require('../models/GoalSheet');
const Goal = require('../models/Goal');
const User = require('../models/User');
const Cycle = require('../models/Cycle');
const AuditLog = require('../models/AuditLog');
const Comment = require('../models/Comment');
const Achievement = require('../models/Achievement');
const { protect, requireRole } = require('../middleware/auth');
const { sendError } = require('../utils/errors');
const { canReadSheet, canReviewSheet, isOwner, loadSheet } = require('../utils/access');
const { isId, text } = require('../utils/input');
const { sendNotification } = require('../utils/notificationService');

const logAudit = (actorId, action, entityId, details = {}) =>
  AuditLog.create({ actor_id: actorId, entity: 'goal_sheet', entity_id: entityId?.toString(), action, details });

// Loads the sheet into req.sheet, or stops with 404/403.
const withSheet = (allowed) => async (req, res, next) => {
  try {
    const sheet = await loadSheet(req.params.id);
    if (!sheet) return res.status(404).json({ message: 'Sheet not found' });
    if (!(await allowed(req.user, sheet))) return res.status(403).json({ message: 'Forbidden' });
    req.sheet = sheet;
    next();
  } catch (err) {
    sendError(res, err);
  }
};

// The owner can change goals only while the sheet is in one of these states.
const EDITABLE = ['draft', 'returned'];

// On a shared goal the owner can change only the weightage. These fields keep their saved values.
const SHARED_FIELDS = ['thrust_area', 'title', 'description', 'uom_type', 'target', 'target_date'];

// Changes the sheet only if it is still in the expected state. Returns null if someone else got there first.
const moveSheet = (id, from, changes) =>
  GoalSheet.findOneAndUpdate({ _id: id, ...from }, changes, { new: true });
const OPEN_REQUEST = { status: 'approved_locked', is_edit_requested: true };
const WRONG_STATE = { message: 'This sheet has changed. Refresh and try again.' };

// GET /api/sheets — get own sheets (or all for admin/manager)
router.get('/', protect, async (req, res) => {
  try {
    const isAdmin = req.user.roles.includes('admin');
    const isManager = req.user.roles.includes('manager');

    let filter = {};
    if (isAdmin) {
      filter = {}; // Admins see everything
    } else if (isManager) {
      // Managers see their own sheets + sheets of their team
      const team = await User.find({ manager_id: req.user._id }).select('_id');
      const teamIds = team.map((t) => t._id);
      filter = { $or: [{ owner_id: req.user._id }, { owner_id: { $in: teamIds } }] };
    } else {
      filter = { owner_id: req.user._id };
    }

    const sheets = await GoalSheet.find(filter)
      .populate('owner_id', 'first_name last_name email department manager_id')
      .populate('cycle_id', 'name is_active')
      .populate('approved_by', 'first_name last_name')
      .sort({ createdAt: -1 });
    // Sheets of deleted users have no owner to show, and the screens cannot render them.
    res.json(sheets.filter((s) => s.owner_id));
  } catch (err) {
    sendError(res, err);
  }
});

// GET /api/sheets/my?cycleId=... — get current user's sheet for a cycle
router.get('/my', protect, async (req, res) => {
  try {
    const { cycleId } = req.query;
    if (!isId(cycleId)) return res.status(400).json({ message: 'cycleId query param required' });
    const sheet = await GoalSheet.findOne({ owner_id: req.user._id, cycle_id: cycleId })
      .populate('cycle_id', 'name is_active phase1_open phase1_close q1_open q1_close q2_open q2_close q3_open q3_close q4_open q4_close')
      .populate('approved_by', 'first_name last_name');
    res.json(sheet || null);
  } catch (err) {
    sendError(res, err);
  }
});

// GET /api/sheets/:id — get single sheet with goals
router.get('/:id', protect, withSheet(canReadSheet), async (req, res) => {
  try {
    const sheet = await req.sheet.populate([
      { path: 'owner_id', select: 'first_name last_name email department manager_id' },
      { path: 'cycle_id', select: 'name is_active phase1_open phase1_close q1_open q1_close q2_open q2_close q3_open q3_close q4_open q4_close' },
      { path: 'approved_by', select: 'first_name last_name' },
    ]);

    const goals = await Goal.find({ sheet_id: sheet._id }).sort({ position: 1 });
    res.json({ sheet, goals });
  } catch (err) {
    sendError(res, err);
  }
});

// POST /api/sheets/save — save draft or submit
router.post('/save', protect, async (req, res) => {
  try {
    const { sheetId, cycleId, goals, submit } = req.body;
    if (!isId(cycleId)) return res.status(400).json({ message: 'cycleId is required' });
    if (sheetId && !isId(sheetId)) return res.status(400).json({ message: 'sheetId is not valid' });
    if (!Array.isArray(goals)) return res.status(400).json({ message: 'goals must be a list' });

    // Find or create sheet
    const sheet =
      (sheetId && (await GoalSheet.findById(sheetId))) || (await GoalSheet.findOrCreate(req.user._id, cycleId));

    if (sheet.owner_id.toString() !== req.user._id.toString())
      return res.status(403).json({ message: 'Forbidden' });
    if (!EDITABLE.includes(sheet.status)) return res.status(409).json(WRONG_STATE);

    // Validate on submit
    if (submit) {
      if (goals.length === 0 || goals.length > 8)
        return res.status(400).json({ message: 'Goal count must be between 1 and 8' });
      const total = goals.reduce((s, g) => s + Number(g?.weightage || 0), 0);
      if (Math.abs(total - 100) > 0.01)
        return res.status(400).json({ message: `Total weightage must be 100% (currently ${total}%)` });
      if (goals.some((g) => Number(g?.weightage) < 10))
        return res.status(400).json({ message: 'Each goal must be at least 10%' });
      if (goals.some((g) => !text(g?.title)))
        return res.status(400).json({ message: 'Every goal must have a title' });
    }

    // Keep the ids of goals that are already on this sheet, so their check-ins stay linked
    const oldGoals = await Goal.find({ sheet_id: sheet._id });
    const oldById = new Map(oldGoals.map((g) => [String(g._id), g]));
    const newGoals = goals.map((g, i) => {
      const old = oldById.get(String(g?._id));
      oldById.delete(String(g?._id));
      const goal = new Goal({
        ...(old && { _id: old._id }),
        sheet_id: sheet._id,
        thrust_area: g?.thrust_area,
        title: g?.title,
        description: g?.description ?? null,
        uom_type: g?.uom_type,
        target: g?.target ?? null,
        target_date: g?.target_date ?? null,
        weightage: g?.weightage,
        position: i,
        shared_parent_id: old?.shared_parent_id ?? null,
      });
      if (old?.shared_parent_id) for (const field of SHARED_FIELDS) goal[field] = old[field];
      return goal;
    });

    // Whatever is left in oldById was removed by the user
    const removed = [...oldById.values()];
    if (removed.some((g) => g.shared_parent_id))
      return res.status(400).json({ message: 'A shared goal cannot be removed. Refresh the page and try again.' });
    const removedIds = removed.map((g) => g._id);

    // Check every goal before writing, so a bad one never costs the user the saved ones
    for (const [i, goal] of newGoals.entries()) {
      const invalid = goal.validateSync();
      if (invalid) {
        const reasons = Object.values(invalid.errors).map((e) => e.message).join(' ');
        return res.status(400).json({ message: `Goal ${i + 1}: ${reasons}` });
      }
    }
    await Goal.bulkWrite([
      ...newGoals.map((goal) => {
        const { _id, ...fields } = goal.toObject();
        return { updateOne: { filter: { _id }, update: { $set: fields }, upsert: true } };
      }),
      { deleteMany: { filter: { _id: { $in: removedIds } } } },
    ]);
    // Check-ins and comments of a removed goal can no longer be opened, so they go too
    await Achievement.deleteMany({ goal_id: { $in: removedIds } });
    await Comment.deleteMany({ goal_id: { $in: removedIds } });

    if (submit) {
      const submitted = await moveSheet(
        sheet._id,
        { status: { $in: EDITABLE } },
        { status: 'submitted', submitted_at: new Date() }
      );
      if (!submitted) return res.status(409).json(WRONG_STATE);
      await logAudit(req.user._id, 'submitted', sheet._id, { goalCount: goals.length });

      // Trigger Email Notification to Manager
      if (req.user.manager_id) {
        try {
          const manager = await User.findById(req.user.manager_id);
          const cycle = await Cycle.findById(cycleId);
          if (manager) {
            const subject = `🎯 Action Required: Goal Sheet Submitted by ${req.user.first_name} ${req.user.last_name}`;
            const html = `
              <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e0e0e0; border-radius: 8px;">
                <h2 style="color: #333; border-bottom: 2px solid #ff6b00; padding-bottom: 10px;">Goal Sheet Submitted</h2>
                <p>Hello <strong>${manager.first_name} ${manager.last_name}</strong>,</p>
                <p>Your team member <strong>${req.user.first_name} ${req.user.last_name}</strong> has submitted their goal sheet for the cycle <strong>${cycle ? cycle.name : 'Active Cycle'}</strong>.</p>
                <p>Please review and approve their goals in the AtomQuest portal.</p>
                <div style="margin: 30px 0; text-align: center;">
                  <a href="${process.env.FRONTEND_URL || 'http://localhost:8080'}/goals/review" style="background-color: #ff6b00; color: white; padding: 12px 24px; text-decoration: none; border-radius: 6px; font-weight: bold;">Review Goal Sheet</a>
                </div>
                <p style="font-size: 12px; color: #777; border-top: 1px solid #eaeaea; padding-top: 15px; margin-top: 30px;">This is a system generated notification. Please do not reply to this email.</p>
              </div>
            `;
            await sendNotification(manager, subject, html);
          }
        } catch (err) {
          console.error('[Email Notification Error]', err.message);
        }
      }
    } else {
      await logAudit(req.user._id, 'draft_saved', sheet._id, { goalCount: goals.length });
    }

    res.json({ sheetId: sheet._id });
  } catch (err) {
    sendError(res, err);
  }
});

// POST /api/sheets/:id/approve — manager/admin approves
router.post('/:id/approve', protect, withSheet(canReviewSheet), async (req, res) => {
  try {
    const sheet = await moveSheet(
      req.sheet._id,
      { status: 'submitted' },
      { status: 'approved_locked', approved_at: new Date(), approved_by: req.user._id }
    );
    if (!sheet) return res.status(409).json(WRONG_STATE);
    await logAudit(req.user._id, 'approved_locked', sheet._id, {});

    // Trigger Email Notification to Employee
    try {
      const employee = await User.findById(sheet.owner_id);
      const cycle = await Cycle.findById(sheet.cycle_id);
      if (employee) {
        const subject = `🎉 Your Goal Sheet Has Been Approved!`;
        const html = `
          <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e0e0e0; border-radius: 8px;">
            <h2 style="color: #2e7d32; border-bottom: 2px solid #2e7d32; padding-bottom: 10px;">Goal Sheet Approved</h2>
            <p>Hello <strong>${employee.first_name} ${employee.last_name}</strong>,</p>
            <p>Your goal sheet for <strong>${cycle ? cycle.name : 'Active Cycle'}</strong> has been approved by your manager <strong>${req.user.first_name} ${req.user.last_name}</strong> and is now locked.</p>
            <p>You can now check in and update your quarterly achievements for this cycle.</p>
            <div style="margin: 30px 0; text-align: center;">
              <a href="${process.env.FRONTEND_URL || 'http://localhost:8080'}/goals" style="background-color: #2e7d32; color: white; padding: 12px 24px; text-decoration: none; border-radius: 6px; font-weight: bold;">View Approved Goals</a>
            </div>
            <p style="font-size: 12px; color: #777; border-top: 1px solid #eaeaea; padding-top: 15px; margin-top: 30px;">This is a system generated notification. Please do not reply to this email.</p>
          </div>
        `;
        await sendNotification(employee, subject, html);
      }
    } catch (err) {
      console.error('[Email Notification Error]', err.message);
    }

    res.json({ ok: true, sheet });
  } catch (err) {
    sendError(res, err);
  }
});

// POST /api/sheets/:id/approve-with-edits — manager edits goals inline then locks
router.post('/:id/approve-with-edits', protect, withSheet(canReviewSheet), async (req, res) => {
  try {
    const { edits } = req.body; // Array of { goalId, target?, target_date?, weightage? }
    if (!Array.isArray(edits)) return res.status(400).json({ message: 'edits array is required' });
    if (req.sheet.status !== 'submitted') return res.status(409).json(WRONG_STATE);

    // Check everything in memory first. Nothing is written until the whole set is valid.
    const goals = await Goal.find({ sheet_id: req.sheet._id });
    const byId = new Map(goals.map((g) => [String(g._id), g]));
    for (const e of edits) {
      const goal = byId.get(String(e?.goalId));
      if (!goal) return res.status(400).json({ message: 'An edited goal does not belong to this sheet' });
      if (e.target !== undefined) goal.target = e.target;
      if (e.target_date !== undefined) goal.target_date = e.target_date;
      if (e.weightage !== undefined) goal.weightage = e.weightage;
      const invalid = goal.validateSync();
      if (invalid) return res.status(400).json({ message: invalid.message });
    }
    const total = goals.reduce((sum, g) => sum + Number(g.weightage), 0);
    if (Math.abs(total - 100) > 0.01)
      return res.status(400).json({ message: `Total weightage must be 100% after edits (currently ${total}%)` });

    const sheet = await moveSheet(
      req.sheet._id,
      { status: 'submitted' },
      { status: 'approved_locked', approved_at: new Date(), approved_by: req.user._id }
    );
    if (!sheet) return res.status(409).json(WRONG_STATE);
    await Promise.all(goals.filter((g) => g.isModified()).map((g) => g.save()));

    await logAudit(req.user._id, 'approved_with_edits', sheet._id, { editCount: edits.length });

    // Trigger Email Notification to Employee
    try {
      const employee = await User.findById(sheet.owner_id);
      const cycle = await Cycle.findById(sheet.cycle_id);
      if (employee) {
        const subject = `📝 Your Goal Sheet Has Been Approved (With Edits)`;
        const html = `
          <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e0e0e0; border-radius: 8px;">
            <h2 style="color: #ff6b00; border-bottom: 2px solid #ff6b00; padding-bottom: 10px;">Goal Sheet Approved with Edits</h2>
            <p>Hello <strong>${employee.first_name} ${employee.last_name}</strong>,</p>
            <p>Your manager <strong>${req.user.first_name} ${req.user.last_name}</strong> has approved and locked your goal sheet for <strong>${cycle ? cycle.name : 'Active Cycle'}</strong> after making some inline adjustments to targets/weightages.</p>
            <p>Please review the updated goals in the AtomQuest portal.</p>
            <div style="margin: 30px 0; text-align: center;">
              <a href="${process.env.FRONTEND_URL || 'http://localhost:8080'}/goals" style="background-color: #ff6b00; color: white; padding: 12px 24px; text-decoration: none; border-radius: 6px; font-weight: bold;">Review Approved Goals</a>
            </div>
            <p style="font-size: 12px; color: #777; border-top: 1px solid #eaeaea; padding-top: 15px; margin-top: 30px;">This is a system generated notification. Please do not reply to this email.</p>
          </div>
        `;
        await sendNotification(employee, subject, html);
      }
    } catch (err) {
      console.error('[Email Notification Error]', err.message);
    }

    res.json({ ok: true, sheet });
  } catch (err) {
    sendError(res, err);
  }
});

// POST /api/sheets/:id/return — manager/admin returns with comment
router.post('/:id/return', protect, withSheet(canReviewSheet), async (req, res) => {
  try {
    const comment = text(req.body.comment);
    if (!comment || comment.length < 20)
      return res.status(400).json({ message: 'Return comment must be at least 20 characters' });

    const sheet = await moveSheet(req.sheet._id, { status: 'submitted' }, { status: 'returned' });
    if (!sheet) return res.status(409).json(WRONG_STATE);

    await Comment.create({ type: 'return', manager_id: req.user._id, sheet_id: sheet._id, comment });
    await logAudit(req.user._id, 'returned', sheet._id, { comment: comment.slice(0, 80) });

    // Trigger Email Notification to Employee
    try {
      const employee = await User.findById(sheet.owner_id);
      const cycle = await Cycle.findById(sheet.cycle_id);
      if (employee) {
        const subject = `⚠️ Action Required: Goal Sheet Returned for Rework`;
        const html = `
          <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e0e0e0; border-radius: 8px;">
            <h2 style="color: #d32f2f; border-bottom: 2px solid #d32f2f; padding-bottom: 10px;">Goal Sheet Returned</h2>
            <p>Hello <strong>${employee.first_name} ${employee.last_name}</strong>,</p>
            <p>Your goal sheet for <strong>${cycle ? cycle.name : 'Active Cycle'}</strong> has been returned for rework by your manager <strong>${req.user.first_name} ${req.user.last_name}</strong>.</p>
            <div style="background-color: #ffebee; border-left: 4px solid #d32f2f; padding: 15px; margin: 20px 0; border-radius: 4px;">
              <strong>Manager Comments:</strong><br/>
              <p style="margin-top: 5px; font-style: italic; color: #c62828;">"${comment}"</p>
            </div>
            <p>Please make the required changes and resubmit your goals as soon as possible.</p>
            <div style="margin: 30px 0; text-align: center;">
              <a href="${process.env.FRONTEND_URL || 'http://localhost:8080'}/goals" style="background-color: #d32f2f; color: white; padding: 12px 24px; text-decoration: none; border-radius: 6px; font-weight: bold;">Edit & Resubmit Sheet</a>
            </div>
            <p style="font-size: 12px; color: #777; border-top: 1px solid #eaeaea; padding-top: 15px; margin-top: 30px;">This is a system generated notification. Please do not reply to this email.</p>
          </div>
        `;
        await sendNotification(employee, subject, html);
      }
    } catch (err) {
      console.error('[Email Notification Error]', err.message);
    }

    res.json({ ok: true });
  } catch (err) {
    sendError(res, err);
  }
});

// POST /api/sheets/:id/unlock — admin only
router.post('/:id/unlock', protect, requireRole('admin'), withSheet(canReadSheet), async (req, res) => {
  try {
    const sheet = await moveSheet(req.sheet._id, { status: 'approved_locked' }, { status: 'draft', is_edit_requested: false, edit_request_reason: null });
    if (!sheet) return res.status(409).json(WRONG_STATE);
    await logAudit(req.user._id, 'admin_unlocked', sheet._id, {});
    res.json({ ok: true });
  } catch (err) {
    sendError(res, err);
  }
});

// GET /api/sheets/:id/comments — get return comments
router.get('/:id/comments', protect, withSheet(canReadSheet), async (req, res) => {
  try {
    const comments = await Comment.find({ type: 'return', sheet_id: req.sheet._id })
      .populate('manager_id', 'first_name last_name')
      .sort({ createdAt: -1 });
    res.json(comments);
  } catch (err) {
    sendError(res, err);
  }
});

// PATCH /api/sheets/:id/request-edit — employee requests edit
router.patch('/:id/request-edit', protect, withSheet(isOwner), async (req, res) => {
  try {
    const reason = text(req.body.reason) || 'No reason provided';
    const sheet = await moveSheet(
      req.sheet._id,
      { status: 'approved_locked', is_edit_requested: { $ne: true } },
      { is_edit_requested: true, edit_request_reason: reason }
    );
    if (!sheet) return res.status(409).json(WRONG_STATE);

    await logAudit(req.user._id, 'edit_requested', sheet._id, { reason });

    // Trigger Email Notification to Manager
    if (req.user.manager_id) {
      try {
        const manager = await User.findById(req.user.manager_id);
        const cycle = await Cycle.findById(sheet.cycle_id);
        if (manager) {
          const subject = `⚠️ Edit Access Requested: ${req.user.first_name} ${req.user.last_name}`;
          const html = `
            <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e0e0e0; border-radius: 8px;">
              <h2 style="color: #e65100; border-bottom: 2px solid #e65100; padding-bottom: 10px;">Edit Request Received</h2>
              <p>Hello <strong>${manager.first_name} ${manager.last_name}</strong>,</p>
              <p>Your team member <strong>${req.user.first_name} ${req.user.last_name}</strong> has requested permission to edit their approved goal sheet for the cycle <strong>${cycle ? cycle.name : 'Active Cycle'}</strong>.</p>
              <div style="background-color: #fff3e0; border-left: 4px solid #ffb74d; padding: 15px; margin: 20px 0; border-radius: 4px;">
                <strong>Reason Provided:</strong><br/>
                <p style="margin-top: 5px; font-style: italic; color: #e65100;">"${reason}"</p>
              </div>
              <p>Please approve or deny this request in the AtomQuest portal.</p>
              <div style="margin: 30px 0; text-align: center;">
                <a href="${process.env.FRONTEND_URL || 'http://localhost:8080'}/goals/review" style="background-color: #e65100; color: white; padding: 12px 24px; text-decoration: none; border-radius: 6px; font-weight: bold;">Review Edit Request</a>
              </div>
              <p style="font-size: 12px; color: #777; border-top: 1px solid #eaeaea; padding-top: 15px; margin-top: 30px;">This is a system generated notification. Please do not reply to this email.</p>
            </div>
          `;
          await sendNotification(manager, subject, html);
        }
      } catch (err) {
        console.error('[Email Notification Error]', err.message);
      }
    }

    res.json({ ok: true, sheet });
  } catch (err) {
    sendError(res, err);
  }
});

// POST /api/sheets/:id/approve-edit — manager/admin approves edit request
router.post('/:id/approve-edit', protect, withSheet(canReviewSheet), async (req, res) => {
  try {
    // Back to returned, so the owner can edit and resubmit
    const sheet = await moveSheet(req.sheet._id, OPEN_REQUEST, { status: 'returned', is_edit_requested: false, edit_request_reason: null });
    if (!sheet) return res.status(409).json(WRONG_STATE);

    await logAudit(req.user._id, 'edit_request_approved', sheet._id, {});

    // Trigger Email Notification to Employee
    try {
      const employee = await User.findById(sheet.owner_id);
      const cycle = await Cycle.findById(sheet.cycle_id);
      if (employee) {
        const subject = `🔓 Your Goal Sheet Has Been Unlocked for Editing`;
        const html = `
          <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e0e0e0; border-radius: 8px;">
            <h2 style="color: #0288d1; border-bottom: 2px solid #0288d1; padding-bottom: 10px;">Goal Sheet Unlocked</h2>
            <p>Hello <strong>${employee.first_name} ${employee.last_name}</strong>,</p>
            <p>Your manager <strong>${req.user.first_name} ${req.user.last_name}</strong> has approved your request to edit your goal sheet for <strong>${cycle ? cycle.name : 'Active Cycle'}</strong>.</p>
            <p>The sheet is now unlocked and in rework status. You can update your targets and resubmit them for review.</p>
            <div style="margin: 30px 0; text-align: center;">
              <a href="${process.env.FRONTEND_URL || 'http://localhost:8080'}/goals" style="background-color: #0288d1; color: white; padding: 12px 24px; text-decoration: none; border-radius: 6px; font-weight: bold;">Edit Goal Sheet Now</a>
            </div>
            <p style="font-size: 12px; color: #777; border-top: 1px solid #eaeaea; padding-top: 15px; margin-top: 30px;">This is a system generated notification. Please do not reply to this email.</p>
          </div>
        `;
        await sendNotification(employee, subject, html);
      }
    } catch (err) {
      console.error('[Email Notification Error]', err.message);
    }

    res.json({ ok: true, sheet });
  } catch (err) {
    sendError(res, err);
  }
});

// POST /api/sheets/:id/reject-edit — manager/admin rejects edit request (must provide reason)
router.post('/:id/reject-edit', protect, withSheet(canReviewSheet), async (req, res) => {
  try {
    const reason = text(req.body.reason);
    if (!reason || reason.length < 10)
      return res.status(400).json({ message: 'A valid reason (at least 10 characters) is required to reject an edit request' });

    const sheet = await moveSheet(req.sheet._id, OPEN_REQUEST, { is_edit_requested: false, edit_request_reason: null });
    if (!sheet) return res.status(409).json(WRONG_STATE);

    await logAudit(req.user._id, 'edit_request_rejected', sheet._id, { reason });

    // Trigger Email Notification to Employee
    try {
      const employee = await User.findById(sheet.owner_id);
      const cycle = await Cycle.findById(sheet.cycle_id);
      if (employee) {
        const subject = `❌ Edit Request Rejected by ${req.user.first_name} ${req.user.last_name}`;
        const html = `
          <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e0e0e0; border-radius: 8px;">
            <h2 style="color: #d32f2f; border-bottom: 2px solid #d32f2f; padding-bottom: 10px;">Edit Request Rejected</h2>
            <p>Hello <strong>${employee.first_name} ${employee.last_name}</strong>,</p>
            <p>Your request to edit your goal sheet for <strong>${cycle ? cycle.name : 'Active Cycle'}</strong> has been <strong>rejected</strong> by your manager <strong>${req.user.first_name} ${req.user.last_name}</strong>.</p>
            <div style="background-color: #ffebee; border-left: 4px solid #d32f2f; padding: 15px; margin: 20px 0; border-radius: 4px;">
              <strong>Reason for Rejection:</strong><br/>
              <p style="margin-top: 5px; font-style: italic; color: #c62828;">"${reason}"</p>
            </div>
            <p>Your goal sheet remains locked. If you have further concerns, please reach out to your manager directly.</p>
            <p style="font-size: 12px; color: #777; border-top: 1px solid #eaeaea; padding-top: 15px; margin-top: 30px;">This is a system generated notification. Please do not reply to this email.</p>
          </div>
        `;
        await sendNotification(employee, subject, html);
      }
    } catch (err) {
      console.error('[Email Notification Error]', err.message);
    }

    res.json({ ok: true, sheet });
  } catch (err) {
    sendError(res, err);
  }
});

module.exports = router;
