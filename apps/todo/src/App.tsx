import { useEffect, useState, type FormEvent } from "react";
import {
  acceptTransfer,
  api,
  createInvite,
  createLocalSpace,
  createTransferLink,
  deleteSpace,
  exportSpace,
  forgetSpace,
  inviteFromLocation,
  isOtherMember,
  lastName,
  leaveSpace,
  shareSpace,
  transferFromLocation,
  type SpaceClient,
  type SpaceView,
} from "spaces-kit/client";
import { useInvite, useSpace, useSpaces } from "spaces-kit/react";
import { renderSVG } from "uqr";
import { RANK, isPresent, type Invite, type InviteKind, type Member, type Role } from "spaces-kit/protocol";
import { mayRemove, todoReducer, type TodoState } from "./todo";

type ListView = SpaceView<TodoState> & { client: SpaceClient<TodoState> };

// ---- a router small enough to read ----

function usePath() {
  // The hash counts too: two invite links to the same space differ only after the #.
  const [path, setPath] = useState(location.pathname + location.hash);
  useEffect(() => {
    const on = () => setPath(location.pathname + location.hash);
    addEventListener("popstate", on);
    addEventListener("hashchange", on);
    return () => {
      removeEventListener("popstate", on);
      removeEventListener("hashchange", on);
    };
  }, []);
  return path;
}

export function navigate(to: string) {
  history.pushState(null, "", to);
  dispatchEvent(new PopStateEvent("popstate"));
}

export function App() {
  const path = usePath();
  const join = path.startsWith("/join/") ? (inviteFromLocation() ?? { spaceId: path.split("/")[2] ?? "", token: "" }) : undefined;
  const list = path.match(/^\/l\/([\w-]+)$/);
  return (
    <div className="app">
      <header>
        <a href="/" onClick={(e) => (e.preventDefault(), navigate("/"))} className="brand">
          ✓ Spaces Todo
        </a>
      </header>
      {join ? <Join key={join.token} spaceId={join.spaceId} token={join.token} /> : path.startsWith("/transfer") ? <Transfer /> : list ? <List key={list[1]} id={list[1]!} /> : <Home />}
    </div>
  );
}

// ---- home: every list on this device ----

function Home() {
  const { spaces } = useSpaces();
  const [title, setTitle] = useState("");

  async function create(e: FormEvent) {
    e.preventDefault();
    const space = await createLocalSpace(title.trim() || "Untitled list");
    setTitle("");
    navigate(`/l/${space.id}`);
  }

  return (
    <main>
      <form onSubmit={create} className="row">
        <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="New list…" />
        <button>Create</button>
      </form>
      {spaces?.length === 0 && <p className="muted">No lists yet. They live on this device until you share one. Nobody needs an account.</p>}
      <ul className="spaces">
        {spaces?.map((s) => (
          <li key={s.id}>
            <a href={`/l/${s.id}`} onClick={(e) => (e.preventDefault(), navigate(`/l/${s.id}`))}>
              {s.title}
            </a>
            <span className={`pill ${s.denied ? "bad" : ""}`}>{s.denied ? "no access" : s.viewToken ? "watching" : s.shared ? (s.role ?? "shared") : "local"}</span>
          </li>
        ))}
      </ul>
      {spaces?.some((s) => s.shared && s.key && !s.denied) && <DeviceLink />}
    </main>
  );
}

/**
 * A link that puts this device's shared lists (or just one) on another device: a new phone, the
 * installed app, a CLI. The other device joins as the same person, with a key of its own.
 */
