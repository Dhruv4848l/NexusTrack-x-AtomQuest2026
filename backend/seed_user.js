const mongoose = require('mongoose');
const User = require('./models/User');
const dotenv = require('dotenv');
const { requireEnv, requirePassword } = require('./utils/scriptEnv');

dotenv.config();

const email = requireEnv('SEED_USER_EMAIL').toLowerCase();
const password = requirePassword('SEED_USER_PASSWORD');

mongoose.connect(process.env.MONGODB_URI)
  .then(async () => {
    console.log('MongoDB connected.');
    
    // Check if test user exists
    let user = await User.findOne({ email });
    if (!user) {
      user = await User.create({
        first_name: 'Test',
        last_name: 'User',
        email,
        password,
        roles: ['employee', 'admin'],
        is_first_login: false
      });
      console.log('Test user created.');
    } else {
      console.log('Test user already exists.');
    }
    
    process.exit(0);
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
