// Each drill has an entry, a movement cue and an observable finish.
const basics = {
  skateboarding: [
    'Roll on smooth flat ground with your front foot over the bolts.',
    'Bend both knees and keep your shoulders parallel to the deck.',
    'Roll straight past a chalk mark without a foot touching down.',
  ],
  snowboarding: [
    'On a gentle groomer, traverse with soft ankles and hips between the bindings.',
    'Release the old edge gradually before tipping onto the new edge.',
    'Finish across the slope at a speed you can stop from on either edge.',
  ],
  skiing: [
    'On an easy run, feel both shins against the boot tongues.',
    'Release both edges together and build pressure on the new outside ski.',
    'Finish two round turns with parallel skis and even speed.',
  ],
  bmx: [
    'Coast on flat ground with level pedals and one finger covering the brake if fitted.',
    'Load the pedals evenly and relax your elbows so the bars stay quiet.',
    'Track both tires down a straight line without a correction pedal stroke.',
  ],
  surfing: [
    'In small whitewater, trim the board so the nose stays just clear while paddling.',
    'Plant your hands by your ribs and bring your feet under your hips in one pop-up.',
    'Look along your line and ride out low with both feet over the stringer.',
  ],
  wakeboarding: [
    'Outside the wake, glide with soft knees and the handle low by your lead hip.',
    'Build gentle heel-edge pressure without pulling the handle to your chest.',
    'Ease back to a flat board and hold a steady line with tension in the rope.',
  ],
  scooter: [
    'Coast on flat ground with both feet on the deck and bars square.',
    'Compress through the knees while keeping the bars over the front wheel.',
    'Roll out with both wheels in line and both feet centered on the deck.',
  ],
  longboarding: [
    'On level pavement, balance over the front truck with your back foot hovering.',
    'Brush the sole of your back foot along the ground to footbrake gradually.',
    'Stop at a chalk line without the longboard turning away from you.',
  ],
  'inline skating': [
    'Glide on smooth pavement with staggered skates and knees over toes.',
    'Shift your hips over one skate while keeping its wheels upright.',
    'Hold a straight glide for two counts on each foot before returning to two skates.',
  ],
  mtb: [
    'Coast on a flat trail with level pedals and index fingers covering the brakes.',
    'Keep your feet heavy and hands light while the bike moves under your hips.',
    'Feather both brakes to stop at a marker without either tire skidding.',
  ],
};

const ollie = [
  'Roll slowly on flat ground, front foot just behind the front bolts, back foot on the tail.',
  'Jump, snap the tail with your back ankle and lift the back knee as your front foot guides the nose forward.',
  'Level the deck under your hips and land over both sets of bolts. Check that all four wheels touch together.',
];
const kickflip = [
  'Start with a straight rolling ollie. Set your front foot slightly angled behind the front bolts.',
  'Pop straight up, then flick through the heel-side corner of the nose with your front toes, not down.',
  'Watch for grip tape, catch the deck with your back foot and bring both feet down over the bolts.',
];
const snowOllie = [
  'Glide flat on easy snow with knees flexed and weight between the bindings.',
  'Shift toward the tail, lift the nose and spring off the back leg as the tail rebounds.',
  'Draw the rear knee up to level the board, then absorb a flat landing with both knees.',
];

function slide(front) {
  return [
    'Rehearse a flat-base 50-50 on a low, wide ride-on box. Stay with straight passes until the exit is reliable.',
    front
      ? 'For a front board, rehearse on snow first: turn the nose backside so your back leads, spotting the exit over your lead shoulder.'
      : 'For a boardslide, rehearse on snow first: turn the nose frontside so your chest faces the exit.',
    'On the box keep the base flat, hips over the midpoint between bindings. Unwind to point the nose down the runout before riding away.',
  ];
}

const frontBoard = slide(true);
const boardslide = slide(false);

function technique(sport, name) {
  const key = sport.toLowerCase();
  if (key === 'skateboarding') {
    if (/\bkick[ -]?flips?\b/i.test(name)) return kickflip;
    if (/\bollies?\b/i.test(name)) return ollie;
  }
  if (key === 'snowboarding') {
    if (/\b(front(?:side)?|fs)[ -]?boards?(?:[ -]?slides?)?\b/i.test(name)) return frontBoard;
    if (/\bboard[ -]?slides?\b/i.test(name)) return boardslide;
    if (/\bollies?\b/i.test(name)) return snowOllie;
  }
  if (key === 'rollerblading') return basics['inline skating'];
  return Object.hasOwn(basics, key)
    ? basics[key]
    : ['Choose a familiar setup.', 'Isolate one movement.', 'Check for a controlled finish.'];
}

