function signupTouch(value) {
  const source = { origin: 'server' };
  const text = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
  const sessionId = text(value?.sessionId, 128);
  const path = text(value?.landing_path, 240).split(/[?#]/)[0];
  if (/^\/(?!\/)[a-zA-Z0-9/_%-]*$/.test(path)) source.landing_path = path;
  try {
    const ref = new URL(value?.initial_referrer);
    if (/^https?:$/.test(ref.protocol)) source.initial_referrer = ref.origin;
  } catch {}
  for (const key of ['utm_source', 'utm_medium', 'utm_campaign']) {
    const tag = text(value?.[key], 100);
    if (/^[a-zA-Z0-9 _.-]+$/.test(tag)) source[key] = tag;
  }
  return {
    source,
    sessionId: /^[a-zA-Z0-9-]{8,128}$/.test(sessionId) ? sessionId : null,
    referrer: source.initial_referrer,
  };
}

module.exports = { signupTouch };
