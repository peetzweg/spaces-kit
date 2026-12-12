import { useEffect, useState, type FormEvent } from "react";
import { acceptTransfer, createLocalSpace, createTransferLink, inviteFromLocation, isOtherMember, lastName, shareSpace, transferFromLocation } from "spaces-kit/client";
import { useInvite, useSpace, useSpaces } from "spaces-kit/react";
import { RANK } from "spaces-kit/protocol";
import { renderSVG } from "uqr";
import { notesReducer } from "./notes";

/** Four screens: every space on this device, one space, joining from an invite link, and arriving from another device. */
export function App() {
  const [path, setPath] = useState(location.pathname + location.hash);
  useEffect(() => {
    const on = () => setPath(location.pathname + location.hash);
    addEventListener("popstate", on);
    return () => removeEventListener("popstate", on);
  }, []);
  const invite = inviteFromLocation();
  const space = path.match(/^\/s\/([\w-]+)/)?.[1];
  const passes = transferFromLocation();
  return invite ? <Join {...invite} /> : passes ? <Arrive passes={passes} /> : space ? <Space key={space} id={space} /> : <Home />;
}

function go(to: string) {
  history.pushState(null, "", to);
  dispatchEvent(new PopStateEvent("popstate"));
}

function Home() {
  const { spaces } = useSpaces();
  return (
    <main>
      <h1>My spaces</h1>
      {/* Created on this device only. Nothing reaches the server until it's shared. */}
      <button onClick={async () => go(`/s/${(await createLocalSpace("Notes")).id}`)}>New space</button>
      <ul>
        {spaces?.map((s) => (
          <li key={s.id}>
            <a href={`/s/${s.id}`}>{s.title}</a> ({s.shared ? (s.role ?? "shared") : "on this device"})
          </li>
        ))}
      </ul>
      {spaces?.some((s) => s.shared && s.key) && <OtherDevice />}
    </main>
  );
}

/**
 * How people get their spaces onto a second phone, the installed app, or the CLI in `cli/`: a link that
 * works once, for an hour. The other device joins as the same member, with a key of its own.
 */
function OtherDevice({ spaceId }: { spaceId?: string }) {
  const [url, setUrl] = useState<string>();
  const [failed, setFailed] = useState<string>();
  // The server may refuse (links made too fast) or be out of reach: its sentence, where the link would be.
  const make = () => createTransferLink({ spaceId }).then((made) => (setFailed(undefined), setUrl(made.url)), (e: Error) => setFailed(e.message));
  return (
    <section>
      <h2>Use on another device or CLI</h2>
      <button onClick={() => void make()}>Make a link</button>
      {failed && <p>{failed}</p>}
      {url && (
        <>
          <input readOnly value={url} onFocus={(e) => e.target.select()} />
          <button onClick={() => void navigator.clipboard?.writeText(url)}>Copy</button>
          <img alt="The link as a QR code" width={180} height={180} src={`data:image/svg+xml,${encodeURIComponent(renderSVG(url, { border: 2 }))}`} />
          <p>
            Open it on the other device, or paste it into the CLI: <code>pnpm cli link '…'</code>
          </p>
        </>
      )}
    </section>
  );
}

/**
 * The other end of that link. A press, not on page load, so a link preview can't use it up. It only
 * adds: a space this device is in already stays as it is, and a link someone else made for a space
 * you're both in is refused (`otherMember`), so it can't turn this device into its sender.
 */
function Arrive({ passes }: { passes: NonNullable<ReturnType<typeof transferFromLocation>> }) {
  const [result, setResult] = useState<string>();
  async function add() {
    const { added, otherMember } = await acceptTransfer(passes);
    setResult(`Added ${added} of ${passes.length}.${otherMember.length ? ` ${otherMember.length} not added: this link is for another member of a space you are already in. Nothing changed there.` : ""}`);
  }
  return (
    <main>
      <h1>Add spaces to this device</h1>
      <p>Use this link only if you made it yourself, on another device of yours.</p>
      {result ?? <button onClick={() => void add()}>Add {passes.length}</button>}
      {result && <a href="/">Show them</a>}
    </main>
  );
}

