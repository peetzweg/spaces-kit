import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { api, disablePush, enablePush, joinSpace, onSpacesChanged, openSpace, openViewLink, preparePush, pushAvailability, pushWanted, store, type LocalSpace, type PushAvailability, type Reducer, type SpaceClient, type SpaceView } from "./client/index.js";
import type { InvitePreview } from "./protocol.js";

/**
 * A space's state, members and sync status, live. `client.dispatch(kind, body)` changes it. The same
 * object for as long as the view is the same, in every component that asks: it can go in a `useMemo`'s
 * dependencies, and a memoised child given it doesn't render again until the space changes.
 */
export function useSpace<S>(id: string, reducer: Reducer<S>): SpaceView<S> & { client: SpaceClient<S> } {
  const client = openSpace(id, reducer);
  const view = useSyncExternalStore(client.subscribe, client.getView);
  return withClient(view, client);
}

/** One `{ ...view, client }` per view, kept while the view is. */
const together = new WeakMap<object, unknown>();
/** @internal What `useSpace` returns for a view, so it can be checked without rendering. */
export function withClient<S>(view: SpaceView<S>, client: SpaceClient<S>): SpaceView<S> & { client: SpaceClient<S> } {
  let both = together.get(view) as (SpaceView<S> & { client: SpaceClient<S> }) | undefined;
  if (!both || both.client !== client) together.set(view, (both = { ...view, client }));
  return both;
}

/** Every space on this device, newest first; undefined while loading. This is the list of "my spaces". */
export function useSpaces() {
  const [spaces, setSpaces] = useState<LocalSpace[]>();
  const refresh = useCallback(async () => setSpaces((await store.spaces()).sort((a, b) => b.createdAt - a.createdAt)), []);
  useEffect(() => {
    void refresh();
    return onSpacesChanged(() => void refresh());
  }, [refresh]);
  return { spaces, refresh };
}

/**
 * Everything a join screen needs, for any app: what the link is for (fetched without joining), and
 * `accept(name)`, which joins as `name` (or, for a view link, just starts watching; or, with
 * `accept(name, { as })`, as one of the preview's `placeholders`). Nothing is joined
 * until `accept` is called, so a link preview that runs scripts can't use up a single-use link.
 *
 * On a device that's in the space already (`preview.member`), a link for another member
 * (`preview.invite.memberId` isn't `preview.member.id`) is refused: `accept` throws an
 * `OtherMemberError` (`isOtherMember` from `/client`). Only a claim link can be taken anyway, with
 * `accept(name, { switchMember: true })`, after the person said they want to be that member instead.
 * Don't offer that to the owner (`preview.member.role`): it throws, "hand the space over first".
 */
export function useInvite(spaceId: string | undefined, token: string | undefined) {
  const [state, setState] = useState<{ preview?: InvitePreview; error?: string; loading: boolean }>({ loading: true });
  useEffect(() => {
    if (!spaceId || !token) return setState({ loading: false, error: "not an invite link" });
    setState({ loading: true });
    api.preview(spaceId, token).then(
      (r) => setState({ preview: r.preview, loading: false }),
      (e: Error) => setState({ error: e.message, loading: false }),
    );
  }, [spaceId, token]);

  const accept = useCallback(
    async (name?: string, opts?: { as?: string; switchMember?: boolean }) => {
      const p = state.preview;
      if (!spaceId || !token || !p) throw new Error("no invite");
      if (p.invite?.kind === "view") return openViewLink({ spaceId, token }, p.space?.title);
      await joinSpace({ spaceId, token }, name?.trim() || p.member?.name || p.invite?.forName, opts);
    },
    [spaceId, token, state.preview],
  );

  return { ...state, accept };
}

/**
 * Push notifications for one space on this device: whether they can be had (`availability`: once the
 * server has said it sends none, `unsupported`), whether the person asked for them (`wanted`, undefined
 * while loading), and `enable`/`disable`. Call `enable` directly in a button's `onClick`, as the first
 * thing it does: iOS only lets a tap ask for permission.
 */
export function usePush(spaceId: string) {
  const [availability, setAvailability] = useState<PushAvailability>(() => pushAvailability());
  const [wanted, setWanted] = useState<boolean>();
  useEffect(() => {
    let live = true;
    setWanted(undefined);
    // The service worker and the server's key, ready before the tap; and whether the server sends pushes at all.
    void preparePush()
      .catch(() => {})
      .then(() => live && setAvailability(pushAvailability()));
    void pushWanted(spaceId).then((w) => live && setWanted(w));
    return () => {
      live = false;
    };
  }, [spaceId]);
  const enable = useCallback(() => {
    const result = enablePush(spaceId);
    result.then(
      (r) => {
        setAvailability(pushAvailability());
        if (r === "on" || r === "failed") setWanted(true);
        if (r === "unsupported") setWanted(false);
      },
      () => setAvailability(pushAvailability()),
    );
    return result;
  }, [spaceId]);
  const disable = useCallback(async () => {
    await disablePush(spaceId);
    setWanted(false);
  }, [spaceId]);
  return { availability, wanted, enable, disable };
}