function DeviceLink({ spaceId }: { spaceId?: string }) {
  const [made, setMade] = useState<Awaited<ReturnType<typeof createTransferLink>>>();
  const [error, setError] = useState<string>();
  return (
    <section className="card device-link">
      <h2>Use on another device or CLI</h2>
      <p className="muted">
        Make a link here and open it on the other device: {spaceId ? "this list shows" : "your shared lists show"} up there, and you're the same person on both. It works once, for an
        hour.
      </p>
      <button onClick={() => createTransferLink({ spaceId }).then(setMade, (e: Error) => setError(e.message))}>Make a link</button>
      {made && (
        <>
          <div className="row">
            <input readOnly className="transfer-link" value={made.url} onFocus={(e) => e.target.select()} />
            <button onClick={() => void navigator.clipboard?.writeText(made.url)}>Copy</button>
          </div>
          <img className="qr" alt="The link as a QR code" src={`data:image/svg+xml,${encodeURIComponent(renderSVG(made.url, { border: 2 }))}`} />
          <p className="muted">
            Scan it with the other phone, or paste it into a CLI: <code>todo link '…'</code>. For {made.count} shared {made.count === 1 ? "list" : "lists"}.
            {made.skipped.length > 0 && ` ${made.skipped.length} not included: lists that aren't shared live only on this device.`}
          </p>
        </>
      )}
      {error && <p className="warn">{error}</p>}
    </section>
  );
}

function Transfer() {
  const passes = transferFromLocation();
  const { spaces } = useSpaces();
  const [result, setResult] = useState<Awaited<ReturnType<typeof acceptTransfer>>>();
  const [busy, setBusy] = useState(false);
  if (!passes) return <main><p className="warn">This transfer link isn't valid.</p></main>;
  // Lists this device is in already, as someone else than the link is for: named, so it's clear which.
  const others = (result?.otherMember ?? []).map((id) => {
    const s = spaces?.find((s) => s.id === id);
    const me = s?.members?.find((m) => m.id === s.me)?.name ?? s?.name;
    return `“${s?.title ?? "a list"}”${me ? `, where you are ${me}` : ""}`;
  });
  const dead = result ? result.failed - result.otherMember.length : 0;
  return (
    <main>
      <h1>Add lists to this device</h1>
      {result ? (
        <>
          <p className="muted">
            Added {result.added} {result.added === 1 ? "list" : "lists"}.{dead > 0 && ` ${dead} didn't work: the link was already used, or is over an hour old.`}
          </p>
          {others.length > 0 && (
            <p className="warn">
              This link is for another member of {others.join(" and ")}. You are already in {others.length === 1 ? "it" : "them"}, and nothing was changed there. A transfer link only works for
              the person who made it.
            </p>
          )}
          <button onClick={() => navigate("/")}>Show my lists</button>
        </>
      ) : (
        <>
          <p className="muted">
            This link carries {passes.length} shared {passes.length === 1 ? "list" : "lists"}. Use it only if you made it yourself, on another device of yours: this device then shows{" "}
            {passes.length === 1 ? "that list" : "those lists"} as the person who made the link. It works once.
          </p>
          <button disabled={busy} onClick={() => (setBusy(true), void acceptTransfer(passes).then(setResult))}>
            {busy ? "Adding…" : "Add them"}
          </button>
        </>
      )}
    </main>
  );
}

// ---- one list ----

