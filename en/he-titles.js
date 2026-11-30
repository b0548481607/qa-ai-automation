/**
 * Hebrew names for test titles, shared by the run UI and the Hebrew report.
 * Add a [regex, (match) => 'שם בעברית'] pair for a test whose English title should show in Hebrew.
 */
const HE_TITLES = [
  [/^Recorded – .+ › (.+)$/, (m) => `בדיקה מוקלטת · ${m[1]}`],
];
function heTitle(t) {
  const clean = String(t || '').replace(/\s*@[\w-]+/g, '');
  for (const [re, f] of HE_TITLES) { const m = clean.match(re); if (m) return f(m); }
  return clean;
}

/** The Hebrew name of a test result: a recorded test is named by its goal (written in Hebrew), the others by heTitle. */
function heName(t) {
  return /^Recorded – /.test(t.title) && t.goal ? `בדיקה מוקלטת · ${t.goal}` : heTitle(t.title);
}
