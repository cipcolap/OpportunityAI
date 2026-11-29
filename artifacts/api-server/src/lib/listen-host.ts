// Production keeps the platform's default bind; every other environment stays on loopback.
export function listenHost(nodeEnv: string | undefined): string | undefined {
  return nodeEnv === "production" ? undefined : "127.0.0.1";
}