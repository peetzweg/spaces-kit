// Module hook for the tests: `cloudflare:workers` is the runtime's own module; in Node it's a small stand-in.
export async function resolve(specifier, context, next) {
  if (specifier === "cloudflare:workers") return { url: new URL("./cloudflare-workers.mjs", import.meta.url).href, shortCircuit: true };
  return next(specifier, context);
}
