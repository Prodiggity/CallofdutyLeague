import { Hono } from "hono";
import type { Context } from "hono";
import { requireUser } from "./auth";
import type { AppEnv } from "./types";
import { fail } from "./util";

// Profile pictures and team logos. The browser shrinks pictures to 256x256 before uploading,
// so they're small enough to keep in the database (no extra storage service to set up).
export const images = new Hono<AppEnv>();

const MAX_BYTES = 300 * 1024;

/** Works out the image type from its first bytes, so only real PNG, JPEG or WebP files are accepted. */
function sniff(b: Uint8Array): string | null {
  if (b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length > 12 && String.fromCharCode(...b.slice(0, 4)) === "RIFF" && String.fromCharCode(...b.slice(8, 12)) === "WEBP")
    return "image/webp";
  return null;
}

function toBase64(bytes: Uint8Array) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

async function readImage(c: Context<AppEnv>) {
  const buf = new Uint8Array(await c.req.arrayBuffer());
  if (!buf.length) return { error: "Choose a picture to upload." };
  if (buf.length > MAX_BYTES) return { error: "That picture is too large. Try a smaller one." };
  const type = sniff(buf);
  if (!type) return { error: "Pictures must be PNG, JPEG or WebP." };
  return { type, data: toBase64(buf) };
}

async function saveImage(c: Context<AppEnv>, kind: "user" | "team", refId: number) {
  const img = await readImage(c);
  if ("error" in img) return fail(c, 400, img.error!);
  const db = c.env.DB;
  const now = Date.now();
  await db.batch([
    db
      .prepare(
        `INSERT INTO images (kind, ref_id, content_type, data, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (kind, ref_id) DO UPDATE SET content_type = excluded.content_type, data = excluded.data, updated_at = excluded.updated_at`,
      )
      .bind(kind, refId, img.type, img.data, now),
    kind === "user"
      ? db.prepare("UPDATE users SET avatar_at = ? WHERE id = ?").bind(now, refId)
      : db.prepare("UPDATE teams SET logo_at = ? WHERE id = ?").bind(now, refId),
  ]);
  return c.json({ ok: true, updated_at: now });
}

async function removeImage(c: Context<AppEnv>, kind: "user" | "team", refId: number) {
  const db = c.env.DB;
  await db.batch([
    db.prepare("DELETE FROM images WHERE kind = ? AND ref_id = ?").bind(kind, refId),
    kind === "user"
      ? db.prepare("UPDATE users SET avatar_at = NULL WHERE id = ?").bind(refId)
      : db.prepare("UPDATE teams SET logo_at = NULL WHERE id = ?").bind(refId),
  ]);
  return c.json({ ok: true });
}

// ---- Anyone can view pictures ----
images.get("/images/:kind{user|team}/:id", async (c) => {
  const id = Number(c.req.param("id"));
  const row = Number.isInteger(id)
    ? await c.env.DB.prepare("SELECT content_type, data FROM images WHERE kind = ? AND ref_id = ?")
        .bind(c.req.param("kind"), id)
        .first<{ content_type: string; data: string }>()
    : null;
  if (!row) return c.body(null, 404);
  const bytes = Uint8Array.from(atob(row.data), (ch) => ch.charCodeAt(0));
  return c.body(bytes, 200, {
    "Content-Type": row.content_type,
    // Links include ?v=<last change>, so a long cache is safe.
    "Cache-Control": "public, max-age=86400",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'",
  });
});

// ---- Your own profile picture ----
images.put("/me/avatar", requireUser, (c) => saveImage(c, "user", c.get("user")!.id));
images.delete("/me/avatar", requireUser, (c) => removeImage(c, "user", c.get("user")!.id));

// ---- Team logo (team owner only) ----
async function ownerTeamId(c: Context<AppEnv>) {
  const id = Number(c.req.param("id"));
  const team = Number.isInteger(id)
    ? await c.env.DB.prepare("SELECT id, owner_id FROM teams WHERE id = ? AND solo_user_id IS NULL").bind(id).first<{ id: number; owner_id: number }>()
    : null;
  if (!team) return fail(c, 404, "Team not found.");
  if (team.owner_id !== c.get("user")!.id) return fail(c, 403, "Only the team owner can change the logo.");
  return team.id;
}
images.put("/teams/:id/logo", requireUser, async (c) => {
  const id = await ownerTeamId(c);
  return typeof id === "number" ? saveImage(c, "team", id) : id;
});
images.delete("/teams/:id/logo", requireUser, async (c) => {
  const id = await ownerTeamId(c);
  return typeof id === "number" ? removeImage(c, "team", id) : id;
});
