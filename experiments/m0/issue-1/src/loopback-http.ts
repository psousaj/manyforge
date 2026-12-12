// Loopback-only GET used to read the VM's published port. Redirects are never followed: the published port is
// untrusted guest output, and a 3xx must not steer the host to another destination (including another local port).
export async function httpGetBody(port: number, timeoutMs = 3000): Promise<string> {
  const res = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(timeoutMs), redirect: "error" });
  return (await res.text()).trim();
}
