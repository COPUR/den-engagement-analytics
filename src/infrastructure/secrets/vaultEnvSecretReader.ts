import type { VaultSecretReaderPort } from "../../application/ports.js";

export class VaultEnvSecretReader implements VaultSecretReaderPort {
  constructor(private readonly source: Record<string, string | undefined> = process.env) {}

  async readSecret(key: string): Promise<string | null> {
    const raw = this.source[key];
    if (typeof raw !== "string") return null;
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
}

export function extractBearerFromTokenBundle(rawBundle: string): string {
  const trimmed = rawBundle.trim();
  if (trimmed.startsWith("{")) {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    const token =
      (typeof parsed.access_token === "string" && parsed.access_token.trim()) ||
      (typeof parsed.accessToken === "string" && parsed.accessToken.trim()) ||
      (typeof parsed.bearerToken === "string" && parsed.bearerToken.trim());
    if (!token) {
      throw new Error("Token bundle JSON does not contain an access_token field.");
    }
    return token;
  }
  return trimmed;
}
