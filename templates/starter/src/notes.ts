import { RANK, type Member, type Op } from "spaces-kit/protocol";

/**
 * The app's own part: its ops, how they fold into state (in the browser), and who may apply them (in
 * the Durable Object). Replace it with yours.
 *
 *   note.add     { text }   the op's id is the note's id
 *   note.remove  { id }
 */

export interface Note {
  id: string;
  text: string;
  by?: string;
}

export const notesReducer = {
  initial: [] as Note[],
  apply(notes: Note[], op: Op): Note[] {
    // Skip versions and kinds this build doesn't know: a newer client may have written them.
    if ((op.v ?? 1) !== 1) return notes;
    const b = (op.body ?? {}) as { id?: string; text?: string };
    switch (op.kind) {
      case "note.add":
        return [...notes, { id: op.id, text: String(b.text ?? ""), by: op.author }];
      case "note.remove":
        return notes.filter((n) => n.id !== b.id);
      default:
        return notes;
    }
  },
};

/** Editors add notes and remove their own; admins remove any. `authorOf` finds who wrote an earlier op. */
export function canApply(op: Op, author: Member, authorOf: (opId: string) => string | undefined): boolean | string {
  if ((op.v ?? 1) !== 1) return "unknown op version; update the app";
  if (RANK[author.role] < RANK.editor) return false;
  const b = (op.body ?? {}) as { id?: unknown; text?: unknown };
  switch (op.kind) {
    case "note.add":
      return (typeof b.text === "string" && b.text.trim().length > 0 && b.text.length <= 2000) || "a note needs some text";
    case "note.remove":
      return RANK[author.role] >= RANK.admin || (typeof b.id === "string" && authorOf(b.id) === author.id) || "you can only remove your own notes";
    default:
      return "unknown op kind; update the app";
  }
}
