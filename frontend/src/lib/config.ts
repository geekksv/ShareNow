// Fetched at runtime rather than baked in at build time, so the signaling
// server URL can change without rebuilding and redeploying the frontend.
// See public/config.json.

export interface RuntimeConfig {
  signalingUrl: string;
}

let cached: RuntimeConfig | null = null;

export async function loadConfig(): Promise<RuntimeConfig> {
  if (cached) return cached;
  const res = await fetch("/config.json", { cache: "no-store" });
  if (!res.ok) throw new Error(`Could not load /config.json (HTTP ${res.status}).`);
  cached = (await res.json()) as RuntimeConfig;
  return cached;
}
