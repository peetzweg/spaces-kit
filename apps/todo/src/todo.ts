import { RANK, isPresent, type Member, type Op, type Role } from "spaces-kit/protocol";

/**
 * Everything the todo app adds on top of the kit: its ops, how they fold into state, and who may apply
 * them. The same file runs in the browser (fold) and in the Durable Object (rules).
 *
 *   todo.add     { text }           the op's id is the todo's id
 *   todo.toggle  { id, done }
 *   todo.edit    { id, text }
 *   todo.assign  { id, memberId }   memberId null: nobody
 *   todo.remove  { id }
 *
 * All bodies are version 1. A changed body gets `v: 2`; the rules below refuse versions they don't know,
 * and the fold skips them.
 */

export interface Todo {
  id: string;
  text: string;
  done: boolean;
  by?: string;
  /** Member id of whoever should do it. */
  assignee?: string;
}

export interface TodoState {
  title?: string;
  todos: Todo[];
}

export const todoReducer = {
  initial: { todos: [] } as TodoState,
  apply(state: TodoState, op: Op): TodoState {
    if ((op.v ?? 1) !== 1) return state;
    const b = (op.body ?? {}) as { id?: string; text?: string; done?: boolean; title?: string; memberId?: string | null };
    const patch = (change: Partial<Todo>) => ({ ...state, todos: state.todos.map((t) => (t.id === b.id ? { ...t, ...change } : t)) });
    switch (op.kind) {
      case "space.title":
        return { ...state, title: b.title };
      case "todo.add":
        return { ...state, todos: [...state.todos, { id: op.id, text: String(b.text ?? ""), done: false, by: op.author }] };
      case "todo.toggle":
        return patch({ done: Boolean(b.done) });
      case "todo.edit":
        return patch({ text: String(b.text ?? "") });
      case "todo.assign":
        return patch({ assignee: b.memberId ?? undefined });
      case "todo.remove":
        return { ...state, todos: state.todos.filter((t) => t.id !== b.id) };
      default:
        return state;
    }
  },
};

/** What the rules need to know; the Durable Object answers from its own tables. */
export interface TodoRules {
  author: Member;
  /** Who added a todo; undefined if there's no such todo (any more). */
  addedBy(todoId: string): string | undefined;
  member(id: string): Member | undefined;
}

/**
 * Editors work on any todo but only remove their own; admins and the owner remove anything; viewers
 * only read. A todo can only be given to someone who is in the list (joined, or added by name).
 */
export function canApply(op: Op, rules: TodoRules): boolean | string {
  const { role, id: me } = rules.author;
  if ((op.v ?? 1) !== 1) return "unknown op version; update the app";
  if (RANK[role] < RANK.editor) return false;
  const b = (op.body ?? {}) as { id?: unknown; text?: unknown; done?: unknown; memberId?: unknown };
  const text = typeof b.text === "string" && b.text.trim().length > 0 && b.text.length <= 500;
  const addedBy = typeof b.id === "string" ? rules.addedBy(b.id) : undefined;
  switch (op.kind) {
    case "todo.add":
      return text || "a todo needs some text, at most 500 characters";
    case "todo.edit":
      return addedBy === undefined ? "no such todo" : text || "a todo needs some text, at most 500 characters";
    case "todo.toggle":
      return addedBy === undefined ? "no such todo" : typeof b.done === "boolean";
    case "todo.assign": {
      if (addedBy === undefined) return "no such todo";
      if (b.memberId === null) return true;
      const assignee = typeof b.memberId === "string" ? rules.member(b.memberId) : undefined;
      return (assignee && isPresent(assignee)) || "that person isn't in this list";
    }
    case "todo.remove":
      if (addedBy === undefined) return "no such todo";
      return RANK[role] >= RANK.admin || addedBy === me || "editors can only remove their own todos";
    default:
      return "unknown op kind; update the app";
  }
}

/** The same rule, for greying out buttons. The server decides for real. */
export const mayRemove = (role: Role | undefined, todo: Todo, me: string | undefined) =>
  !role || RANK[role] >= RANK.admin || (RANK[role] >= RANK.editor && (todo.by === undefined || todo.by === me));
