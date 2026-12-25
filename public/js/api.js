export const FUSION_TOKEN =
  document.querySelector('meta[name="fusion-token"]')?.getAttribute("content") || "";

export function projectUrl(url) {
  const project = new URLSearchParams(location.search).get("project");
  if (!project) return url;
  const path = new URL(url, location.origin);
  path.searchParams.set("project",project);
  return path.pathname + path.search;
}

export function apiFetch(url, init = {}) {
  const headers = new Headers(init.headers || {});
  if (FUSION_TOKEN && !headers.has("X-Fusion-Token")) {
    headers.set("X-Fusion-Token", FUSION_TOKEN);
  }
  const owner = document.querySelector('meta[name="fusion-owner"]')?.content;
  if (owner) headers.set("X-Fusion-Owner", owner);
  return fetch(projectUrl(url), { ...init, headers });
}

export function apiJson(url, method, body) {
  return apiFetch(url, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}
