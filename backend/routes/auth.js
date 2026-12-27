const express = require('express');
const router = express.Router();
const User = require('../models/User');
const { protect } = require('../middleware/auth');
const { sendError } = require('../utils/errors');
const { validatePassword } = require('../utils/validation');
const { text } = require('../utils/input');
const { signToken } = require('../utils/token');
const { sendEmail } = require('../utils/notificationService');
const crypto = require('crypto');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const cloudinary = require('cloudinary').v2;
const { CloudinaryStorage } = require('multer-storage-cloudinary');

// Ends every session of the user. The database does the counting, so two changes at once never share a version.
const endSessions = (userId) =>
  User.findByIdAndUpdate(userId, { $inc: { token_version: 1 } }, { new: true });

// POST /api/auth/login
router.post('/login', async (req, res) => {
  try {
    const email = text(req.body.email);
    const { password, requestedRole } = req.body;
    if (!email || typeof password !== 'string' || !password)
      return res.status(400).json({ message: 'Email and password are required' });

    const user = await User.findOne({ email }).select('+password');
    if (!user || !(await user.matchPassword(password)))
      return res.status(401).json({ message: 'Invalid email or password' });

    // Role Isolation: if requestedRole is specified and the user has it, use it.
    // Otherwise, fall back to the user's primary role (first in their roles array).
    let activeRole = null;
    if (requestedRole && user.roles.includes(requestedRole)) {
      activeRole = requestedRole;
    } else {
      // Auto-select: prefer admin > database_admin > manager > employee
      const priority = ['admin', 'database_admin', 'manager', 'employee'];
      activeRole = priority.find(r => user.roles.includes(r)) || user.roles[0];
    }

    const token = signToken(user);
    const userData = user.toJSON();
    res.json({ token, user: userData, is_first_login: user.is_first_login, activeRole });
  } catch (err) {
    sendError(res, err);
  }
});

