// Authenticated encryption for server-side secrets at rest.
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";
import { env } from "./env.ts";

function secretBox(key: Buffer) {
  return {
    // base64 of iv (12 bytes), authentication tag (16 bytes), and ciphertext.
    seal(plain: string, context?: string): string {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      if (context !== undefined) cipher.setAAD(Buffer.from(context, "utf8"));
      const ciphertext = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64");
    },
    open(sealed: string, context?: string): string {
      const buf = Buffer.from(sealed, "base64");
      const decipher = createDecipheriv("aes-256-gcm", key, buf.subarray(0, 12));
      if (context !== undefined) decipher.setAAD(Buffer.from(context, "utf8"));
      decipher.setAuthTag(buf.subarray(12, 28));
      return Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString("utf8");
    },
  };
}

// Keep the existing key derivation and wire format for saved TOTP secrets.
export const { seal: sealSecret, open: openSecret } = secretBox(
  createHash("sha256").update(env.twoFactorEncKey).digest(),
);

// Derive a separate key from the stable server secret already supplied by each deployment.
const agentKeys = secretBox(Buffer.from(hkdfSync("sha256", env.twoFactorEncKey, "", "retale/agent-api-key/v1", 32)));

export function sealAgentApiKey(key: string, agentId: string, baseUrl: string): string {
  return `v1:${agentKeys.seal(key, JSON.stringify([agentId, baseUrl]))}`;
}

export function openAgentApiKey(sealed: string, agentId: string, baseUrl: string): string {
  if (!sealed.startsWith("v1:")) throw new Error("Unsupported credential format.");
  return agentKeys.open(sealed.slice(3), JSON.stringify([agentId, baseUrl]));
}
