import { handleSpacesApi, SpaceDO, type ApplyContext, type KitEnv, type Notice, type NotifyContext, type Requester, type StoredOp } from "spaces-kit/server";
import type { Op } from "spaces-kit/protocol";
import { canApply } from "../src/todo";

interface Env extends KitEnv {
  SPACE: DurableObjectNamespace<TodoList>;
  ASSETS: Fetcher;
}

/** One per shared todo list. */
export class TodoList extends SpaceDO<Env> {
  /** The list as a table, kept next to the log so the rules can ask "is there such a todo, and whose?". */
  protected override migrations() {
    return ["CREATE TABLE todos (id TEXT PRIMARY KEY, added_by TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0)"];
  }

  protected canApply(op: Op, ctx: ApplyContext) {
    return canApply(op, {
      author: ctx.author,
      member: ctx.member,
      addedBy: (id) => this.sql.exec<{ added_by: string }>("SELECT added_by FROM todos WHERE id = ?", id).toArray()[0]?.added_by,
    });
  }

  protected override onApplied(op: Op & { author: string }) {
    const b = op.body as { id: string; done?: boolean };
    if (op.kind === "todo.add") this.sql.exec("INSERT INTO todos (id, added_by) VALUES (?, ?)", op.id, op.author);
    if (op.kind === "todo.toggle") this.sql.exec("UPDATE todos SET done = ? WHERE id = ?", b.done ? 1 : 0, b.id);
    if (op.kind === "todo.remove") this.sql.exec("DELETE FROM todos WHERE id = ?", b.id);
  }

  /**
   * New todos buzz everyone else's devices that asked for it (with the VAPID secrets set; without them
   * nothing is sent). One notification per list, replaced as more come in, carrying the ops so a service
   * worker can write "Alice added milk" itself.
   */
  protected override notify(ops: readonly StoredOp[], ctx: NotifyContext): Notice[] {
    const added = ops.filter((op) => op.kind === "todo.add");
    if (!added.length) return [];
    const to = this.members().filter((m) => m.status === "active" && m.id !== ctx.author.id).map((m) => m.id);
    return [{ to, ops: added.map((op) => op.id), data: { added: added.length }, tag: "todos" }];
  }

  /**
   * The app's own routes, under /api/spaces/:id/app. The kit has already checked who's asking.
   *   GET  /stats  how far along the list is (members and view-link watchers)
   *   POST /nudge  "look at the list!", shown to whoever has it open right now; never stored
   */
  protected override onRequest(request: Request, who: Requester, path: string) {
    if (request.method === "GET" && path === "/stats") return Response.json(this.sql.exec("SELECT count(*) AS total, coalesce(sum(done), 0) AS done FROM todos").one());
    if (request.method === "POST" && path === "/nudge" && who.member) {
      this.broadcast({ nudge: who.member.name }, { viewers: false });
      return Response.json({ ok: true });
    }
    return new Response("not found", { status: 404 });
  }
}

export default {
  async fetch(request, env) {
    return (await handleSpacesApi(request, env, env.SPACE)) ?? env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
