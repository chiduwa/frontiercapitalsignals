// First step of signals-daily.yml: has today's daily job already reported, whole?
//
// Two things start that job, GitHub's schedule and the Worker's noon backstop,
// and either can come after the other. The workflow runs one at a time, so
// asking here, inside the run, settles it. Prints `run=true|false` for
// $GITHUB_OUTPUT. When the answer cannot be read the job runs: twice is
// harmless, not at all is not.
import { pathToFileURL } from 'node:url';
import { d1 } from './d1-client.mjs';

export async function dailyNeeded(env, { query = d1, force = false, nowMs = Date.now() } = {}) {
  if (force) return true;
  try {
    const row = (await query(env, "SELECT status, COALESCE(json_extract(detail_json, '$.started_at'), checked_at) AS started_at FROM data_health WHERE source = 'daily-refresh'"))[0];
    return row?.status === 'failed' || String(row?.started_at || '').slice(0, 10) !== new Date(nowMs).toISOString().slice(0, 10);
  } catch (e) {
    console.error('daily report could not be read, running:', e.message);
    return true;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, FCS_D1_DATABASE_ID, FORCE } = process.env;
  console.log(`started=${new Date().toISOString()}`); // the report carries it: a run that crosses midnight is yesterday's
  console.log(`run=${await dailyNeeded({ CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, FCS_D1_DATABASE_ID }, { force: FORCE === 'true' })}`);
}