const progression = {
  'insufficient-data': [
    'Start a baseline with one comfortable setup.',
    'Repeat the same setup and note the first point of difficulty.',
    'Keep conditions steady. Build toward 10 logged attempts across sessions.',
  ],
  developing: [
    'Simplify the entry and record a baseline.',
    'Rehearse just the difficult part slowly before linking it.',
    'Simplify again if control slips. Link the entry and finish only when steady.',
  ],
  building: [
    'Record a baseline at a comfortable pace.',
    'Keep the setup fixed and count controlled finishes after a break.',
    'Keep the approach fixed. Compare a set with the cue to one without it.',
  ],
  consistent: [
    'Record a baseline and note your longest clean streak.',
    'Reset between attempts and try to reproduce the streak.',
    'Alternate the baseline with a slightly different starting point. Score each separately.',
  ],
};

function checkpoint(cues, phase) {
  if (cues === ollie)
    return [
      'Mark where the tail pops and where the wheels land.',
      'If the tail hangs low, lift the back knee sooner rather than stomping harder.',
      'Use a chalk line to check whether the deck turns as you jump.',
      'Count straight, four-wheel landings from the original pop mark.',
    ][phase];
  if (cues === kickflip)
    return [
      'Note whether the deck stays underneath you or shoots ahead.',
      'If the deck half-flips, check whether your toes leave through the nose corner.',
      'Track full rotations separately from two-foot catches.',
      'Count catches over the bolts at the original rolling speed.',
    ][phase];
  if (cues === boardslide || cues === frontBoard)
    return [
      'Check for a centered, flat glide on the straight pass.',
      'Use a line in the snow to rehearse turning the board under quiet shoulders.',
      'Only slide on the box once straight passes and the on-snow pivot feel controlled.',
      'Count flat, centered passes with a straight ride-away on the original line.',
    ][phase];
  return '';
}

function measure(goal) {
  if (/\b(consisten\w*|streak\w*|in a row)\b/i.test(goal))
    return 'Track your longest clean streak.';
  if (/\b(first|learn|unlock)\b/i.test(goal))
    return 'Note the last part you can repeat before the first miss.';
  if (/\b(clean\w*|control\w*|landing\w*)\b/i.test(goal))
    return 'Count clean finishes separately from saves.';
  return 'Keep warm-ups separate.';
}

function sessionDetails({ sport, goal, skill, guide, prerequisite, week, visits, review }) {
  const cues = technique(sport, skill?.name ?? goal);
  const level = skill?.consistency ?? 'insufficient-data';
  const cue = typeof guide?.cue === 'string' ? guide.cue.trim() : '';
  if (review) {
    return {
      type: 'review',
      minutes: 10,
      steps: [
        'Rest today. Look back at the last set or clip.',
        `What changed since your baseline? Check this cue: ${cue || cues[visits % cues.length]}`,
        week === 3
          ? 'Choose a focus for the next block.'
          : 'Write down one adjustment for next time.',
      ],
    };
  }
  const phase = !visits ? 0 : week;
  const instruction =
    phase === 3
      ? 'Repeat the baseline setup and compare equal sets of attempts.'
      : progression[level][phase];
  const gate = prerequisite
    ? `First check ${prerequisite.name}. If fewer than 8 of the last 10 are controlled or the sample is short, practice that foundation instead.`
    : '';
  const reps =
    level === 'developing' || level === 'insufficient-data'
      ? 'Try up to three at a time with a rest.'
      : 'Try up to two sets of five with a break.';
  return {
    type: 'practice',
    minutes: 30,
    steps: [
      ['Warm up gently. Stop if tired or in pain.', gate, cues[0]].filter(Boolean).join(' '),
      [instruction, cue, cues[1], checkpoint(cues, phase)].filter(Boolean).join(' '),
      `${cues[2]} ${reps} Log makes and attempts for the skill actually tried. ${measure(goal)}`,
    ],
  };
}

module.exports = { sessionDetails };
