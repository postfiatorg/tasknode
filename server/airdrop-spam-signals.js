// Facts for the airdrop spam check, computed in code so the model doesn't count.
// "Build PR404 Offline QA CLI" and "Build PR7 Offline Tool" both become "build pr# offline".
export function titlePattern(title) {
  let out = "";
  for (const char of String(title).toLowerCase()) {
    if (char >= "0" && char <= "9") out += out.endsWith("#") ? "" : "#";
    else if (char === "#") continue;
    else out += char.toLowerCase() !== char.toUpperCase() ? char : " ";
  }
  return out.split(" ").filter(Boolean).slice(0, 3).join(" ");
}

export function spamSignals(rows) {
  const times = rows.map(row => new Date(row.at).getTime()).sort((a, b) => a - b);
  const gaps = times.slice(1).map((time, index) => (time - times[index]) / 60000).sort((a, b) => a - b);
  const count = key => rows.reduce((all, row) => all.set(key(row), (all.get(key(row)) || 0) + 1), new Map());
  const days = count(row => new Date(row.at).toISOString().slice(0, 10));
  const hours = count(row => new Date(row.at).toISOString().slice(0, 13));
  const [pattern = "", repeats = 0] = [...count(row => titlePattern(row.title))].sort((a, b) => b[1] - a[1])[0] || [];
  const share = n => rows.length ? Math.round(100 * n / rows.length) : 0;
  return {
    submissions_7d: rows.length,
    busiest_day: Math.max(0, ...days.values()),
    busiest_hour: Math.max(0, ...hours.values()),
    active_hours: hours.size,
    median_minutes_between: gaps.length ? Math.round(gaps[Math.floor(gaps.length / 2)] * 10) / 10 : null,
    most_common_title_start: pattern,
    most_common_title_share_pct: share(repeats),
    tasks_linking_a_review_or_comment_pct: share(rows.filter(row => row.review).length),
    tasks_linking_a_commit_pct: share(rows.filter(row => row.commit).length),
    tasks_mentioning_a_pull_request_pct: share(rows.filter(row => row.pull).length),
    tasks_requested_by_the_network_pct: share(rows.filter(row => row.kind === "network").length),
  };
}

export const spread = (rows, n) => rows.length <= n ? rows : Array.from({ length: n }, (_, i) => rows[Math.floor(i * rows.length / n)]);
