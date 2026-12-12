import { RANK, type Op } from "../src/protocol.ts";
import { SPACE_DEFAULTS, SpaceDO, type ApplyContext, type SpaceConfig } from "../src/server/index.ts";

/**
 * A space the way an app of equals sets it up: editors invite and make claim links.
 * Its own ops are `note.*`, which editors may push.
 */
export class EqualsSpace extends SpaceDO {
  protected override readonly config: SpaceConfig = { ...SPACE_DEFAULTS, inviteRole: "editor", claimRole: "editor", viewersSeeMembers: true };
  protected canApply(op: Op, ctx: ApplyContext) {
    if (RANK[ctx.author.role] < RANK.editor) return "read-only";
    if (op.kind === "note.seen") return op.seen === (op.body as { expect?: number }).expect || `seen was ${op.seen}`;
    return op.kind.startsWith("note.") || "unknown op kind";
  }
  protected override canApplySystem(op: Op) {
    const info = (op.body as { info?: { colour?: unknown } }).info;
    return op.kind !== "space.info" || info?.colour === undefined || typeof info.colour === "string" || "a colour is a word";
  }
}

/** The kit's defaults: only admins invite. Viewers don't see who's in. */
export class PlainSpace extends SpaceDO {
  protected canApply(op: Op, ctx: ApplyContext) {
    return RANK[ctx.author.role] >= RANK.editor && op.kind.startsWith("note.");
  }
}
