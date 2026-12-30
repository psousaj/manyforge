const dateTime = new Intl.DateTimeFormat("pt-BR", { dateStyle: "short", timeStyle: "short" });
const time = new Intl.DateTimeFormat("pt-BR", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
const date = new Intl.DateTimeFormat("pt-BR", { dateStyle: "short" });
const hourMinute = new Intl.DateTimeFormat("pt-BR", { timeStyle: "short" });
const relative = new Intl.RelativeTimeFormat("pt-BR", { numeric: "auto" });

export function formatDateTime(value: string | null | undefined): string {
  if (!value) return "—";
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? "—" : dateTime.format(d);
}

/** The two halves of `formatDateTime`, for a narrow column that stacks them; no date gives "—" and an empty time. */
export function formatDate(value: string | null | undefined): string {
  const d = new Date(value ?? "");
  return Number.isNaN(d.getTime()) ? "—" : date.format(d);
}

export function formatHourMinute(value: string | null | undefined): string {
  const d = new Date(value ?? "");
  return Number.isNaN(d.getTime()) ? "" : hourMinute.format(d);
}

export function formatTime(value: string): string {
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? value : time.format(d);
}

export function formatRelative(value: string | null | undefined, now: number = Date.now()): string {
  if (!value) return "—";
  const ms = new Date(value).getTime() - now;
  if (Number.isNaN(ms)) return "—";
  const abs = Math.abs(ms);
  if (abs < 60_000) return relative.format(Math.round(ms / 1000), "second");
  if (abs < 3_600_000) return relative.format(Math.round(ms / 60_000), "minute");
  if (abs < 86_400_000) return relative.format(Math.round(ms / 3_600_000), "hour");
  return relative.format(Math.round(ms / 86_400_000), "day");
}

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined) return "—";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toLocaleString("pt-BR", { maximumFractionDigits: unit === 0 ? 0 : 1 })} ${units[unit]}`;
}

export const formatMiB = (mib: number): string => formatBytes(mib * 1024 * 1024);

export const shortDigest = (digest: string | null | undefined): string => (digest ? digest.slice(0, 12) : "—");

export function percent(used: number, max: number | null): number | null {
  if (max === null || max <= 0) return null;
  return Math.min(100, Math.round((used / max) * 100));
}
