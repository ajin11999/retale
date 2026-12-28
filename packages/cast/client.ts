import { Database } from "bun:sqlite";
import { mkdir, open, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export interface CastClient {
  origin: string;
  graphql<T>(query: string, variables?: Record<string, unknown>): Promise<T>;
  upload<T>(path: string, form: FormData): Promise<T>;
}

type Tokens = { accessToken: string; refreshToken: string; refreshExpiresAt: string };
const tokenFields = "accessToken refreshToken refreshExpiresAt";
const defaultOrigin = "https://localhost:8443";

export function apiOrigin(value = defaultOrigin): string {
  const url = new URL(value);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) ||
      url.username || url.password || url.search || url.hash || url.pathname !== "/") {
    throw new Error("Use the Retale API origin. HTTPS is required outside loopback.");
  }
  return url.origin;
}

async function apiRequest<T>(origin: string, path: string, request: RequestInit): Promise<T> {
  const response = await fetch(new URL(path, origin), {
    ...request, redirect: "error", signal: AbortSignal.timeout(10 * 60_000),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const message = data && typeof data === "object" && "error" in data ? data.error : null;
    throw new Error(typeof message === "string" ? message : `Retale returned HTTP ${response.status}.`);
  }
  if (!data || typeof data !== "object") throw new Error("Retale returned an invalid response.");
  return data as T;
}

async function graph<T>(origin: string, query: string, variables: Record<string, unknown>, token?: string) {
  const result = await apiRequest<{ data?: T; errors?: { message: string }[] }>(origin, "/graphql", {
    method: "POST",
    headers: { "content-type": "application/json", ...(token && { authorization: `Bearer ${token}` }) },
    body: JSON.stringify({ query, variables }),
  });
  if (result.errors?.length) throw new Error(result.errors.map((entry) => entry.message).join("\n"));
  if (result.data == null) throw new Error("Retale returned no GraphQL data.");
  return result.data;
}

function sessionDirectory() {
  const state = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  return join(state, "retale-cast");
}

async function lockSession<T>(directory: string, run: (db: Database) => Promise<T>): Promise<T> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (((await stat(directory)).mode & 0o077) !== 0) throw new Error("Cast session directory must be private (chmod 700).");
  const path = join(directory, "sessions.sqlite");
  const file = await open(path, "a", 0o600);
  try {
    if (((await file.stat()).mode & 0o077) !== 0) throw new Error("Cast session file must be private (chmod 600).");
  } finally { await file.close(); }
  const db = new Database(path);
  const start = Date.now();
  try {
    // SQLite releases this lock when a process exits. Serialize rotating the
    // refresh token across both clients, including the network round trip.
    for (;;) {
      try { db.exec("BEGIN IMMEDIATE"); break; }
      catch (error) {
        if ((error as { code?: string }).code !== "SQLITE_BUSY" || Date.now() - start > 35_000) throw error;
        await Bun.sleep(80);
      }
    }
    db.exec("CREATE TABLE IF NOT EXISTS session (origin TEXT PRIMARY KEY, tokens TEXT NOT NULL)");
    const value = await run(db);
    db.exec("COMMIT");
    return value;
  } finally { db.close(); }
}

function read(db: Database, origin: string): Tokens | null {
  const row = db.query<{ tokens: string }, [string]>("SELECT tokens FROM session WHERE origin=?").get(origin);
  return row ? JSON.parse(row.tokens) as Tokens : null;
}

function write(db: Database, origin: string, tokens: Tokens) {
  if (!tokens.accessToken || !tokens.refreshToken || !Number.isFinite(Date.parse(tokens.refreshExpiresAt))) {
    throw new Error("Retale returned an incomplete session.");
  }
  db.query("INSERT OR REPLACE INTO session(origin,tokens) VALUES(?,?)").run(origin, JSON.stringify(tokens));
}

function accessExpiry(jwt: string) {
  try {
    const claims = JSON.parse(Buffer.from(jwt.split(".")[1]!, "base64url").toString("utf8"));
    return Number(claims.exp) * 1000;
  } catch { return 0; }
}

export class RetaleClient implements CastClient {
  readonly origin: string;
  constructor(
    origin = apiOrigin(process.env.RETALE_CAST_API_URL),
    private readonly directory = sessionDirectory(),
    private readonly accessOverride = process.env.RETALE_CAST_ACCESS_TOKEN,
  ) {
    this.origin = apiOrigin(origin);
    if (this.accessOverride && !process.env.RETALE_CAST_API_URL) {
      throw new Error("Set RETALE_CAST_API_URL explicitly when supplying a Retale access token.");
    }
  }

  async login(username: string, password: string, secondFactor: () => Promise<string>) {
    if (this.accessOverride) throw new Error("Unset RETALE_CAST_ACCESS_TOKEN before interactive sign-in.");
    const { login } = await graph<{ login: { requiresTwoFactor: boolean; challengeToken: string | null; auth: Tokens | null } }>(
      this.origin,
      `mutation($u:String!,$p:String!){login(username:$u,password:$p){requiresTwoFactor challengeToken auth{${tokenFields}}}}`,
      { u: username, p: password },
    );
    let tokens = login.auth;
    if (login.requiresTwoFactor && login.challengeToken) {
      const data = await graph<{ loginTwoFactor: Tokens }>(this.origin,
        `mutation($t:String!,$c:String!){loginTwoFactor(challengeToken:$t,code:$c){${tokenFields}}}`,
        { t: login.challengeToken, c: await secondFactor() });
      tokens = data.loginTwoFactor;
    }
    if (!tokens) throw new Error("Retale did not issue a login session.");
    const issued = tokens;
    await lockSession(this.directory, async (db) => write(db, this.origin, issued));
  }

  async logout() {
    if (this.accessOverride) throw new Error("Unset RETALE_CAST_ACCESS_TOKEN to end the injected session in this process.");
    await lockSession(this.directory, async (db) => {
      const current = read(db, this.origin);
      if (current) {
        await graph(this.origin, "mutation($t:String!){logout(refreshToken:$t)}", { t: current.refreshToken });
        db.query("DELETE FROM session WHERE origin=?").run(this.origin);
      }
    });
  }

  private async access() {
    if (this.accessOverride) return this.accessOverride;
    return lockSession(this.directory, async (db) => {
      const tokens = read(db, this.origin);
      if (!tokens || Date.parse(tokens.refreshExpiresAt) <= Date.now()) {
        throw new Error(`Sign in to ${this.origin} using the Cast login command on your workstation.`);
      }
      if (accessExpiry(tokens.accessToken) > Date.now() + 60_000) return tokens.accessToken;
      const data = await graph<{ refreshToken: Tokens }>(this.origin,
        `mutation($t:String!){refreshToken(refreshToken:$t){${tokenFields}}}`, { t: tokens.refreshToken });
      write(db, this.origin, data.refreshToken);
      return data.refreshToken.accessToken;
    });
  }

  async graphql<T>(query: string, variables: Record<string, unknown> = {}) {
    return graph<T>(this.origin, query, variables, await this.access());
  }

  async upload<T>(path: string, form: FormData) {
    if (!["/catalog-imports", "/invoice-memory", "/product-images"].includes(path)) throw new Error("Unknown Retale upload endpoint.");
    return apiRequest<T>(this.origin, path, {
      method: "POST", headers: { authorization: `Bearer ${await this.access()}` }, body: form,
    });
  }
}
