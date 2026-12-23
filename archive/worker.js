// Dedicated to one user's fleet. No public catalog, cookies or CORS.
const reply = (data, status = 200) => Response.json(data, {
  status, headers: { "Cache-Control": "no-store" },
});
const valid = s => typeof s === "string" && s.length > 0 && s.length <= 512 && !/[\x00-\x1f]/.test(s);
const repoName = s => valid(s) && /^[\w.-]+\/[\w.-]+$/.test(s);
const number = n => Number.isSafeInteger(n) && n >= 0;

export default {
  async fetch(request, { DB, ARCHIVE_TOKEN }) {
    const bytes = new TextEncoder();
    const got = bytes.encode(request.headers.get("authorization") || "");
    const expected = bytes.encode("Bearer " + ARCHIVE_TOKEN);
    if (!ARCHIVE_TOKEN || ARCHIVE_TOKEN.length < 32 || got.length !== expected.length ||
        !crypto.subtle.timingSafeEqual(got, expected)) return reply({ error: "unauthorized" }, 401);
    if (request.method !== "POST") return reply({}, 405);
    const bad = () => reply({ error: "invalid request" }, 400);
    const len = request.headers.get("content-length");
    if (len !== null && (!/^\d+$/.test(len) || Number(len) > 1000000)) return bad();
    const raw = await request.text();
    if (raw.length > 1000000) return bad();
    let data;
    try { data = JSON.parse(raw); } catch { return bad(); }
    if (!data || typeof data !== "object") return bad();
    const { env, thread, box, seq, rows, meta, pin, cursor = "", query = "" } = data;
    const sql = (statement, ...args) => DB.prepare(statement).bind(...args);
    const path = new URL(request.url).pathname;
    if (path === "/search") {
      if (env ? !valid(env) || !valid(thread) : !valid(box) || !valid(query)) return bad();
      const { results } = await sql(`SELECT t.env,coalesce(s.box,json_extract(t.meta,'$.box'),'') AS box,
          t.thread,t.title,t.updated,t.meta,t.pins,
          coalesce(s.captured,'') AS captured,coalesce(s.reconciled,0) AS reconciled,
          CASE WHEN s.seq IS NULL THEN 1 ELSE t.seq > s.seq END AS pending
        FROM threads t LEFT JOIN sources s ON t.env=s.env
        WHERE (${env ? "t.env=? AND t.thread=?"
          : "coalesce(s.box,json_extract(t.meta,'$.box'))=? AND (t.thread=? OR instr(lower(t.title),lower(?))>0)"})
        ORDER BY t.updated DESC LIMIT 21`, ...(env ? [env, thread] : [box, query, query])).all();
      return reply({ matches: results.slice(0,20).map(r => ({
        ...r, meta: JSON.parse(r.meta), pins: JSON.parse(r.pins),
      })), more: results.length > 20 });
    }
    if (!valid(env)) return bad();
    if (path === "/state") return reply(await sql("SELECT * FROM sources WHERE env=?", env).first());
    if (path === "/ack") {
      if (!number(seq) || !valid(box) || !number(data.previous)) return bad();
      const result = await sql(`INSERT INTO sources VALUES (?,?,?,datetime('now'),?)
        ON CONFLICT(env) DO UPDATE SET box=excluded.box,seq=excluded.seq,captured=excluded.captured,
          reconciled=max(sources.reconciled,excluded.reconciled)
        WHERE sources.seq=? AND excluded.seq>=sources.seq`,
        env,box,seq,Number(!!data.reconciled),data.previous).run();
      return result.meta.changes ? reply({ seq }) : reply({},409);
    }
    if (!valid(thread)) return bad();
    if (path === "/page") {
      const { reverse = false, limit = 3 } = data;
      if (typeof cursor !== "string" || cursor.length > 1024 || typeof query !== "string" ||
          query.length > 256 || !number(limit) || !limit || limit > 8) return bad();
      const { results } = await sql(`SELECT id,part,pos,body FROM items WHERE env=? AND thread=?
        AND pos ${reverse ? "<" : ">"} ? AND instr(lower(json_extract(body,'$.text')),lower(?))>0
        ORDER BY pos ${reverse ? "DESC" : "ASC"} LIMIT ?`,
        env,thread,cursor || (reverse ? "~" : ""),query,limit+1).all();
      const page = results.slice(0,limit);
      return reply({ items: page.map(r => ({ ...JSON.parse(r.body), pos:r.pos, id:r.id, part:r.part })),
        next: results.length > limit ? page.at(-1).pos : null });
    }
    if (path !== "/write" || !number(seq) || !valid(meta?.title) || !valid(meta.updated) ||
        !Array.isArray(rows) || rows.length > 40 || (pin && !repoName(pin.repo))) return bad();
    // Check inside the batch, including deletes and inserts with no conflicting row.
    // The thread can be ahead of the source cursor while a sync is still in flight.
    const current = `NOT EXISTS (SELECT 1 FROM sources WHERE env=? AND seq>?)
      AND NOT EXISTS (SELECT 1 FROM threads WHERE env=? AND thread=? AND seq>?)`;
    const guard = [env,seq,env,thread,seq];
    const writes = [sql(`INSERT INTO threads SELECT ?,?,?,?,?,?,? WHERE ${current}
      ON CONFLICT(env,thread) DO UPDATE SET title=excluded.title,updated=excluded.updated,
        meta=excluded.meta,seq=excluded.seq,
        pins=CASE WHEN ? IS NULL THEN threads.pins ELSE json_set(threads.pins,?,json(?)) END`,env,thread,meta.title,meta.updated,
      JSON.stringify(meta),JSON.stringify(pin ? { [pin.repo]: pin } : {}),seq,...guard,
      pin?.repo ?? null,'$."' + pin?.repo + '"',JSON.stringify(pin ?? null))];
    for (const row of rows) {
      if (!row) return bad();
      const { id, part, ordinal, body } = row;
      if (!valid(id) || !number(part) || !number(ordinal) || !number(body?.parts) ||
          part >= body.parts || typeof body.text !== "string" || body.text.length > 8192) return bad();
      const tie = body.status === "unpaired" ? body.at : "";
      const pos = [String(ordinal).padStart(16,"0"),tie,id,String(part).padStart(10,"0")].join("/");
      if (!part) writes.push(sql(`DELETE FROM items WHERE env=? AND thread=? AND id=?
        AND part>=? AND seq<=? AND ${current}`,env,thread,id,body.parts,seq,...guard));
      writes.push(sql(`INSERT INTO items SELECT ?,?,?,?,?,?,? WHERE ${current}
        ON CONFLICT(env,thread,id,part) DO UPDATE SET pos=excluded.pos,body=excluded.body,seq=excluded.seq
        WHERE excluded.seq>items.seq OR
          (excluded.seq=items.seq AND (excluded.body<>items.body OR excluded.pos<>items.pos))`,
        env,thread,id,part,pos,JSON.stringify(body),seq,...guard));
    }
    const [accepted] = await DB.batch(writes);
    if (!accepted.meta.changes) return reply({ error: "stale sequence" },409);
    return reply({ written: rows.length });
  },
};
