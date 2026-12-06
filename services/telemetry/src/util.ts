export const MAX_TEXT = 200;
export const CALL_EVENT = "gateway.call";

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}
