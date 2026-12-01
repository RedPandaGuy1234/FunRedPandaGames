import { getUser, toHex } from "../../_lib/auth.js";

function errorRedirect(message) {
  return new Response(null, {
    status: 302,
    headers: {
      Location: "/account.html#github_error=" + encodeURIComponent(message),
      "Cache-Control": "no-store",
    },
  });
}

export async function onRequestGet({ request, env }) {
  if (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET) {
    return errorRedirect("GitHub sign-in is not set up yet.");
  }

  const url = new URL(request.url);
  const mode = url.searchParams.get("mode") === "link" ? "link" : "signin";

  if (mode === "link") {
    const user = await getUser(request, env.DB);
    if (!user) return errorRedirect("Log in to link a GitHub account.");
  }

  const state = toHex(crypto.getRandomValues(new Uint8Array(16)));

  const authorize = new URL("https://github.com/login/oauth/authorize");
  authorize.searchParams.set("client_id", env.GITHUB_CLIENT_ID);
  authorize.searchParams.set("redirect_uri", url.origin + "/api/github/callback");
  authorize.searchParams.set("state", state);
  authorize.searchParams.set("allow_signup", "true");

  return new Response(null, {
    status: 302,
    headers: {
      Location: authorize.toString(),
      "Cache-Control": "no-store",
      "Set-Cookie":
        "gh_oauth=" +
        state +
        "." +
        mode +
        "; Path=/api/github; HttpOnly; Secure; SameSite=Lax; Max-Age=600",
    },
  });
}