function List({ id }: { id: string }) {
  const view = useSpace(id, todoReducer);
  const { space, state, client, members } = view;
  const [text, setText] = useState("");
  if (view.status === "loading") return <main className="muted">Loading…</main>;
  if (!space) return <main className="muted">This list isn't on this device.</main>;

  const role = space.shared ? space.role : undefined; // Local lists: you can do anything.
  const canEdit = (!role || RANK[role] >= RANK.editor) && !space.denied;
  const people = members.filter(isPresent);

  function add(e: FormEvent) {
    e.preventDefault();
    if (!text.trim()) return;
    void client.dispatch("todo.add", { text: text.trim() });
    setText("");
  }

  return (
    <main>
      <div className="row between">
        <h1>{state.title ?? space.title}</h1>
        <Status view={view} />
      </div>
      {space.denied && (
        <p className="warn">
          {space.denied === "deleted" ? "This list was deleted by its owner." : "You no longer have access to this list."} What's below is this device's copy.{" "}
          <button className="link" onClick={() => void forgetSpace(id).then(() => navigate("/"))}>
            Remove it from this device
          </button>
        </p>
      )}
      {canEdit && (
        <form onSubmit={add} className="row">
          <input value={text} onChange={(e) => setText(e.target.value)} placeholder="Add a todo…" autoFocus />
          <button>Add</button>
        </form>
      )}
      <ul className="todos">
        {state.todos.map((t) => (
          <li key={t.id} className={t.done ? "done" : ""}>
            <label>
              <input type="checkbox" checked={t.done} disabled={!canEdit} onChange={(e) => void client.dispatch("todo.toggle", { id: t.id, done: e.target.checked })} />
              <span>{t.text}</span>
            </label>
            {canEdit && people.length > 1 ? (
              <select className="assignee" title="Who does it?" value={t.assignee ?? ""} onChange={(e) => void client.dispatch("todo.assign", { id: t.id, memberId: e.target.value || null })}>
                <option value="">anyone</option>
                {/* Someone who left keeps their name on what was theirs. */}
                {members
                  .filter((m) => isPresent(m) || m.id === t.assignee)
                  .map((m) => (
                    <option key={m.id} value={m.id}>
                      {nameOf(members, m.id, space.me)}
                    </option>
                  ))}
              </select>
            ) : (
              t.assignee && <span className="by">for {nameOf(members, t.assignee, space.me)}</span>
            )}
            {t.by && members.length > 1 && <span className="by">{nameOf(members, t.by, space.me)}</span>}
            {canEdit && mayRemove(role, t, space.me) && (
              <button className="icon" title="Remove" onClick={() => void client.dispatch("todo.remove", { id: t.id })}>
                ×
              </button>
            )}
          </li>
        ))}
      </ul>
      {view.rejected.map((r) => (
        <p className="warn" key={r.id}>
          The server refused {r.kind}: {r.reason}{" "}
          <button className="link" onClick={() => void client.dismissRejected(r.id)}>
            dismiss
          </button>
        </p>
      ))}
      {!space.denied && !space.viewToken && <Members view={view} />}
      {!space.denied && <Share view={view} />}
      {space.shared && space.key && !space.denied && <DeviceLink spaceId={id} />}
      {!space.viewToken && <Manage view={view} />}
    </main>
  );
}

/** A member's name wherever their id shows up: tombstones still resolve, so old todos keep their author. */
function nameOf(members: Member[], id: string, me?: string) {
  const m = members.find((m) => m.id === id);
  if (!m) return "someone";
  const name = id === me ? "you" : m.name;
  return m.status === "left" ? `${name} (left)` : m.status === "removed" ? `${name} (removed)` : m.status === "placeholder" ? `${name} (not joined yet)` : name;
}

function Status({ view }: { view: ListView }) {
  const label = { loading: "…", local: "on this device", connecting: "connecting", live: "live", offline: "offline", denied: "no access" }[view.status];
  return (
    <span className={`pill ${view.status}`}>
      {label}
      {view.pending > 0 && view.status !== "local" ? ` · ${view.pending} to sync` : ""}
    </span>
  );
}

