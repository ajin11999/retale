import { db, pool } from "../src/lib/db.ts";
import { env } from "../src/lib/env.ts";
import { openSecret } from "../src/lib/secret-box.ts";
import { currentTimeStep, totpCode } from "../src/lib/totp.ts";

const url = new URL(env.databaseUrl);
if (process.env.RETALE_DEV_FIXTURE !== "1" || url.username !== "retale_dev" || url.pathname !== "/retale_dev" ||
    !["127.0.0.1:13306", "mariadb:3306"].includes(url.host)) {
  throw new Error("This helper requires retale-dev.");
}

try {
  const user = await db.query.users.findFirst({ where: (table, { eq }) => eq(table.username, "dev-owner") });
  const authenticator = user && await db.query.userTwoFactor.findFirst({ where: (table, { eq }) => eq(table.userId, user.id) });
  if (!authenticator?.confirmedAt) throw new Error("Seed the synthetic owner first.");
  console.log(totpCode(openSecret(authenticator.secretEncrypted), currentTimeStep()));
} finally {
  await pool.end();
}
