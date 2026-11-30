import { error, redirect } from "@sveltejs/kit";
import { gqlRequest, GqlTransportError } from "$lib/server/graphql";
import { clearSession } from "$lib/server/session";
import type { Cookies } from "@sveltejs/kit";

const ME = /* GraphQL */ `
  query ConsoleMe {
    me {
      id
      username
      name
      isRoot
      twoFactorEnabled
      permissions
    }
  }
`;

export interface Viewer {
  id: string;
  username: string;
  name: string;
  isRoot: boolean;
  twoFactorEnabled: boolean;
  permissions: string[];
}

interface MeData {
  me: Viewer | null;
}

// Auth guard for the console and Cast: the access-token cookie (already
// refreshed by hooks.server.ts when near expiry) must resolve to a real user,
// or we bounce to /login. An unreachable API is a 503, not a logout — the
// session survives the blip.
export async function loadViewer(cookies: Cookies, loginPath = "/login") {
  const token = cookies.get("access_token");
  if (!token) redirect(303, loginPath);

  let me: MeData["me"] = null;
  try {
    ({ me } = await gqlRequest<MeData>(ME, {}, token));
  } catch (e) {
    if (e instanceof GqlTransportError) {
      error(503, "The API is unreachable. Try again in a moment.");
    }
    me = null;
  }

  if (!me) {
    clearSession(cookies);
    redirect(303, loginPath);
  }

  return { user: me };
}
