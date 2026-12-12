import { handleSpacesApi, SpaceDO, type ApplyContext, type KitEnv } from "spaces-kit/server";
import type { Op } from "spaces-kit/protocol";
import { canApply } from "../src/notes";

interface Env extends KitEnv {
  SPACE: DurableObjectNamespace<NotesSpace>;
  ASSETS: Fetcher;
}

/**
 * One per space. `canApply` is the only thing you must write. Also there when you need them:
 * `migrations()` and `onApplied()` for your own tables, `onRequest()` for your own routes,
 * `config` for the limits. See the kit's README.
 */
export class NotesSpace extends SpaceDO<Env> {
  protected canApply(op: Op, ctx: ApplyContext) {
    return canApply(op, ctx.author, ctx.authorOf);
  }
}

export default {
  async fetch(request, env) {
    // The kit answers /api/spaces/*; everything else is the app's files.
    return (await handleSpacesApi(request, env, env.SPACE)) ?? env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