// POST /api/auth/demo: signs in one preset employee account, only when DEMO_USER_EMAIL is set
router.post('/demo', async (_req, res) => {
  try {
    const email = process.env.DEMO_USER_EMAIL;
    const user = email ? await User.findOne({ email }) : null;
    // A first-login account would ask the visitor for a password they do not have
    if (!user || user.roles.length !== 1 || user.roles[0] !== 'employee' || user.is_first_login)
      return res.status(404).json({ message: 'Demo is not available' });
    res.json({ token: signToken(user), user, activeRole: 'employee' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Demo is not available' });
  }
});

// POST /api/auth/change-password
router.post('/change-password', protect, async (req, res) => {
  try {
    const { currentPassword, newPassword, repeatPassword } = req.body;
    if (typeof currentPassword !== 'string' || typeof newPassword !== 'string')
      return res.status(400).json({ message: 'Current and new password are required' });

    if (newPassword !== repeatPassword)
      return res.status(400).json({ message: 'New passwords do not match' });

    if (!validatePassword(newPassword))
      return res.status(400).json({ message: 'New password does not meet complexity requirements' });

    const user = await User.findById(req.user._id).select('+password');
    if (!user || !(await user.matchPassword(currentPassword)))
      return res.status(400).json({ message: 'Incorrect current password' }); // not 401: the session is still valid

    user.password = newPassword;
    user.is_first_login = false;
    user.otp_hash = null; // a reset code sent earlier must not undo this change
    user.otp_expires = null;
    const current = await endSessions(user._id);
    await user.save();

    res.json({ message: 'Password updated successfully', token: signToken(current) });
  } catch (err) {
    sendError(res, err);
  }
});

const OTP_TTL_MS = 10 * 60 * 1000;
const OTP_COOLDOWN_MS = 60 * 1000;
const OTP_MAX_ATTEMPTS = 5;
const OTP_SENT = { message: 'If that account exists, a reset code has been sent.' };
const hashOtp = (userId, otp) =>
  crypto.createHmac('sha256', process.env.JWT_SECRET).update(`${userId}:${otp}`).digest('hex');

// Off until email can be delivered: without it nobody would receive the code.
const resetEnabled = (_req, res, next) =>
  process.env.PASSWORD_RESET_ENABLED === 'true'
    ? next()
    : res.status(503).json({ message: 'Password reset is not available. Please contact your administrator.' });

// POST /api/auth/forgot-password/request
router.post('/forgot-password/request', resetEnabled, async (req, res) => {
  try {
    const identifier = text(req.body.identifier);
    if (!identifier) return res.status(400).json({ message: 'Email or phone is required' });

    const now = Date.now();
    const otp = crypto.randomInt(100000, 1000000).toString();
    const account = await User.findOne({ $or: [{ email: identifier }, { phone_number: identifier }] });
    // Claim the cooldown in one step, so two requests together send only one code
    const user = account && (await User.findOneAndUpdate(
      { _id: account._id, $or: [{ otp_sent_at: null }, { otp_sent_at: { $lt: new Date(now - OTP_COOLDOWN_MS) } }] },
      { otp_hash: hashOtp(account._id, otp), otp_expires: now + OTP_TTL_MS, otp_attempts: 0, otp_sent_at: now }
    ));
    if (user) {
      sendEmail({
        to: user.email,
        subject: 'Your NexusTrack reset code',
        html: `<p>Your reset code is <strong>${otp}</strong>. It expires in 10 minutes.</p>`,
      }).catch((err) => console.error('[Reset email failed]', err.message));
    }
    res.json(OTP_SENT);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Could not process the request' });
  }
});

// POST /api/auth/forgot-password/verify
router.post('/forgot-password/verify', resetEnabled, async (req, res) => {
  try {
    const identifier = text(req.body.identifier);
    const otp = text(req.body.otp);
    const { newPassword, repeatPassword } = req.body;
    if (!identifier || !otp || !/^\d{6}$/.test(otp))
      return res.status(400).json({ message: 'Invalid or expired code' });
    if (typeof newPassword !== 'string' || newPassword !== repeatPassword)
      return res.status(400).json({ message: 'Passwords do not match' });
    if (!validatePassword(newPassword))
      return res.status(400).json({ message: 'Password complexity requirements not met' });

    // Count the attempt before comparing, so parallel guesses cannot skip the limit.
    const user = await User.findOneAndUpdate(
      {
        $or: [{ email: identifier }, { phone_number: identifier }],
        otp_expires: { $gt: new Date() },
        otp_attempts: { $lt: OTP_MAX_ATTEMPTS },
      },
      { $inc: { otp_attempts: 1 } },
      { new: true }
    ).select('+otp_hash');

    const expected = user?.otp_hash ? Buffer.from(user.otp_hash) : null;
    const actual = user ? Buffer.from(hashOtp(user._id, otp)) : null;
    if (!expected || expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual))
      return res.status(400).json({ message: 'Invalid or expired code' });

    // Use the code up before changing anything, so it works for one request only
    const claimed = await User.findOneAndUpdate(
      { _id: user._id, otp_hash: user.otp_hash },
      { otp_hash: null, otp_expires: null }
    );
    if (!claimed) return res.status(400).json({ message: 'Invalid or expired code' });

    await endSessions(user._id);
    user.password = newPassword;
    await user.save();
    res.json({ message: 'Password reset successfully' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Could not process the request' });
  }
});

// GET /api/auth/me — get current user
router.get('/me', protect, async (req, res) => {
  res.json({ user: req.user });
});

// POST /api/auth/avatar — upload profile image
cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET
});

const storage = new CloudinaryStorage({
  cloudinary: cloudinary,
  params: {
    folder: 'atomquest_profiles',
    allowed_formats: ['jpg', 'png', 'jpeg', 'webp'],
    transformation: [{ width: 500, height: 500, crop: 'limit' }]
  }
});

const upload = multer({ 
  storage,
  limits: { fileSize: 2 * 1024 * 1024 }, // 2MB
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith('image/')) {
      cb(null, true);
    } else {
      cb(Object.assign(new Error('Only images are allowed'), { status: 400 }));
    }
  }
});

router.post('/avatar', protect, upload.single('avatar'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ message: 'No file uploaded' });
    
    const user = await User.findById(req.user._id);
    user.profile_image = req.file.path; // Cloudinary returns the URL here
    await user.save();
    
    res.json({ user });
  } catch (err) {
    sendError(res, err);
  }
});

// PATCH /api/auth/me — update own profile
router.patch('/me', protect, async (req, res) => {
  try {
    const { department, avatar_color, phone_number, dob, profile_image, personal_email } = req.body;
    const updates = {};
    if (department !== undefined) updates.department = department;
    if (avatar_color !== undefined) updates.avatar_color = avatar_color;
    if (phone_number !== undefined) updates.phone_number = phone_number;
    if (dob !== undefined) updates.dob = dob;
    if (profile_image !== undefined) updates.profile_image = profile_image;
    if (personal_email !== undefined) updates.personal_email = personal_email || null;

    const user = await User.findByIdAndUpdate(req.user._id, updates, { new: true, runValidators: true });
    res.json({ user });
  } catch (err) {
    sendError(res, err);
  }
});

module.exports = router;
