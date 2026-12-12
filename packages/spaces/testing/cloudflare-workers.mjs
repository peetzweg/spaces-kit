// What `cloudflare:workers` gives a Durable Object, for running the kit's server in Node (see harness.ts).
export class DurableObject {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }
}
