// Talking to the in-process server the way a client in another language would: plain fetch and WebSocket.
import { randomBytes, randomUUID } from "node:crypto";
import { BASE, until } from "./harness.js";

export type Auth = { memberId: string; key: string };
export const newAuth = (): Auth => ({ memberId: randomBytes(16).toString("base64url"), key: randomBytes(32).toString("base64url") });
export const newId = () => randomUUID().replace(/-/g, "");

export async function req(method: string, path: string, body?: unknown, auth?: Auth | { view: string }) {
  const authorization = !auth ? undefined : "view" in auth ? `View ${auth.view}` : `Bearer ${auth.memberId}.${auth.key}`;
  const res = await fetch(BASE + path, { method, headers: { ...(authorization ? { authorization } : {}), ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let data: any;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: res.status, data };
}

export class Sock {
  msgs: any[] = [];
  ws: WebSocket;
  closed?: number;
  constructor(space: string, credential: string) {
    this.ws = new WebSocket(`${BASE.replace("http", "ws")}/api/spaces/${space}/ws`, ["spaces.v1", credential]);
    this.ws.addEventListener("message", (e) => this.msgs.push(JSON.parse(String((e as MessageEvent).data))));
    this.ws.addEventListener("close", (e) => (this.closed = (e as CloseEvent).code));
  }
  static async open(space: string, credential: string, since = 0) {
    const s = new Sock(space, credential);
    const opened = await new Promise<boolean>((resolve) => {
      s.ws.addEventListener("open", () => resolve(true));
      s.ws.addEventListener("error", () => resolve(false));
    });
    if (!opened) return undefined;
    s.send({ t: "hello", since });
    await s.wait((m) => m.t === "welcome");
    return s;
  }
  send(m: unknown) {
    this.ws.send(JSON.stringify(m));
  }
  wait(pred: (m: any) => boolean, ms = 1500) {
    return until(() => this.msgs.find(pred), ms);
  }
  async push(kind: string, body: unknown, extra: Record<string, unknown> = {}) {
    const op = { id: randomUUID(), kind, body, at: Date.now(), ...extra };
    this.send({ t: "push", ops: [op] });
    const answer = await this.wait((m) => (m.t === "ack" && m.ids.includes(op.id)) || (m.t === "reject" && m.id === op.id));
    return { id: op.id, ok: answer?.t === "ack", reason: answer?.reason as string | undefined };
  }
  /** Every op this socket has received. */
  ops() {
    return this.msgs.filter((m) => m.t === "ops").flatMap((m) => m.ops);
  }
  close() {
    this.ws.close();
  }
}

export const key = (a: Auth) => `key.${a.memberId}.${a.key}`;

/** A space with an owner called Olivia. */
export async function space(info: Record<string, unknown> = {}) {
  const id = newId();
  const owner = newAuth();
  const r = await req("PUT", `/api/spaces/${id}`, { title: "Trip", name: "Olivia", info, ...owner });
  if (r.status !== 200) throw new Error("create failed " + JSON.stringify(r));
  return { id, owner };
}

/** Someone joins through a fresh personal invite made by `by`. */
export async function join(id: string, by: Auth, name: string, role = "editor") {
  const inv = await req("POST", `/api/spaces/${id}/invites`, { role, kind: "personal" }, by);
  if (inv.status !== 200) throw new Error("invite failed " + JSON.stringify(inv));
  const a = newAuth();
  const j = await req("POST", `/api/spaces/${id}/join`, { token: inv.data.token, name, ...a });
  if (j.status !== 200) throw new Error("join failed " + JSON.stringify(j));
  return { memberId: j.data.memberId as string, key: a.key };
}
