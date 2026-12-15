export function searchEpg(db, query, { current } = {}) {
  const q = String(query || "").trim();
  if (q.length < 2) return [];
  const needle = `%${q.replace(/[%_]/g, "\\$&")}%`;
  return db
    .prepare(
      `
      SELECT epg_programs.*, channels.name AS channel_name, channels.logo AS channel_logo
      FROM epg_programs
      LEFT JOIN channels ON channels.id = epg_programs.channel_id
      WHERE (epg_programs.title LIKE ? ESCAPE '\\'
        OR epg_programs.subtitle LIKE ? ESCAPE '\\'
        OR epg_programs.description LIKE ? ESCAPE '\\'
        OR channels.name LIKE ? ESCAPE '\\')
        ${current === undefined ? "" : "AND epg_programs.end_at > ? AND epg_programs.end_at > epg_programs.start_at AND epg_programs.channel_id IN (SELECT id FROM channels)"}
      ORDER BY epg_programs.start_at
      LIMIT 40
    `,
    )
    .all(needle, needle, needle, needle, ...(current === undefined ? [] : [current]));
}
