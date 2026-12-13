export const prerender = false;
// What the gateway proxy must carry (block 5): the request as the app saw it.
async function echo({ request }: { request: Request }) {
  return new Response(
    JSON.stringify({ method: request.method, headers: Object.fromEntries(request.headers), body: request.body === null ? "" : await request.text() }),
    { headers: { "content-type": "application/json" } },
  );
}
export const ALL = echo;
