const assert = require('node:assert/strict');
const test = require('node:test');
const { regionFilter } = require('../services/eventRegion');

function matches(input, region, country) {
  const filter = regionFilter(input);
  if (!filter['venue.region'].test(region)) return false;
  const allowed = filter['venue.country']?.$in;
  return !allowed || allowed.some((item) => (item === null ? country == null : item.test(country)));
}

test('US codes and full names match in both directions, including countryless events', () => {
  assert(matches(' ca ', 'California', 'United States'));
  assert(matches('California', 'ca', 'USA'));
  assert(matches('CA', 'CALIFORNIA'));
  assert(matches('California', 'CA', null));
  assert(matches('NY', 'New York', 'us'));
  assert(matches('florida', 'FL', ''));
  assert(!matches('CA', 'Canada'));
  assert(!matches('VA', 'West Virginia', 'US'));
});

test('Canadian provinces and territories accept postal codes and full names', () => {
  assert(matches('bc', 'British Columbia', 'Canada'));
  assert(matches('Ontario', 'on', 'CA'));
  assert(matches('Québec', 'QC', 'CAN'));
  assert(matches('qc', 'QUEBEC'));
  assert(matches('NT', 'Northwest Territories', 'canada'));
  assert(!matches('ON', 'London', 'Canada'));
});

test('known codes are scoped to their country when supplied', () => {
  assert(!matches('CA', 'CA', 'Canada'));
  assert(!matches('Washington', 'WA', 'Australia'));
  assert(!matches('WA', 'Western Australia', 'Australia'));
  assert(!matches('BC', 'BC', 'Mexico'));
  assert(!matches('Ontario', 'ON', 'United States'));
  assert(!matches('OR', 'OR', 'US Virgin Islands'));
});

test('other regions are exact case-insensitive literals with no country constraint', () => {
  assert(matches(' A.B (North)+ ', 'a.b (north)+', 'France'));
  assert(!matches('A.B (North)+', 'AxB North', 'France'));
  assert(!matches('.*', 'California', 'US'));
  assert(!matches('York', 'New York', 'US'));
  assert.deepEqual(regionFilter('  '), {});
  assert.deepEqual(regionFilter(), {});
});
