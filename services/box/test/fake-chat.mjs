// How the stand-ins for the harnesses call a tool of the box's `chat` server, as the real ones do.
export async function callChat({ url, authorization }, name, args) {
  const call = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } };
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json", authorization }, body: JSON.stringify(call) });
  return (await res.json()).result.content[0].text;
}
