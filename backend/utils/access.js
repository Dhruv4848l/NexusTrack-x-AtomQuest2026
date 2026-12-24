const User = require('../models/User');
const GoalSheet = require('../models/GoalSheet');
const Goal = require('../models/Goal');
const { isId } = require('./input');

const idOf = (ref) => String(ref?._id ?? ref);
const isOwner = (user, sheet) => idOf(sheet.owner_id) === idOf(user);
const isAdmin = (user) => user.roles.includes('admin');

const isManagerOf = async (user, ownerId) =>
  user.roles.includes('manager') &&
  Boolean(await User.exists({ _id: idOf(ownerId), manager_id: user._id }));

// Owner, the owner's direct manager, or an admin.
const canReadSheet = async (user, sheet) =>
  isOwner(user, sheet) || isAdmin(user) || isManagerOf(user, sheet.owner_id);

// The owner's direct manager or an admin, and never the owner.
const canReviewSheet = async (user, sheet) =>
  !isOwner(user, sheet) && (isAdmin(user) || isManagerOf(user, sheet.owner_id));

const loadSheet = (id) => (isId(id) ? GoalSheet.findById(id) : null);

const loadSheetOfGoal = async (goalId) => {
  const goal = isId(goalId) ? await Goal.findById(goalId) : null;
  const sheet = goal ? await GoalSheet.findById(goal.sheet_id) : null;
  return { goal, sheet };
};

module.exports = { isOwner, isManagerOf, canReadSheet, canReviewSheet, loadSheet, loadSheetOfGoal };
