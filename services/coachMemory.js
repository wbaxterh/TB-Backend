const { ObjectId } = require('mongodb');
const { buildCoachPlan } = require('./coach');
const { sports } = require('./coachPreview');

function owner(id) {
  if (typeof id !== 'string' || !/^[a-f0-9]{24}$/i.test(id)) return null;
  return new ObjectId(id);
}

// Only persist the rider's inputs. Never retain generated advice, locations or media.
function baseline(input) {
  const { sport, goal, skills, availability } = input || {};
  if (
    !sports.includes(sport) ||
    !Array.isArray(skills) ||
    !skills.length ||
    skills.length > 10 ||
    !Array.isArray(availability) ||
    !availability.length
  )
    throw new TypeError('Invalid baseline');
  const plan = buildCoachPlan({
    sport,
    goal,
    skills,
    availability,
    events: [],
    startDate: new Date().toISOString().slice(0, 10),
  });
  return {
    sport,
    goal: plan.goal,
    availability: plan.availability,
    skills: plan.assessment.skills.map(({ name, landed, attempts }) => ({
      name,
      landed,
      attempts,
    })),
  };
}

async function recall(db, id) {
  const _id = owner(id);
  if (!_id) return null;
  const row = await db.collection('coach_baselines').findOne({ _id }, { maxTimeMS: 1000 });
  return row ? { ...baseline(row), savedAt: row.savedAt } : null;
}

module.exports = { owner, baseline, recall };
