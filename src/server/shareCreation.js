import crypto from "node:crypto";
import express from "express";
import { hashPassword } from "./crypto.js";
import { authenticateIntegrationKey, createShareScope } from "./discordPreview.js";

export function shareCreationRouter({ db, requireAuth, now, publicBaseUrl = "", cleanupShareArtifacts }) {
  const router = express.Router();
  const cleanSlug = slug => String(slug || "").trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  const requireKey = (req, res, next) => {
    res.set("Cache-Control", "no-store");
    if (!authenticateIntegrationKey(db, req.get("X-API-Key"), createShareScope)) return res.status(401).json({ error: "unauthorized" });
    const { programIds = [], channelId, startsAt, endsAt, mode = "range" } = req.body || {};
    if (!Array.isArray(programIds) || programIds.length > 500 || programIds.some(id => !Number.isSafeInteger(id) || id <= 0) || !["range", "programs"].includes(mode)) {
      return res.status(400).json({ error: "Invalid programme selection or share mode." });
    }
    if (programIds.length) {
      const ids = [...new Set(programIds)];
      const rows = db.prepare(`SELECT id, channel_id FROM epg_programs WHERE id IN (${ids.map(() => "?").join(",")})`).all(...ids);
      if (rows.length !== ids.length || rows.some(row => !db.prepare("SELECT id FROM channels WHERE id = ?").get(row.channel_id))) return res.status(400).json({ error: "Unknown programme or channel." });
    } else if (mode === "programs" || !Number.isSafeInteger(channelId) || !db.prepare("SELECT id FROM channels WHERE id = ?").get(channelId) || !Number.isSafeInteger(startsAt) || !Number.isSafeInteger(endsAt) || startsAt <= 0 || endsAt <= startsAt) {
      return res.status(400).json({ error: "Pick a channel and valid time range (Unix seconds)." });
    }
    next();
  };
  const createShare = (req, res) => {
    let {
      slug = "",
      title = "",
      mode = "range",
      programIds = [],
      channelId = 0,
      startsAt = 0,
      endsAt = 0,
      password = "",
      maxViewers = null,
    } = req.body || {};

    slug = cleanSlug(slug);
    if (!slug) slug = crypto.randomUUID();
    title = String(title).trim() || null;
    password = String(password).trim();
    const passwordHash = password ? hashPassword(password) : null;
    const viewerLimit = Number(maxViewers) > 0 ? Number(maxViewers) : null;

    const tx = db.transaction(() => {
      if (db.prepare("SELECT id FROM static_shares WHERE slug = ?").get(slug)) throw new Error("That link name is already used");
      const ids = Array.isArray(programIds) ? programIds.map(Number).filter(Boolean) : [];
      let selectedPrograms = [];
      if (ids.length) {
        const placeholders = ids.map(() => "?").join(",");
        selectedPrograms = db.prepare(`SELECT * FROM epg_programs WHERE id IN (${placeholders}) ORDER BY start_at`).all(...ids);
        if (!selectedPrograms.length) throw new Error("No programs selected");
        const channels = new Set(selectedPrograms.map((program) => program.channel_id));
        if (channels.size !== 1) throw new Error("Selected events must be on one channel");
        channelId = selectedPrograms[0].channel_id;
        startsAt = Math.min(...selectedPrograms.map((program) => program.start_at));
        endsAt = Math.max(...selectedPrograms.map((program) => program.end_at));
        mode = "programs";
        title ||= selectedPrograms.slice(0, 3).map((program) => program.title).join(" + ");
      }

      if (!Number(channelId) || !Number(startsAt) || !Number(endsAt) || Number(endsAt) <= Number(startsAt)) {
        throw new Error("Pick a channel and valid time range");
      }

      const result = db
        .prepare(
          `
          INSERT INTO share_links(slug, title, channel_id, mode, starts_at, ends_at, password_hash, max_viewers, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
        )
        .run(slug, title, Number(channelId), mode, Number(startsAt), Number(endsAt), passwordHash, viewerLimit, now());

      const insertItem = db.prepare("INSERT INTO share_link_items(share_id, program_id, position) VALUES (?, ?, ?)");
      selectedPrograms.forEach((program, index) => insertItem.run(result.lastInsertRowid, program.id, index));
      cleanupShareArtifacts("temporary", result.lastInsertRowid, false);
      return result.lastInsertRowid;
    });

    try {
      tx();
      const base = publicBaseUrl.replace(/\/$/, "");
      res.json({ slug, url: base ? `${base}/s/${slug}` : `/s/${slug}` });
    } catch (error) {
      const status = String(error.message).includes("UNIQUE") ? 409 : 400;
      res.status(status).json({ error: String(error.message).includes("UNIQUE") ? "That link name is already used" : error.message });
    }
  };
  router.post("/shares", (req, res, next) => req.get("X-API-Key") !== undefined ? requireKey(req, res, next) : requireAuth(req, res, next), createShare);
  router.post("/integrations/discord/shares", requireKey, createShare);
  return router;
}
