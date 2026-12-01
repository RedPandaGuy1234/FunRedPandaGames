import {
  getUser,
  getCookie,
  safeEqual,
  sha256Hex,
  toHex,
  createSession,
  sessionCookie,
} from "../../_lib/auth.js";
import { beginTwoFactor, b64uEncode } from "../../_lib/webauthn.js";

const encoder = new TextEncoder();
const PENDING_SECONDS = 600;

function clearStateCookie() {
  return "gh_oauth=; Path=/api/github; HttpOnly; Secure; SameSite=Lax; Max-Age=0";
}

function redirect(path, cookies) {
  const headers = new Headers({ Location: path, "Cache-Control": "no-store" });
  for (const cookie of cookies) headers.append("Set-Cookie", cookie);
  return new Response(null, { status: 302, headers });
}

function fail(message) {
  return redirect(
    "/account.html#github_error=" + encodeURIComponent(message),
    [clearStateCookie()]
  );
}

function suggestUsername(login) {
  return login.replace(/[^A-Za-z0-9_]/g, "").slice(0, 20);
}

async function fetchProfile(env, origin, code) {
  const tokenResponse = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": "FunRedPandaGames",
    },
    body: JSON.stringify({
      client_id: env.GITHUB_CLIENT_ID,
      client_secret: env.GITHUB_CLIENT_SECRET,
      code,
      redirect_uri: origin + "/api/github/callback",
    }),
  });
  const tokenData = await tokenResponse.json();
  if (!tokenData || typeof tokenData.access_token !== "string") return null;

  const userResponse = await fetch("https://api.github.com/user", {
    headers: {
      Authorization: "Bearer " + tokenData.access_token,
      Accept: "application/vnd.github+json",
      "User-Agent": "FunRedPandaGames",
    },
  });
  if (!userResponse.ok) return null;
  const user = await userResponse.json();
  if (!user || !Number.isInteger(user.id) || typeof user.login !== "string") {
    return null;
  }
  return { id: String(user.id), login: user.login.slice(0, 39) };
}

export async function onRequestGet({ request, env }) {
  if (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET) {
    return fail("GitHub sign-in is not set up yet.");
  }

  const url = new URL(request.url);
  if (url.searchParams.get("error")) return fail("GitHub sign-in was cancelled.");

  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const saved = getCookie(request, "gh_oauth");
  if (!code || !state || !saved) {
    return fail("GitHub sign-in expired. Please try again.");
  }

  const [savedState, mode] = saved.split(".");
  if (
    !savedState ||
    !safeEqual(state, savedState) ||
    (mode !== "signin" && mode !== "link")
  ) {
    return fail("GitHub sign-in expired. Please try again.");
  }

  let profile;
  try {
    profile = await fetchProfile(env, url.origin, code);
  } catch {
    return fail("Could not reach GitHub. Please try again.");
  }
  if (!profile) return fail("GitHub sign-in failed. Please try again.");

  const now = Math.floor(Date.now() / 1000);

  if (mode === "link") {
    const current = await getUser(request, env.DB);
    if (!current) return fail("Log in to link a GitHub account.");

    const owner = await env.DB.prepare(
      "SELECT user_id FROM github_accounts WHERE github_id = ?"
    )
      .bind(profile.id)
      .first();
    if (owner && owner.user_id !== current.id) {
      return fail("That GitHub account is already linked to another account.");
    }

    const mine = await env.DB.prepare(
      "SELECT github_id FROM github_accounts WHERE user_id = ?"
    )
      .bind(current.id)
      .first();
    if (mine) {
      if (mine.github_id === profile.id) {
        return redirect("/account.html#github=linked", [clearStateCookie()]);
      }
      return fail("Your account is already linked to a different GitHub account.");
    }

    try {
      await env.DB.prepare(
        "INSERT INTO github_accounts (user_id, github_id, login, created_at) VALUES (?, ?, ?, ?)"
      )
        .bind(current.id, profile.id, profile.login, now)
        .run();
    } catch {
      return fail("Could not link that GitHub account.");
    }
    return redirect("/account.html#github=linked", [clearStateCookie()]);
  }

  const linked = await env.DB.prepare(
    "SELECT users.id AS id FROM github_accounts JOIN users ON users.id = github_accounts.user_id WHERE github_accounts.github_id = ?"
  )
    .bind(profile.id)
    .first();

  if (linked) {
    const second = await beginTwoFactor(env.DB, request, linked.id);
    if (second) {
      return redirect(
        "/account.html#twofa=" +
          b64uEncode(encoder.encode(JSON.stringify(second))),
        [clearStateCookie()]
      );
    }
    const token = await createSession(env.DB, linked.id);
    return redirect("/account.html", [clearStateCookie(), sessionCookie(token)]);
  }

  const ticket = toHex(crypto.getRandomValues(new Uint8Array(24)));
  await env.DB.batch([
    env.DB.prepare("DELETE FROM github_pending WHERE expires_at < ?").bind(now),
    env.DB.prepare(
      "INSERT INTO github_pending (ticket_hash, github_id, login, expires_at) VALUES (?, ?, ?, ?)"
    ).bind(await sha256Hex(ticket), profile.id, profile.login, now + PENDING_SECONDS),
  ]);

  return redirect(
    "/account.html#github_new=" +
      ticket +
      "&suggest=" +
      encodeURIComponent(suggestUsername(profile.login)),
    [clearStateCookie()]
  );
}
