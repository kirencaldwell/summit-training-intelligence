const clock = (name: string, fallback: string): number => {
  const value = process.env[name] || fallback;
  const m = /^(\d{1,2}):(\d{2})$/.exec(value);
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) throw new Error(`${name} must look like 06:30, not "${value}".`);
  return Number(m[1]) * 60 + Number(m[2]);
};

export const config = {
  userId: process.env.SERVICE_USER_ID || '',
  /** Bearer token for POST /mcp; the MCP is off without it */
  mcpToken: process.env.MCP_TOKEN || '',
  claudeModel: process.env.CLAUDE_MODEL || '',
  webhookUrl: process.env.HA_WEBHOOK_URL || '',
  appUrl: process.env.APP_URL || 'https://summit-training-intelligence.vercel.app',
  /** When the first attempt of the day is made, minutes after local midnight */
  start: clock('MORNING_TIME', '06:30'),
  /** From now on, stop waiting for last night's sleep and say what is wrong */
  deadline: clock('MORNING_DEADLINE', '10:00'),
  /** The app's rule too: no morning changes from the afternoon on */
  cutoff: 14 * 60,
  retryMinutes: 15,
  /** Read, judge and notify, but change nothing in the plan and leave the day to the app */
  dryRun: /^(1|true|yes|on)$/i.test(process.env.DRY_RUN || ''),
  port: Number(process.env.PORT || 8787),
};
