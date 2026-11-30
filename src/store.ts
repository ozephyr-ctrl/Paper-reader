import { MAX_STORED_MESSAGES } from "./types";
import type { ChatTurn, PaperSession } from "./types";

const SAVE_DEBOUNCE_MS = 600;
const MAX_MESSAGE_CHARS = 20000;
const MAX_REASONING_CHARS = 20000;
const MAX_SESSIONS = 60;

type TimerHandle = ReturnType<typeof setTimeout>;

/**
 * Per-PDF session store with debounced persistence.
 *
 * Obsidian-free: persistence is delegated to the `save` callback, which the
 * plugin wires to `saveData`. Sessions keep only the most recent 40 messages
 * (20k chars each), and at most 60 papers are retained.
 */
export class SessionStore {
  private readonly data: Record<string, PaperSession>;
  private readonly save: () => void;
  private readonly now: () => number;

  private timer: TimerHandle | null = null;
  private dirty = false;

  constructor(
    data: { sessions: Record<string, PaperSession> },
    save: () => void,
    now: () => number = () => Date.now(),
  ) {
    this.data = data.sessions ?? {};
    this.save = save;
    this.now = now;
  }

  get(filePath: string): PaperSession {
    const existing = this.data[filePath];
    if (existing) return existing;

    const session: PaperSession = {
      filePath,
      lastPage: 1,
      scrollTop: 0,
      messages: [],
      updatedAt: this.now(),
    };
    this.data[filePath] = session;
    this.pruneSessions();
    this.scheduleSave();
    return session;
  }

  patch(filePath: string, patch: Partial<Omit<PaperSession, "filePath">>): void {
    const session = this.get(filePath);
    const { messages, updatedAt } = patch;

    Object.assign(session, patch);

    if (messages !== undefined) {
      session.messages = normalizeMessages(messages);
    } else if (!Array.isArray(session.messages)) {
      session.messages = [];
    }

    session.updatedAt = updatedAt ?? this.now();
    this.pruneSessions();
    this.scheduleSave();
  }

  setMessages(filePath: string, messages: ChatTurn[]): void {
    const session = this.get(filePath);
    session.messages = normalizeMessages(messages);
    session.updatedAt = this.now();
    this.pruneSessions();
    this.scheduleSave();
  }

  recent(limit: number): PaperSession[] {
    if (!Number.isFinite(limit) || limit <= 0) return [];
    return Object.values(this.data)
      .slice()
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
      .slice(0, Math.floor(limit));
  }

  toJSON(): Record<string, PaperSession> {
    return this.data;
  }

  /** Persist immediately if there is a pending change. */
  flush(): void {
    this.clearTimer();
    if (!this.dirty) return;
    this.dirty = false;
    this.save();
  }

  private scheduleSave(): void {
    this.dirty = true;
    this.clearTimer();
    this.timer = this.setTimer(() => {
      this.timer = null;
      if (!this.dirty) return;
      this.dirty = false;
      this.save();
    }, SAVE_DEBOUNCE_MS);
  }

  private clearTimer(): void {
    if (this.timer === null) return;
    if (typeof window !== "undefined" && typeof window.clearTimeout === "function") {
      window.clearTimeout(this.timer);
    } else {
      clearTimeout(this.timer);
    }
    this.timer = null;
  }

  private setTimer(fn: () => void, ms: number): TimerHandle {
    if (typeof window !== "undefined" && typeof window.setTimeout === "function") {
      return window.setTimeout(fn, ms) as unknown as TimerHandle;
    }
    return setTimeout(fn, ms);
  }

  private pruneSessions(): void {
    const keys = Object.keys(this.data);
    if (keys.length <= MAX_SESSIONS) return;

    keys.sort((a, b) => (this.data[a].updatedAt ?? 0) - (this.data[b].updatedAt ?? 0));
    const drop = keys.length - MAX_SESSIONS;
    for (let i = 0; i < drop; i += 1) {
      delete this.data[keys[i]];
    }
  }
}

function normalizeMessages(messages: ChatTurn[]): ChatTurn[] {
  const list = Array.isArray(messages) ? messages : [];
  return list.slice(-MAX_STORED_MESSAGES).map((turn) => {
    const content =
      typeof turn.content === "string" && turn.content.length > MAX_MESSAGE_CHARS
        ? turn.content.slice(0, MAX_MESSAGE_CHARS)
        : turn.content;
    const reasoning =
      typeof turn.reasoning === "string" && turn.reasoning.length > MAX_REASONING_CHARS
        ? turn.reasoning.slice(0, MAX_REASONING_CHARS)
        : turn.reasoning;
    return { ...turn, content, reasoning };
  });
}
