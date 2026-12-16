/**
 * The elevation profile drawn behind a power, pace or heart-rate chart: shown whenever the recording has altitude,
 * and scaled so the profile fills most of the chart's height. Flat routes get a minimum span, so a few feet of GPS
 * wobble stay a nearly flat line instead of looking like hills.
 */
const MIN_SPAN_FT = 60;

export function elevationProfile(elevationsFt: (number | undefined)[]): { show: boolean; domain: [number, number] } {
  const vals = elevationsFt.filter((v): v is number => v !== undefined && Number.isFinite(v));
  if (vals.length < 10) return { show: false, domain: [0, 1] };
  const low = vals.reduce((m, v) => (v < m ? v : m), Infinity);
  const high = vals.reduce((m, v) => (v > m ? v : m), -Infinity);
  const span = Math.max(high - low, MIN_SPAN_FT);
  // A little room below the lowest point and a gap above the highest, so the lines on top stay readable
  return { show: true, domain: [Math.floor(low - span * 0.05), Math.ceil(low + span * 1.25)] };
}
