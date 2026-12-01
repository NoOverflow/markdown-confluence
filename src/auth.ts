import type { AxiosInstance } from "axios";
import { Config } from "./config.js";

export function buildAuthHeaders(config: Config): Record<string, string> {
  const headers: Record<string, string> = {};

  switch (config.authMethod) {
    case "basic": {
      const encoded = Buffer.from(
        `${config.username}:${config.apiToken}`
      ).toString("base64");
      headers["Authorization"] = `Basic ${encoded}`;
      break;
    }
    case "pat":
      headers["Authorization"] = `Bearer ${config.apiToken}`;
      break;
    case "cookie":
      headers["Cookie"] = config.apiToken;
      break;
  }

  // Merge the OIDC/SSO proxy session cookie when present.
  // This lets PAT or Basic auth handle Confluence while the session cookie
  // satisfies the proxy sitting in front of it.
  if (config.sessionCookie) {
    const existing = headers["Cookie"];
    headers["Cookie"] = existing
      ? `${existing}; ${config.sessionCookie}`
      : config.sessionCookie;
  }

  return headers;
}

export function authErrorMessage(config: Config, status: number | undefined): string {
  const hint =
    config.authMethod === "basic"
      ? `Check your username and apiToken. On Confluence Cloud, username is your Atlassian account email and apiToken an API token from id.atlassian.com. For SSO-protected self-hosted instances, try authMethod "pat" or "cookie".`
      : config.authMethod === "pat"
      ? `Check that your Personal Access Token is valid and not expired.`
      : `Your session cookies may have expired. Log in again and update apiToken in the config.`;
  return `Authentication failed (HTTP ${status ?? "redirect"}).\n${hint}`;
}

export function isConfluenceCloud(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname;
    return host.endsWith(".atlassian.net") || host === "api.atlassian.com";
  } catch {
    return false;
  }
}

/** Confluence Cloud rate-limits API traffic with HTTP 429 + Retry-After. */
export function installRetryOn429(client: AxiosInstance, maxRetries = 5): void {
  client.interceptors.response.use(undefined, async (err) => {
    const cfg = err?.config;
    if (err?.response?.status !== 429 || !cfg) throw err;
    cfg.__retries = (cfg.__retries ?? 0) + 1;
    if (cfg.__retries > maxRetries) throw err;
    const retryAfter = Number(err.response.headers?.["retry-after"]);
    const delayMs = Number.isFinite(retryAfter) && retryAfter > 0
      ? retryAfter * 1000
      : 1000 * 2 ** cfg.__retries;
    console.warn(`Rate limited (429), retrying in ${Math.round(delayMs / 1000)}s ...`);
    await new Promise((r) => setTimeout(r, delayMs));
    return client.request(cfg);
  });
}
