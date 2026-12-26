import { useCallback, useEffect, useRef, useState } from "react";

/** An answer of the server that is not what was asked for. The message is written for people. */
export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

let csrf = "";
export const setCsrf = (token: string | null): void => void (csrf = token ?? "");

export async function call<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/api/web${path}`, {
      method,
      headers: { ...(method !== "GET" && { "X-CSRF-Token": csrf }), ...(body !== undefined && { "Content-Type": "application/json" }) },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
  } catch {
    throw new ApiError(0, "The server cannot be reached.");
  }
  const answer = (await response.json().catch(() => ({}))) as { error?: string };
  if (!response.ok) {
    // The session has ended. The page starts again with the login.
    if (response.status === 401 && path !== "/login") window.dispatchEvent(new Event("logged-out"));
    throw new ApiError(response.status, answer.error ?? `The server answered with ${response.status}.`);
  }
  return answer as T;
}

/** The last answers, so that going back shows something at once. */
const answers = new Map<string, unknown>();

export interface Query<T> {
  data: T | undefined;
  error: ApiError | undefined;
  /** The data is from an earlier question, and the answer to the current one is on its way. */
  waiting: boolean;
  /** The data is the answer to the current question, and not what was remembered from last time. */
  fresh: boolean;
  reload(): Promise<void>;
}

export function useQuery<T>(path: string | null): Query<T> {
  const [state, setState] = useState<{ path: string | null; data?: T; error?: ApiError }>({ path: null });
  const current = useRef(path);
  current.current = path;

  const reload = useCallback(async () => {
    if (path === null) return;
    try {
      const data = await call<T>("GET", path);
      if (answers.size > 100) answers.clear();
      answers.set(path, data);
      // An answer that comes too late must not replace the one to a newer question.
      if (current.current === path) setState({ path, data });
    } catch (error) {
      if (current.current === path) setState((before) => ({ path, error: error as ApiError, ...(before.path === path && before.data !== undefined && { data: before.data }) }));
    }
  }, [path]);

  useEffect(() => void reload(), [reload]);

  const fresh = state.path === path;
  const known = path === null ? undefined : (answers.get(path) as T | undefined);
  return { data: fresh ? state.data : (known ?? state.data), error: fresh ? state.error : undefined, waiting: !fresh && known === undefined, fresh, reload };
}

/** Calls back when something in the project has changed. */
export function useLive(project: string, changed: () => void): void {
  const callback = useRef(changed);
  callback.current = changed;
  useEffect(() => {
    const source = new EventSource(`/api/live?project=${encodeURIComponent(project)}`);
    source.onmessage = () => callback.current();
    return () => source.close();
  }, [project]);
}
