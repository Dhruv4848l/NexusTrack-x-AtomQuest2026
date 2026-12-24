const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');

const userSchema = new mongoose.Schema(
  {
    first_name: { type: String, required: true, trim: true },
    last_name: { type: String, required: true, trim: true },
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    password: { type: String, required: true, minlength: 6 },
    // Leave an empty ID out of the document: the sparse unique index still counts null and '' as values.
    employee_id: { type: String, unique: true, sparse: true, set: (v) => v || undefined },
    phone_number: { type: String, default: null },
    dob: { type: Date, default: null },
    department: { type: String, default: null },
    avatar_color: { type: String, default: null },
    profile_image: { type: String, default: null },
    manager_id: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    roles: {
      type: [String],
      enum: ['employee', 'manager', 'admin', 'database_admin'],
      default: ['employee'],
    },
    is_first_login: { type: Boolean, default: true },
    otp_hash: { type: String, default: null, select: false },
    otp_expires: { type: Date, default: null },
    otp_attempts: { type: Number, default: 0 },
    otp_sent_at: { type: Date, default: null },
    token_version: { type: Number, default: 0 },
    personal_email: { type: String, lowercase: true, trim: true, default: null },
  },
  { timestamps: true, toJSON: { virtuals: true }, toObject: { virtuals: true } }
);

// Virtual: full_name = first_name + last_name
userSchema.virtual('full_name').get(function () {
  return `${this.first_name} ${this.last_name}`.trim();
});

// Hash password before save
userSchema.pre('save', async function (next) {
  if (!this.isModified('password')) return next();
  const salt = await bcrypt.genSalt(10);
  this.password = await bcrypt.hash(this.password, salt);
  next();
});

// Compare password helper
userSchema.methods.matchPassword = async function (enteredPassword) {
  return await bcrypt.compare(enteredPassword, this.password);
};

// Never return sensitive fields in JSON
userSchema.methods.toJSON = function () {
  const obj = this.toObject();
  delete obj.password;
  delete obj.otp_code; // no longer written, but older records may still hold one
  delete obj.otp_hash;
  delete obj.otp_expires;
  delete obj.otp_attempts;
  delete obj.otp_sent_at;
  delete obj.token_version;
  return obj;
};

module.exports = mongoose.model('User', userSchema);
