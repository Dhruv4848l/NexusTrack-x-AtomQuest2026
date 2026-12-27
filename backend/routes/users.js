const express = require('express');
const router = express.Router();
const User = require('../models/User');
const AuditLog = require('../models/AuditLog');
const { protect, requireRole } = require('../middleware/auth');
const { sendError } = require('../utils/errors');
const { validatePassword } = require('../utils/validation');
const { text } = require('../utils/input');

const VALID_ROLES = ['employee', 'manager', 'admin', 'database_admin'];

// Only an admin can hand out the admin role. A database admin manages every other role.
const mayGrant = (user, roles) => user.roles.includes('admin') || !roles.includes('admin');
const ADMIN_ONLY = { message: 'Only an admin can give the admin role' };

const logAudit = (actorId, action, entityId, details = {}) =>
  AuditLog.create({ actor_id: actorId, entity: 'user', entity_id: entityId?.toString(), action, details });

// GET /api/users — list all users (admin + manager + dba)
router.get('/', protect, requireRole('admin', 'manager', 'database_admin'), async (req, res) => {
  try {
    const users = await User.find().select('-password').populate('manager_id', 'first_name last_name email');
    res.json(users);
  } catch (err) {
    sendError(res, err);
  }
});

// POST /api/users: create a user (admin/dba only)
router.post('/', protect, requireRole('admin', 'database_admin'), async (req, res) => {
  try {
    const first_name = text(req.body.first_name);
    const last_name = text(req.body.last_name);
    const email = text(req.body.email);
    const { password } = req.body;
    const roles = req.body.roles ?? ['employee'];
    if (!first_name || !last_name || !email)
      return res.status(400).json({ message: 'first_name, last_name and email are required' });
    if (typeof password !== 'string' || !validatePassword(password))
      return res.status(400).json({ message: 'Password does not meet complexity requirements' });
    if (!Array.isArray(roles) || !roles.length || !roles.every((r) => VALID_ROLES.includes(r)))
      return res.status(400).json({ message: 'Invalid role value' });
    if (!mayGrant(req.user, roles)) return res.status(403).json(ADMIN_ONLY);
    if (await User.exists({ email: email.toLowerCase() }))
      return res.status(409).json({ message: 'Email already registered' });

    const user = await User.create({
      first_name,
      last_name,
      email,
      password,
      roles,
      department: text(req.body.department),
      employee_id: text(req.body.employee_id) ?? undefined,
      is_first_login: true,
    });
    await logAudit(req.user._id, 'user_created', user._id, { email: user.email, roles });
    res.status(201).json(user);
  } catch (err) {
    if (err.code === 11000)
      return res.status(409).json({ message: 'Email or employee ID is already in use' });
    console.error(err);
    res.status(500).json({ message: 'Could not create the user' });
  }
});

// GET /api/users/:id — get single user
router.get('/:id', protect, requireRole('admin', 'manager', 'database_admin'), async (req, res) => {
  try {
    const user = await User.findById(req.params.id).select('-password').populate('manager_id', 'first_name last_name email');
    if (!user) return res.status(404).json({ message: 'User not found' });
    res.json(user);
  } catch (err) {
    sendError(res, err);
  }
});

// PATCH /api/users/:id — update profile (admin/dba only)
router.patch('/:id', protect, requireRole('admin', 'database_admin'), async (req, res) => {
  try {
    const { first_name, last_name, department, manager_id, avatar_color, employee_id, phone_number, dob } = req.body;
    const updates = {};
    if (first_name !== undefined) updates.first_name = first_name;
    if (last_name !== undefined) updates.last_name = last_name;
    if (department !== undefined) updates.department = department;
    if (manager_id !== undefined) updates.manager_id = manager_id || null;
    if (avatar_color !== undefined) updates.avatar_color = avatar_color;
    if (employee_id) updates.employee_id = employee_id;
    if (phone_number !== undefined) updates.phone_number = phone_number;
    if (dob !== undefined) updates.dob = dob;

    // An emptied ID is removed, not stored: the unique index allows only one empty value.
    const changes = employee_id !== undefined && !employee_id ? { ...updates, $unset: { employee_id: 1 } } : updates;
    const user = await User.findByIdAndUpdate(req.params.id, changes, { new: true, runValidators: true }).select('-password');
    if (!user) return res.status(404).json({ message: 'User not found' });
    await logAudit(req.user._id, 'profile_updated', user._id, updates);
    res.json(user);
  } catch (err) {
    sendError(res, err);
  }
});

// PATCH /api/users/:id/roles — set roles (admin/dba only)
router.patch('/:id/roles', protect, requireRole('admin', 'database_admin'), async (req, res) => {
  try {
    const { roles } = req.body;
    if (!Array.isArray(roles)) return res.status(400).json({ message: 'roles must be an array' });
    if (!roles.every((r) => VALID_ROLES.includes(r)))
      return res.status(400).json({ message: 'Invalid role value' });
    if (!mayGrant(req.user, roles)) return res.status(403).json(ADMIN_ONLY);

    const user = await User.findByIdAndUpdate(req.params.id, { roles }, { new: true }).select('-password');
    if (!user) return res.status(404).json({ message: 'User not found' });
    await logAudit(req.user._id, 'roles_updated', user._id, { roles });
    res.json(user);
  } catch (err) {
    sendError(res, err);
  }
});

// GET /api/users/team/my — get direct reports for logged-in manager
router.get('/team/my', protect, requireRole('admin', 'manager'), async (req, res) => {
  try {
    const team = await User.find({ manager_id: req.user._id }).select('-password');
    res.json(team);
  } catch (err) {
    sendError(res, err);
  }
});

// DELETE /api/users/:id — delete a user (admin + database_admin only)
router.delete('/:id', protect, requireRole('admin', 'database_admin'), async (req, res) => {
  try {
    if (req.params.id === req.user._id.toString())
      return res.status(400).json({ message: 'You cannot delete your own account' });

    const user = await User.findById(req.params.id);
    if (!user) return res.status(404).json({ message: 'User not found' });

    // Safety guard: protect system accounts
    const PROTECTED = ['admin@atomberg.com', 'dba@atomberg.com'];
    if (PROTECTED.includes(user.email))
      return res.status(403).json({ message: 'This system account cannot be deleted' });

    await User.findByIdAndDelete(req.params.id);
    await logAudit(req.user._id, 'user_deleted', req.params.id, { email: user.email, name: `${user.first_name} ${user.last_name}` });
    res.json({ ok: true, message: `User ${user.first_name} ${user.last_name} has been deleted` });
  } catch (err) {
    sendError(res, err);
  }
});

module.exports = router;
