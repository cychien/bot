import type { RepoName } from "./github";

const MAX_COMMANDS = 65_536;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

// Git sends all ref updates as pkt-lines before a flush packet and the binary pack.
export async function topicPush(request: Request, branch: string): Promise<boolean> {
  if (request.method === "GET") return true;
  if (request.headers.has("content-encoding") || !request.body) return false;
  const reader = request.clone().body!.getReader();
  const prefix = new Uint8Array(MAX_COMMANDS);
  let used = 0;
  let at = 0;
  try {
    while (used < prefix.length) {
      const { done, value } = await reader.read();
      if (done) return false;
      const bytes = value.subarray(0, prefix.length - used);
      prefix.set(bytes, used);
      used += bytes.length;
      while (at + 4 <= used) {
        const header = decoder.decode(prefix.subarray(at, at + 4));
        if (!/^[0-9a-f]{4}$/i.test(header)) return false;
        const length = parseInt(header, 16);
        if (length === 0) return true;
        if (length < 5 || at + length > prefix.length) return false;
        if (at + length > used) break;
        const command = decoder.decode(prefix.subarray(at + 4, at + length)).split("\0", 1)[0]!.replace(/\n$/, "");
        at += length;
        if (/^shallow [a-f0-9]{40}$/.test(command)) continue;
        const update = /^[a-f0-9]{40} ([a-f0-9]{40}) refs\/heads\/([^\s]+)$/.exec(command);
        if (!update || /^0+$/.test(update[1]) || update[2] === branch) return false;
      }
    }
  } catch {
    return false;
  } finally {
    void reader.cancel().catch(() => {});
  }
  return false;
}

export async function pullEdit(request: Request, repo: RepoName, path: string): Promise<boolean> {
  const route = path.slice(`/repos/${repo.owner}/${repo.name}`.length);
  const create = request.method === "POST" && route === "/pulls";
  const edit = request.method === "PATCH" && /^\/pulls\/[1-9]\d*$/.test(route);
  const comment = request.method === "POST" && /^\/issues\/[1-9]\d*\/comments$/.test(route);
  if (!create && !edit && !comment) return false;
  if (!edit) return true;
  const body = await request.clone().json<Record<string, unknown>>().catch(() => null);
  return !!body && Object.entries(body).every(([name, value]) => (name === "title" || name === "body") && typeof value === "string");
}