function Space({ id }: { id: string }) {
  const { space, state: notes, members, status, pending, rejected, client } = useSpace(id, notesReducer);
  const [text, setText] = useState("");
  const [name, setName] = useState(lastName.get);
  const [link, setLink] = useState<string>();
  const [refused, setRefused] = useState<string>();
  if (status === "loading") return <main>Loading…</main>;
  if (!space) return <main>This space isn't on this device.</main>;
  const role = space.shared ? (space.role ?? "viewer") : "owner";
  const nameOf = (memberId?: string) => members.find((m) => m.id === memberId)?.name || "you";

  function add(e: FormEvent) {
    e.preventDefault();
    // Stored and shown at once; sent when there's a connection.
    if (text.trim()) void client.dispatch("note.add", { text: text.trim() });
    setText("");
  }

  return (
    <main>
      <a href="/">← all spaces</a>
      <h1>{space.title}</h1>
      <p>
        {status}
        {pending > 0 && `, ${pending} to sync`}
      </p>
      {RANK[role] >= RANK.editor && (
        <form onSubmit={add}>
          <input value={text} onChange={(e) => setText(e.target.value)} placeholder="Add a note…" />
          <button>Add</button>
        </form>
      )}
      <ul>
        {notes.map((n) => (
          <li key={n.id}>
            {n.text} <small>{nameOf(n.by)}</small> <button onClick={() => void client.dispatch("note.remove", { id: n.id })}>×</button>
          </li>
        ))}
      </ul>
      {rejected.map((r) => (
        <p key={r.id}>
          The server refused {r.kind}: {r.reason} <button onClick={() => void client.dismissRejected(r.id)}>ok</button>
        </p>
      ))}
      {RANK[role] >= RANK.admin && (
        <section>
          <h2>Invite</h2>
          {!space.shared && <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Your name in this space" />}
          {/* The first share puts the space on the server; `name` is how the others will see you. */}
          {/* A link can be refused: you have as many that still work as a member may, the space is full, */}
          {/* or you've made three spaces this hour. The server says which, in a sentence to show. */}
          <button onClick={() => void shareSpace(id, { name, role: "editor", kind: "personal" }).then((made) => (setRefused(undefined), setLink(made.url)), (e: Error) => setRefused(e.message))}>
            Make invite link
          </button>
          {refused && <p>{refused}</p>}
          {link && <input readOnly value={link} onFocus={(e) => e.target.select()} />}
        </section>
      )}
      {space.shared && space.key && <OtherDevice spaceId={id} />}
    </main>
  );
}

function Join({ spaceId, token }: { spaceId: string; token: string }) {
  const { preview, loading, error, accept } = useInvite(spaceId, token);
  const [name, setName] = useState(lastName.get);
  const [failed, setFailed] = useState<string>();
  if (loading) return <main>Opening the invite…</main>;
  if (!preview?.space || preview.status !== "ok") return <main>{error ?? `This invite link ${preview?.member ? "is for a space you're already in" : "no longer works"}.`}</main>;
  // In the space as one member, and the link is for another (someone else's device link, or a claim
  // link): the kit refuses it, so say so instead of offering a button. (To let people switch with a
  // claim link, see `accept(name, { switchMember: true })` and what the todo app says before it.)
  const otherMember = (name = "someone else") => `This link is for another member of this space. You are already in it as ${name}.`;
  if (preview.member && preview.invite?.memberId && preview.invite.memberId !== preview.member.id)
    return (
      <main>
        <p>{otherMember(preview.member.name)}</p>
        <a href={`/s/${spaceId}`}>Open the space</a>
      </main>
    );
  return (
    <main>
      <p>{preview.invite?.invitedBy} invited you to</p>
      <h1>{preview.space.title}</h1>
      {/* Joining needs a press, so a link preview that runs scripts can't use up the invite. */}
      <form onSubmit={(e) => (e.preventDefault(), accept(name).then(() => go(`/s/${spaceId}`), (err: Error) => setFailed(isOtherMember(err) ? otherMember(err.member.name) : err.message)))}>
        {preview.invite?.kind !== "view" && <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Your name in this space" />}
        <button>{preview.invite?.kind === "view" ? "Open" : "Join"}</button>
      </form>
      {failed && <p>{failed}</p>}
    </main>
  );
}
