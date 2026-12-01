import {
  json,
  sameOrigin,
  readBody,
  newSalt,
  hashPassword,
  sha256Hex,
  toHex,
  validateUsername,
  createSession,
  sessionCookie,
} from "../../_lib/auth.js";
import { isAllowed } from "../../_lib/moderation.js";

export async function onRequestPost({ request, env }) {
  if (!sameOrigin(request)) return json({ error: "Forbidden." }, 403);

  const body = await readBody(request);
  if (body === null) return json({ error: "Invalid request." }, 400);

  const ticket = typeof body.ticket === "string" ? body.ticket : "";
  if (!/^[a-f0-9]{48}$/.test(ticket)) {
    return json({ error: "GitHub sign-in expired. Please try again." }, 400);
  }

  const ticketHash = await sha256Hex(ticket);
  const now = Math.floor(Date.now() / 1000);

  const pending = await env.DB.prepare(
    "SELECT github_id, login FROM github_pending WHERE ticket_hash = ? AND expires_at > ?"
  )
    .bind(ticketHash, now)
    .first();
  if (!pending) {
    return json({ error: "GitHub sign-in expired. Please try again." }, 400);
  }

  const username = typeof body.username === "string" ? body.username.trim() : "";
  const usernameError = validateUsername(username);
  if (usernameError) return json({ error: usernameError }, 400);

  if (!(await isAllowed(env, username))) {
    return json({ error: "That username is not allowed. Please choose another." }, 400);
  }

  const existing = await env.DB.prepare(
    "SELECT id FROM users WHERE username_lower = ?"
  )
    .bind(username.toLowerCase())
    .first();
  if (existing) return json({ error: "That username is already taken." }, 409);

  const salt = newSalt();
  const unusablePassword = toHex(crypto.getRandomValues(new Uint8Array(32)));
  const passwordHash = await hashPassword(unusablePassword, salt);

  let userId;
  try {
    const result = await env.DB.prepare(
      "INSERT INTO users (username, username_lower, password_hash, salt, created_at) VALUES (?, ?, ?, ?, ?)"
    )
      .bind(username, username.toLowerCase(), passwordHash, salt, now)
      .run();
    userId = result.meta.last_row_id;
  } catch {
    return json({ error: "That username is already taken." }, 409);
  }

  try {
    await env.DB.prepare(
      "INSERT INTO github_accounts (user_id, github_id, login, created_at) VALUES (?, ?, ?, ?)"
    )
      .bind(userId, pending.github_id, pending.login, now)
      .run();
  } catch {
    await env.DB.prepare("DELETE FROM users WHERE id = ?").bind(userId).run();
    return json({ error: "That GitHub account is already linked to an account." }, 409);
  }

  await env.DB.prepare("DELETE FROM github_pending WHERE ticket_hash = ?")
    .bind(ticketHash)
    .run();

  const token = await createSession(env.DB, userId);
  return json({ username }, 200, { "Set-Cookie": sessionCookie(token) });
}
