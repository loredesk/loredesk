export interface ApiOptions {
  method?: string;
  actor?: string;
  body?: unknown;
}

let seq = 0;

export function uid(prefix: string): string {
  seq += 1;
  return `${prefix}-${Date.now().toString(36)}-${seq}`;
}

export async function apiFetch(
  baseUrl: string,
  path: string,
  opts: ApiOptions = {},
): Promise<Response> {
  const headers: Record<string, string> = {
    Origin: baseUrl,
    "x-loredesk-actor": opts.actor ?? "human:local",
  };
  let body: string | undefined;
  if (opts.body !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(opts.body);
  }
  const init: RequestInit = {
    method: opts.method ?? "GET",
    headers,
  };
  if (body !== undefined) {
    init.body = body;
  }
  return fetch(`${baseUrl}${path}`, init);
}

export async function apiJson<T = Record<string, unknown>>(
  baseUrl: string,
  path: string,
  opts: ApiOptions = {},
): Promise<{ status: number; data: T }> {
  const res = await apiFetch(baseUrl, path, opts);
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: res.status, data: data as T };
}

export async function seedTask(
  baseUrl: string,
  payload: Record<string, unknown>,
  actor = "agent:e2e-worker",
): Promise<{ id: string; state: string }> {
  const { status, data } = await apiJson<{ id: string; state: string }>(baseUrl, "/api/v1/tasks", {
    method: "POST",
    actor,
    body: payload,
  });
  if (status !== 201 && status !== 200) {
    throw new Error(`seedTask failed (${status}): ${JSON.stringify(data)}`);
  }
  return data;
}

export async function patchTask(
  baseUrl: string,
  taskId: string,
  payload: Record<string, unknown>,
  actor = "human:local",
): Promise<{ status: number; data: Record<string, unknown> }> {
  return apiJson(baseUrl, `/api/v1/tasks/${encodeURIComponent(taskId)}`, {
    method: "PATCH",
    actor,
    body: payload,
  });
}

export async function seedConcept(
  baseUrl: string,
  id: string,
  payload: {
    title: string;
    body: string;
    type?: string;
    description?: string;
    tags?: string[];
    status?: "published" | "draft" | "archived";
  },
  actor = "human:local",
): Promise<{ id: string; version: number }> {
  const encodedId = id
    .split("/")
    .map((s) => encodeURIComponent(s))
    .join("/");
  const { status, data } = await apiJson<{ id: string; version: number }>(
    baseUrl,
    `/api/v1/concepts/${encodedId}`,
    {
      method: "PUT",
      actor,
      body: {
        type: payload.type ?? "Concept",
        ...payload,
      },
    },
  );
  if (status !== 200 && status !== 201) {
    throw new Error(`seedConcept failed (${status}): ${JSON.stringify(data)}`);
  }
  return data;
}

export async function seedProject(
  baseUrl: string,
  payload: { slug: string; title: string; goal?: string; description?: string; kinds?: string[] },
  actor = "human:local",
): Promise<{ id: string }> {
  const { status, data } = await apiJson<{ id: string }>(baseUrl, "/api/v1/projects", {
    method: "POST",
    actor,
    body: {
      slug: payload.slug,
      title: payload.title,
      goal: payload.goal ?? payload.description ?? `Goal for ${payload.title}`,
      ...(payload.kinds ? { kinds: payload.kinds } : {}),
    },
  });
  if (status !== 201 && status !== 200) {
    throw new Error(`seedProject failed (${status}): ${JSON.stringify(data)}`);
  }
  return data;
}

export async function completeTask(
  baseUrl: string,
  taskId: string,
  result = "Completed in E2E.",
  actor = "human:local",
): Promise<{ status: number; data: Record<string, unknown> }> {
  await apiJson(baseUrl, "/api/v1/tasks/claim", {
    method: "POST",
    actor,
    body: { id: taskId },
  });
  return patchTask(baseUrl, taskId, { state: "done", result }, actor);
}
