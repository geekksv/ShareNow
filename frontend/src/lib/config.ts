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
  const raw = (await res.json()) as Partial<RuntimeConfig>;

  // An empty or missing value means "the host that served this page". That is
  // the single-service deployment, where the backend serves the built frontend
  // itself - the shipped config.json can stay empty and needs no post-deploy
  // edit. Passing "" straight through would reach io("") and connect nowhere.
  cached = {
    signalingUrl: raw.signalingUrl?.trim() || window.location.origin,
  };
  return cached;
}
