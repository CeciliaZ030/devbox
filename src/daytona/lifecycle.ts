// https://www.daytona.com/docs/api/daytona/sandboxes
type Fetch = (url: string, init: RequestInit) => Promise<Response>;
export type Sandbox = { id: string; status: string; name?: string; managed?: boolean; requestId?: string };
export type CreateSandbox = {
  name: string;
  image: string;
  timeoutSeconds: number;
  /** Keep across retries. Choose a new ID to rebuild a deleted box. */
  requestId: string;
  waitEnrollment?: boolean;
};

function sandbox(value: unknown): Sandbox {
  const { id, status, name, labels } = (value ?? {}) as Sandbox & { labels?: Record<string, string> };
  if (!id || typeof id !== "string" || !status || typeof status !== "string") {
    throw new Error("Invalid Daytona sandbox response");
  }
  // Create also returns an access token. Never expose the raw response.
  const box: Sandbox = { id, status };
  if (typeof name === "string") box.name = name;
  if (labels?.managed_by === "devbox") {
    box.managed = true;
    if (typeof labels.request_id === "string") box.requestId = labels.request_id;
  }
  return box;
}

function path(id: string): string {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/.test(id) || id === "search") {
    throw new Error("Invalid Daytona sandbox ID");
  }
  return "/" + encodeURIComponent(id);
}

/** Writes are asynchronous. Use get(id) for current state, not the search index. */
export class DaytonaLifecycle {
  #key: string;
  constructor(apiKey: string, private readonly send: Fetch) {
    if (!apiKey.trim()) throw new Error("Missing Daytona API key");
    this.#key = apiKey;
  }

  private async request(method: string, suffix: string, body?: object): Promise<unknown> {
    const response = await this.send("https://api.daytona.com/sandboxes" + suffix, {
      method, redirect: "error", signal: AbortSignal.timeout(30_000),
      headers: { Authorization: "Bearer " + this.#key, "Content-Type": "application/json" },
      body: body && JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`Daytona ${method} failed (HTTP ${response.status})`);
    return response.json();
  }

  async create({ name, image, timeoutSeconds, requestId, waitEnrollment }: CreateSandbox): Promise<Sandbox> {
    if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(name) || !image.trim() ||
        !Number.isSafeInteger(timeoutSeconds) || timeoutSeconds < 1 ||
        !/^[a-zA-Z0-9_.:-]{1,200}$/.test(requestId)) {
      throw new Error("Invalid Daytona create parameters");
    }
    return sandbox(await this.request("POST", "", {
      name, image, persistent: true, spot: false,
      ...(waitEnrollment ? { env: { DEVBOX_WAIT_ENROLLMENT: "1" } } : {}),
      labels: { managed_by: "devbox", request_id: requestId },
      idempotency_key: `devbox:${name}:${requestId}`,
      lifecycle_policy: {
        timeout_seconds: timeoutSeconds, on_timeout: "stop",
        idle_expiry_seconds: -1, on_idle_timeout: "stop", wake_on_request: false,
      },
    }));
  }

  async list(): Promise<Sandbox[]> {
    const boxes: Sandbox[] = [];
    const seen = new Set<string>();
    let cursor = "";
    do {
      const query = cursor ? "?cursor=" + encodeURIComponent(cursor) : "";
      const page = await this.request("GET", "/search" + query) as {
        sandboxes: unknown[]; next_cursor?: string | null;
      };
      boxes.push(...page.sandboxes.map(sandbox));
      cursor = page.next_cursor ?? "";
      if (typeof cursor !== "string" || seen.has(cursor)) throw new Error("Invalid Daytona cursor");
      seen.add(cursor);
    } while (cursor);
    return boxes;
  }

  private async target(method: string, id: string, action = ""): Promise<Sandbox> {
    const box = sandbox(await this.request(method, path(id) + action));
    if (box.id !== id) throw new Error("Daytona sandbox ID mismatch");
    return box;
  }

  async get(id: string): Promise<Sandbox> {
    return this.target("GET", id);
  }

  async wait(id: string, status: "running" | "stopped" | "deleted"): Promise<Sandbox> {
    const until = Date.now() + 300_000;
    do {
      const box = await this.target("GET", id, `?wait_exact=${status}&timeout_ms=20000`);
      if (box.status === status) return box;
      if (["failed", "lost", "deleted"].includes(box.status)) break;
      await Bun.sleep(500);
    } while (Date.now() < until);
    throw new Error(`Daytona ${id} did not reach ${status}`);
  }

  async stop(id: string): Promise<Sandbox> {
    return this.target("POST", id, "/stop");
  }

  async resume(id: string): Promise<Sandbox> {
    const box = await this.get(id);
    if (box.status === "running") return box;
    // Calling start on a paused Linux box discards its saved processes.
    if (box.status === "paused") return this.target("POST", id, "/resume");
    if (box.status === "stopped") return this.target("POST", id, "/start");
    throw new Error("Daytona sandbox is not resumable");
  }

  async done(id: string): Promise<Sandbox> {
    return this.target("DELETE", id);
  }
}