function Share({ view }: { view: ListView }) {
  const [role, setRole] = useState<Exclude<Role, "owner">>("editor");
  const [kind, setKind] = useState<Exclude<InviteKind, "device">>("personal");
  const [name, setName] = useState(lastName.get);
  const [forName, setForName] = useState("");
  const [note, setNote] = useState("");
  const [link, setLink] = useState<string>();
  const [invites, setInvites] = useState<Invite[]>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const { space, members } = view;
  const shared = Boolean(space?.shared);
  const myRole = shared ? space?.role : "owner";
  const canInvite = Boolean(myRole && RANK[myRole] >= RANK.admin && !space?.viewToken);
  const id = view.client.id;

  const reload = () => api.invites(id).then((r) => setInvites(r.invites), () => setInvites(undefined));
  useEffect(() => {
    if (shared && canInvite) void reload();
  }, [shared, canInvite, id, members.length]);
  if (!canInvite) return null;

  async function share() {
    setBusy(true);
    setError(undefined);
    try {
      setLink((await shareSpace(id, { role, kind, name, forName: kind === "personal" ? forName : undefined, note: kind === "view" ? undefined : note })).url);
      setForName("");
      setNote("");
      await reload();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function revoke(inviteId: string) {
    await api.revokeInvite(id, inviteId).catch((e: Error) => setError(e.message));
    await reload();
  }

  return (
    <section className="card share">
      <h2>{shared ? "Invite" : "Share"}</h2>
      {!shared && (
        <>
          <p className="muted">Sharing puts this list on the server. Nobody needs an account.</p>
          <label className="field">
            Your name in this list
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder="How the others will see you" maxLength={40} />
          </label>
        </>
      )}
      <div className="row">
        {kind !== "view" && (
          <select value={role} onChange={(e) => setRole(e.target.value as Exclude<Role, "owner">)}>
            <option value="editor">can edit</option>
            <option value="viewer">can view</option>
            {myRole === "owner" && <option value="admin">admin</option>}
          </select>
        )}
        <select value={kind} onChange={(e) => setKind(e.target.value as Exclude<InviteKind, "device">)}>
          <option value="personal">for one person</option>
          <option value="group">group link, 24 h</option>
          <option value="view">view-only link, anyone</option>
        </select>
      </div>
      {kind === "view" && <p className="muted">Anyone with this link can watch the list live for 30 days, without joining or being listed. Revoke it any time.</p>}
      {kind === "personal" && <input value={forName} onChange={(e) => setForName(e.target.value)} placeholder="Who is it for? (optional)" maxLength={40} />}
      {kind !== "view" && <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="A note for them (optional)" maxLength={280} />}
      <div className="row">
        <button onClick={share} disabled={busy || (!shared && !name.trim())}>
          {busy ? "…" : "Make invite link"}
        </button>
      </div>
      {link && (
        <div className="row">
          <input readOnly className="invite-link" value={link} onFocus={(e) => e.target.select()} />
          <button onClick={() => void navigator.clipboard?.writeText(link)}>Copy</button>
        </div>
      )}
      {invites && invites.length > 0 && (
        <ul className="invites">
          {invites.map((i) => (
            <li key={i.id}>
              <span>
                {i.memberId ? `For ${members.find((m) => m.id === i.memberId)?.name ?? "a member"}` : i.kind === "personal" ? "One person" : i.kind === "view" ? "View link, anyone" : `Group link · ${i.usesLeft} uses left`}
                {i.kind !== "view" && ` · ${i.role}`} · until{" "}
                {new Date(i.expiresAt).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" })}
              </span>
              {RANK[i.role] < RANK[myRole!] && (
                <button className="icon" title="Revoke" onClick={() => void revoke(i.id)}>
                  ×
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {error && <p className="warn">{error}</p>}
    </section>
  );
}

function Members({ view }: { view: ListView }) {
  const { space, members, client } = view;
  const [added, setAdded] = useState("");
  const [claim, setClaim] = useState<{ name: string; url: string }>();
  const [error, setError] = useState<string>();
  if (!space) return null;
  const myRole = space.shared ? (space.role ?? "viewer") : "owner";
  const admin = RANK[myRole] >= RANK.admin;
  if (!space.shared && members.length < 2 && !admin) return null;

  function addPlaceholder(e: FormEvent) {
    e.preventDefault();
    if (!added.trim()) return;
    void client.dispatch("member.add", { name: added.trim() });
    setAdded("");
  }

  /** A link that makes whoever opens it this member: a placeholder joining, or someone back after losing their phone. */
  const claimLink = (m: Member) =>
    createInvite(client.id, { memberId: m.id }).then(
      (r) => setClaim({ name: m.name, url: r.url }),
      (e: Error) => setError(e.message),
    );

  return (
    <section className="card">
      <h2>People</h2>
      <ul className="members">
        {members.map((m) => {
          const present = isPresent(m);
          const manageable = admin && RANK[m.role] < RANK[myRole];
          return (
            <li key={m.id} className={present ? m.status : "gone"}>
              <span>
                {m.name || "You"}
                {m.id === space.me && m.name && " (you)"}
                {m.status !== "active" && <em> · {{ placeholder: "not joined yet", left: "left", removed: "removed" }[m.status]}</em>}{" "}
                {present && (m.id === space.me ? space.shared : manageable && m.status === "placeholder") && (
                  <button
                    className="link"
                    onClick={() => {
                      const next = prompt("Name in this list", m.name)?.trim();
                      if (next && next !== m.name) void client.dispatch("member.name", m.id === space.me ? { name: next } : { name: next, memberId: m.id });
                    }}
                  >
                    rename
                  </button>
                )}
                {manageable && space.shared && (
                  <button className="link" title={m.status === "active" ? "A link to get back in after losing a device" : "A link that lets them join as this person"} onClick={() => void claimLink(m)}>
                    {m.status === "active" ? "new device link" : "invite link"}
                  </button>
                )}
              </span>
              {present && manageable && m.status === "active" ? (
                <select value={m.role} onChange={(e) => void client.dispatch("member.role", { memberId: m.id, role: e.target.value })}>
                  {(["admin", "editor", "viewer"] as const)
                    .filter((r) => RANK[r] < RANK[myRole])
                    .map((r) => (
                      <option key={r}>{r}</option>
                    ))}
                </select>
              ) : (
                present && <span className="pill">{m.role}</span>
              )}
              {present && manageable && (
                <button className="icon" title="Remove" onClick={() => void client.dispatch("member.remove", { memberId: m.id })}>
                  ×
                </button>
              )}
            </li>
          );
        })}
      </ul>
      {admin && (
        <form onSubmit={addPlaceholder} className="row">
          <input value={added} onChange={(e) => setAdded(e.target.value)} placeholder="Add someone by name…" maxLength={40} />
          <button>Add person</button>
        </form>
      )}
      {claim && (
        <div className="row">
          <input readOnly className="claim-link" value={claim.url} onFocus={(e) => e.target.select()} title={`For ${claim.name}`} />
          <button onClick={() => void navigator.clipboard?.writeText(claim.url)}>Copy</button>
        </div>
      )}
      {error && <p className="warn">{error}</p>}
    </section>
  );
}

/** Leaving, deleting, taking the data with you. */
function Manage({ view }: { view: ListView }) {
  const { space, client } = view;
  const [error, setError] = useState<string>();
  if (!space) return null;
  const role = space.shared ? space.role : "owner";
  const gone = () => navigate("/");
  const fail = (e: Error) => setError(e.message);

  async function download() {
    const url = URL.createObjectURL(await exportSpace(client.id));
    Object.assign(document.createElement("a"), { href: url, download: `${space!.title}.json` }).click();
    URL.revokeObjectURL(url);
  }

  return (
    <section className="card">
      <div className="row">
        {space.shared && !space.denied && role && RANK[role] >= RANK.admin && <button onClick={() => void download().catch(fail)}>Export as JSON</button>}
        {space.shared && !space.denied && role !== "owner" && <button onClick={() => confirm("Leave this list? You'll need a new invite to come back.") && void leaveSpace(client.id).then(gone, fail)}>Leave list</button>}
        {role === "owner" && !space.denied && (
          <button onClick={() => confirm(space.shared ? "Delete this list for everyone? This can't be undone." : "Delete this list?") && void deleteSpace(client.id).then(gone, fail)}>Delete list</button>
        )}
      </div>
      {error && <p className="warn">{error}</p>}
    </section>
  );
}

// ---- joining from an invite link ----

const CAN = { owner: "do everything", admin: "manage it and invite others", editor: "add and tick off todos", viewer: "see it, but not change it" } as const;

function Join({ spaceId, token }: { spaceId: string; token: string }) {
  const { preview, error: loadError, loading, accept } = useInvite(spaceId, token);
  const [name, setName] = useState<string>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const shownName = name ?? preview?.invite?.forName ?? lastName.get();

  // Nothing happens until they press the button: a link preview that runs scripts mustn't use up the invite.
  // `switchTo`: the name of the member a claim link is for, when someone who's in already asked to be them instead.
  async function go(e: FormEvent | undefined, switchTo?: string) {
    e?.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      await accept(switchTo ?? shownName, switchTo ? { switchMember: true } : undefined);
      navigate(`/l/${spaceId}`);
    } catch (e) {
      // The space refused: this device is in the list as someone else than the link is for. Nothing changed.
      setError(isOtherMember(e) ? `This link is for another member of this list. You are already in it as ${e.member.name ?? "someone else"}.` : (e as Error).message);
      setBusy(false);
    }
  }

  if (loading) return <main className="muted">Opening the invite…</main>;
  if (!preview) return <main><p className="warn">{loadError ?? "This invite link isn't valid."}</p></main>;
  const { space, invite, member } = preview;

  // Already in, and the link isn't for becoming someone else: nothing to join.
  if (member && space && (!invite?.memberId || invite.memberId === member.id || preview.status !== "ok"))
    return (
      <main>
        <h1>{space.title}</h1>
        <p className="muted">You're already in this list as {member.name}.</p>
        <button onClick={() => navigate(`/l/${spaceId}`)}>Open the list</button>
      </main>
    );
  if (preview.status !== "ok" || !space || !invite) {
    const why = { used: "was already used", revoked: "was revoked", expired: "has expired", ok: "" }[preview.status];
    return (
      <main>
        <h1>This invite link {why}</h1>
        <p className="muted">Ask whoever sent it for a new one.</p>
      </main>
    );
  }

  // In the list as one member, and the link is for another. A device link is somebody's own (it adds a
  // device of theirs), so there's nothing to offer. A claim link may be meant for this person after all:
  // added by name first, they joined as a second person. Then they can switch, knowing what it means.
  // Not the owner: the list would be left with an owner nobody can be, and the space refuses it.
  if (member && invite.memberId) {
    const them = invite.forName ?? "that member";
    const owner = member.role === "owner";
    return (
      <main>
        <h1>{space.title}</h1>
        <p className="warn">
          This link is for another member of this list{invite.kind === "device" ? "" : `, ${them}`}. You are already in it as {member.name}.
        </p>
        {invite.kind === "device" ? (
          <p className="muted">It adds a device for the person who made it, and only they should open it. Nothing has changed here.</p>
        ) : owner ? (
          <p className="muted">
            You are this list's owner, and its owner can't go on as someone else: nobody could delete the list or hand it over afterwards. Nothing has changed here.
          </p>
        ) : (
          <p className="muted">
            If you are {them}, you can go on as {them} on this device. It then stops being {member.name}: what {member.name} added stays under that name, and unless {member.name} is on another
            device too, nobody can be {member.name} here again.
          </p>
        )}
        <div className="row">
          <button onClick={() => navigate(`/l/${spaceId}`)}>{invite.kind === "device" || owner ? "Open the list" : `Stay ${member.name}`}</button>
          {invite.kind !== "device" && !owner && (
            <button disabled={busy} onClick={() => void go(undefined, them)}>
              {busy ? "Switching…" : `Go on as ${them} instead`}
            </button>
          )}
        </div>
        {error && <p className="warn">{error}</p>}
      </main>
    );
  }

  const from = invite.invitedBy ?? "Someone";
  const people = `${space.members} ${space.members === 1 ? "person" : "people"} in it`;

  if (invite.kind === "view")
    return (
      <main>
        <p className="muted">{from} shared a list with you</p>
        <h1>{space.title}</h1>
        <p className="muted">
          {people}. You can watch it live without joining: nobody sees that you're looking, and you won't need a name.
        </p>
        <form onSubmit={go}>
          <button disabled={busy}>{busy ? "Opening…" : "Open"}</button>
        </form>
        {error && <p className="warn">{error}</p>}
      </main>
    );

  return (
    <main>
      <p className="muted">
        {invite.forName ? `Hi ${invite.forName}! ` : ""}
        {from} invited you to
      </p>
      <h1>{space.title}</h1>
      {invite.note && <blockquote className="note">“{invite.note}”</blockquote>}
      <p className="muted">
        {invite.memberId ? `You're already on this list as ${invite.forName}: what's yours there stays yours. ` : ""}
        You'll be able to {CAN[invite.role]}. {people}. No account needed.
      </p>
      <form onSubmit={go}>
        <label className="field">
          Your name in this list
          <input value={shownName} onChange={(e) => setName(e.target.value)} placeholder="e.g. Anna" maxLength={40} autoFocus />
        </label>
        <button disabled={busy || !shownName.trim()}>{busy ? "Joining…" : "Join"}</button>
      </form>
      {error && <p className="warn">Couldn't join: {error}</p>}
    </main>
  );
}
