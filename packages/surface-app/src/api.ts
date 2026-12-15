// The typed client of the Task 6 routes: JSON in and out, same-origin cookies, and the server's plain refusal copy as
// the error message. Replaces Codex's `api` in ui.js, which called the reference server's own endpoints.
// @anchor support: the surface app's typed HTTP client for the /api routes, with the server's refusal copy as its error

/** A refusal from the server: its status and its plain copy (`{ error }`). */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

/** What the app says when the server sent no copy of its own (a dropped connection, a proxy page). */
export const UNREACHABLE = 'The surface could not be reached. Check that it is still running.';

async function request<T>(path: string, init: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, { ...init, credentials: 'same-origin', headers: { Accept: 'application/json', ...init.headers } });
  } catch {
    throw new ApiError(0, UNREACHABLE);
  }
  const json = (res.headers.get('content-type') ?? '').includes('application/json');
  let data: unknown;
  try {
    data = json ? await res.json() : await res.text();
  } catch {
    data = null;
  }
  if (!res.ok) {
    // The server's copy is `{ error }`, or `{ message }` on a gate answer it refused (an AnswerResult sent with 409).
    const body = data !== null && typeof data === 'object' ? (data as { error?: unknown; message?: unknown }) : {};
    const error = typeof body.error === 'string' ? body.error : typeof body.message === 'string' ? body.message : UNREACHABLE;
    throw new ApiError(res.status, error);
  }
  return data as T;
}

export const api = {
  /** GET a path: the JSON value, or the text of a text response (the source viewer's files). */
  get<T>(path: string): Promise<T> {
    return request<T>(path, { method: 'GET' });
  },
  /** POST a JSON body (the server takes only JSON objects). */
  post<T>(path: string, body: unknown): Promise<T> {
    return request<T>(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });
  },
};

export type Api = typeof api;
