function definition(description, fields) {
  return {
    description,
    writers: ['routes/riderSafety.js'],
    jsonSchema: {
      bsonType: 'object',
      required: Object.keys(fields),
      properties: Object.fromEntries(
        Object.entries(fields).map(([key, bsonType]) => [key, { bsonType }]),
      ),
    },
  };
}
module.exports = {
  billing_identities: {
    ...definition('Private RevenueCat account mapping', { alias: 'string' }),
    writers: ['services/mobileBilling.js'],
  },
  kaori_threads: {
    ...definition('Rider-owned coaching threads', { userId: 'string', turns: 'array' }),
    writers: ['routes/kaoriThreads.js'],
  },
  account_requests: definition('Verified-session account rights requests awaiting review', {
    userId: 'string',
    kind: 'string',
    status: 'string',
    requestedAt: 'date',
  }),
  rider_blocks: definition('Directional rider blocks enforced both ways for contact', {
    owner: 'string',
    target: 'string',
    createdAt: 'date',
  }),
  safety_reports: definition('Private rider reports for moderation', {
    reporter: 'string',
    kind: 'string',
    reference: 'string',
    reason: 'string',
    status: 'string',
    createdAt: 'date',
  }),
};
