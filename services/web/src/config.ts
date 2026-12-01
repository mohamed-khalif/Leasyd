// Settings come from /config.json at runtime (written by the deploy script),
// so one build works in any environment.
// ingestUrl: where customers' OpenTelemetry SDKs send data (the API's public name), for Settings.
// playground: the demo account is deployed (obs-phaseD1), so the sign-in page offers "Try Playground".
export type Config = { region: string; userPoolId: string; clientId: string; apiBase: string; ingestUrl?: string; mock?: boolean; playground?: boolean };
export const hasPlayground = () => Boolean(config?.playground || config?.mock);

let config: Config | null = null;

export async function loadConfig(): Promise<Config> {
  if (config) return config;
  const res = await fetch("/config.json", { cache: "no-store" });
  config = (await res.json()) as Config;
  if (import.meta.env.MODE === "mock") config.mock = true;
  return config;
}

export function getConfig(): Config {
  if (!config) throw new Error("config not loaded");
  return config;
}
