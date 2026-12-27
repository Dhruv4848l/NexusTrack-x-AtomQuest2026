const mongoose = require('mongoose');
const { UOM_TYPES } = require('../utils/scoreEngine');

const goalSchema = new mongoose.Schema(
  {
    sheet_id: { type: mongoose.Schema.Types.ObjectId, ref: 'GoalSheet', required: true },
    shared_parent_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Goal', default: null },
    thrust_area: { type: String, required: true, trim: true },
    title: { type: String, required: [true, 'A title is required.'], trim: true },
    description: { type: String, default: null },
    uom_type: { type: String, enum: UOM_TYPES, required: true },
    target: { type: Number, default: null },
    target_date: { type: Date, default: null },
    weightage: { type: Number, required: [true, 'A weightage is required.'], min: [10, 'Weightage must be at least 10%.'], max: [100, 'Weightage cannot be more than 100%.'] },
    position: { type: Number, default: 0 },
  },
  { timestamps: true }
);

// Check-ins look up the other copies of a shared goal by this field
goalSchema.index({ shared_parent_id: 1 });

module.exports = mongoose.model('Goal', goalSchema);
