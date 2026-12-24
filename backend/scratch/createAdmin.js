const mongoose = require('mongoose');
const User = require('../models/User');
const { requireEnv, requirePassword } = require('../utils/scriptEnv');
require('dotenv').config();

const adminEmail = requireEnv('ADMIN_EMAIL').toLowerCase();
const adminPassword = requirePassword('ADMIN_PASSWORD');

const createAdmin = async () => {
  try {
    await mongoose.connect(process.env.MONGODB_URI);
    console.log('Connected to MongoDB');

    const existing = await User.findOne({ email: adminEmail });
    
    if (existing) {
      console.log('Admin user already exists. Updating to admin role...');
      existing.roles = ['admin'];
      await existing.save();
      console.log('User updated to admin.');
    } else {
      const admin = await User.create({
        first_name: 'System',
        last_name: 'Admin',
        email: adminEmail,
        password: adminPassword,
        roles: ['admin'],
        department: 'Management',
        is_first_login: false
      });
      console.log('Admin user created successfully:', admin.email);
    }
    
    process.exit(0);
  } catch (err) {
    console.error('Error creating admin:', err);
    process.exit(1);
  }
};

createAdmin();
