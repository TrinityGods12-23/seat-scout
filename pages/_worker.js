// The short address. Everything is passed on to the seat-scout Worker.
export default { fetch: (request, env) => env.SITE.fetch(request) };
