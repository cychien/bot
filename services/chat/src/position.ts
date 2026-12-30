export const POSITION_LABEL = "Shared an approximate location for this request.";
const PREFIX = "Approximate location ";
export const unavailable = "Can’t get your location. Try again or enter a nearby landmark.";

type Point = { latitude: number; longitude: number; radius: number; timestamp: number };
export type PositionShare = Point & { card: string };
export type LocationResult = { point: Point; message: string } | { error: string };

function coordinates(point: Point) {
  return `${point.latitude.toFixed(3)}, ${point.longitude.toFixed(3)} (±${point.radius} m)`;
}

export function positionMessage(point: Point) {
  return `${PREFIX}${coordinates(point)} · ${new Date(point.timestamp).toISOString()}`;
}

export const POSITION_FALLBACK = "The one-time location is unavailable. Continue without assuming where I am.";
export const freshPosition = (point: Point, now: number) => Math.abs(now - point.timestamp) <= 5 * 60_000;

export function maskPosition(text: string, point?: Point) {
  return text.replace(/(?<!\d)[+-]?\d{1,3}\.\d+/g, value => {
    const n = Number(value);
    // A Desk restart may lose the fix after the model has received it.
    if (!point) return Math.abs(n) <= 180 && /\.\d{2,}/.test(value) ? "[coordinate]" : value;
    if (n === point.latitude) return "[latitude]";
    if (n === point.longitude) return "[longitude]";
    return value;
  });
}

function valid(latitude: number, longitude: number, timestamp: number) {
  return Number.isFinite(latitude) && Math.abs(latitude) <= 90 && Number.isFinite(longitude) && Math.abs(longitude) <= 180 &&
    Number.isSafeInteger(timestamp) && timestamp > 0 && timestamp < Date.UTC(10000, 0);
}

export function parsePosition(value: unknown): PositionShare | null {
  if (!value || typeof value !== "object") return null;
  const { latitude, longitude, timestamp, radius, card } = value as PositionShare;
  if (!valid(latitude, longitude, timestamp) || typeof card !== "string" || !card.startsWith("q:") || card.length > 160 ||
      !Number.isSafeInteger(radius) || radius <= 0 || radius % 100 !== 0 ||
      Number(latitude.toFixed(3)) !== latitude || Number(longitude.toFixed(3)) !== longitude) return null;
  return { latitude, longitude, timestamp, radius, card };
}

type Position = { coords: { latitude: number; longitude: number; accuracy: number }; timestamp: number };

export function approximateLocation({ coords, timestamp }: Position): LocationResult {
  const { latitude, longitude, accuracy } = coords;
  // Rounding both axes to three decimals can move the point by up to 79 m.
  const radius = Math.ceil((accuracy + 79) / 100) * 100;
  if (!valid(latitude, longitude, timestamp) || !Number.isFinite(accuracy) || accuracy < 0 || !Number.isSafeInteger(radius)) return { error: unavailable };
  const point = { latitude: Number(latitude.toFixed(3)), longitude: Number(longitude.toFixed(3)), radius, timestamp };
  const observed = new Date(timestamp).toLocaleString("en", { year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "shortOffset" });
  return { point, message: `${PREFIX}${coordinates(point)} · ${observed}` };
}
