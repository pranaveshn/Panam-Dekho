import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  Lock,
  Play,
  Search,
  Server,
  Shield,
  Terminal,
  X,
} from 'lucide-react';

interface OpenApiMedia {
  schema?: Record<string, unknown>;
  example?: unknown;
}

interface OpenApiResponse {
  description?: string;
  content?: Record<string, OpenApiMedia>;
}

interface OpenApiOperation {
  tags?: string[];
  summary?: string;
  description?: string;
  security?: Array<Record<string, string[]>>;
  requestBody?: {
    required?: boolean;
    content?: Record<string, OpenApiMedia>;
  };
  responses?: Record<string, OpenApiResponse>;
  'x-server-type'?: 'site' | 'cloud';
  'x-convex-type'?: 'query' | 'mutation' | 'action';
  'x-convex-path'?: string;
}

interface OpenApiSpec {
  openapi: string;
  info: {
    title: string;
    version: string;
    description?: string;
  };
  servers?: Array<{ url: string; description?: string }>;
  tags?: Array<{ name: string; description?: string }>;
  paths: Record<string, Record<string, OpenApiOperation>>;
}

interface EndpointEntry {
  id: string;
  method: string;
  path: string;
  tag: string;
  operation: OpenApiOperation;
  requiresAuth: boolean;
}

interface LiveResponse {
  status: number;
  statusText: string;
  durationMs: number;
  body: string;
  ok: boolean;
}

const DEFAULT_CLOUD_URL = (
  import.meta.env.VITE_CONVEX_URL || 'https://quaint-camel-693.convex.cloud'
).replace(/\/+$/, '');

const DEFAULT_SITE_URL = (
  import.meta.env.VITE_CONVEX_SITE_URL ||
  DEFAULT_CLOUD_URL.replace('.convex.cloud', '.convex.site')
).replace(/\/+$/, '');

function isAllowedServerUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return (
      u.protocol === 'https:' ||
      (u.protocol === 'http:' &&
        (u.hostname === 'localhost' || u.hostname === '127.0.0.1'))
    );
  } catch {
    return false;
  }
}

function getMethodBadgeClasses(method: string): string {
  switch (method.toUpperCase()) {
    case 'GET':
      return 'bg-[#05DF72] text-[#121212]';
    case 'POST':
      return 'bg-[#0066FF] text-white';
    case 'PUT':
    case 'PATCH':
      return 'bg-[#FF8800] text-[#121212]';
    case 'DELETE':
      return 'bg-[#FF4343] text-white';
    default:
      return 'bg-[#121212] text-white';
  }
}

function getConvexBadgeClasses(kind?: string): string {
  switch (kind) {
    case 'query':
      return 'bg-[#2EE59D] text-[#121212]';
    case 'mutation':
      return 'bg-[#FFE600] text-[#121212]';
    case 'action':
      return 'bg-[#9B51E0] text-white';
    default:
      return 'bg-[#00F0FF] text-[#121212]';
  }
}

export default function ApiDocsPage() {
  const [spec, setSpec] = useState<OpenApiSpec | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [activeTag, setActiveTag] = useState<string>('ALL');
  const [expandedId, setExpandedId] = useState<string | null>('POST:/api/auth/gate');

  const [siteBaseUrl, setSiteBaseUrl] = useState(DEFAULT_SITE_URL);
  const [cloudBaseUrl, setCloudBaseUrl] = useState(DEFAULT_CLOUD_URL);
  const [bearerToken, setBearerToken] = useState('');
  const [isAuthModalOpen, setIsAuthModalOpen] = useState(false);
  const [draftToken, setDraftToken] = useState('');

  const [draftBodies, setDraftBodies] = useState<Record<string, string>>({});
  const [loadingMap, setLoadingMap] = useState<Record<string, boolean>>({});
  const [responses, setResponses] = useState<Record<string, LiveResponse>>({});
  const [copiedId, setCopiedId] = useState<string | null>(null);

  useEffect(() => {
    document.title = 'Panam Dekho API Docs — Swagger / OpenAPI 3.0.3';
    fetch('/openapi.json')
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<OpenApiSpec>;
      })
      .then((data) => {
        setSpec(data);
      })
      .catch((err) => {
        setLoadError(err instanceof Error ? err.message : 'Failed to load /openapi.json');
      });
  }, []);

  const endpoints = useMemo<EndpointEntry[]>(() => {
    if (!spec) return [];
    const list: EndpointEntry[] = [];
    for (const [path, methods] of Object.entries(spec.paths)) {
      for (const [method, operation] of Object.entries(methods)) {
        const upper = method.toUpperCase();
        if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(upper)) continue;
        const tag = operation.tags?.[0] || 'General';
        list.push({
          id: `${upper}:${path}`,
          method: upper,
          path,
          tag,
          operation,
          requiresAuth: Boolean(operation.security && operation.security.length > 0),
        });
      }
    }
    return list;
  }, [spec]);

  const tags = useMemo(() => {
    if (!spec) return [];
    const declared = (spec.tags || []).map((t) => t.name);
    const seen = new Set(declared);
    for (const ep of endpoints) {
      if (!seen.has(ep.tag)) {
        declared.push(ep.tag);
        seen.add(ep.tag);
      }
    }
    return declared;
  }, [spec, endpoints]);

  const filteredEndpoints = useMemo(() => {
    const q = search.trim().toLowerCase();
    return endpoints.filter((ep) => {
      if (activeTag !== 'ALL' && ep.tag !== activeTag) return false;
      if (!q) return true;
      return (
        ep.path.toLowerCase().includes(q) ||
        ep.method.toLowerCase().includes(q) ||
        ep.tag.toLowerCase().includes(q) ||
        (ep.operation.summary || '').toLowerCase().includes(q) ||
        (ep.operation.description || '').toLowerCase().includes(q) ||
        (ep.operation['x-convex-path'] || '').toLowerCase().includes(q)
      );
    });
  }, [endpoints, activeTag, search]);

  const groupedByTag = useMemo(() => {
    const map = new Map<string, EndpointEntry[]>();
    for (const ep of filteredEndpoints) {
      const group = map.get(ep.tag) || [];
      group.push(ep);
      map.set(ep.tag, group);
    }
    return Array.from(map.entries());
  }, [filteredEndpoints]);

  function getDefaultBody(ep: EndpointEntry): string {
    const example = ep.operation.requestBody?.content?.['application/json']?.example;
    if (example !== undefined) {
      return JSON.stringify(example, null, 2);
    }
    return '{}';
  }

  function resolveTargetRequest(ep: EndpointEntry): {
    url: string;
    method: string;
    body?: string;
    displayPath: string;
  } {
    const convexPath = ep.operation['x-convex-path'];
    const convexType = ep.operation['x-convex-type'];
    const serverType = ep.operation['x-server-type'] || (convexType ? 'cloud' : 'site');
    const base = (serverType === 'cloud' ? cloudBaseUrl : siteBaseUrl).replace(/\/+$/, '');
    const rawBody = draftBodies[ep.id] ?? getDefaultBody(ep);

    if (convexPath && convexType) {
      let parsedArgs: unknown = {};
      try {
        parsedArgs = JSON.parse(rawBody || '{}');
      } catch {
        parsedArgs = {};
      }
      return {
        url: `${base}/api/${convexType}`,
        method: 'POST',
        body: JSON.stringify({ path: convexPath, args: parsedArgs, format: 'json' }, null, 2),
        displayPath: `/api/${convexType} -> ${convexPath}`,
      };
    }

    return {
      url: `${base}${ep.path}`,
      method: ep.method,
      body: ep.method === 'GET' ? undefined : rawBody,
      displayPath: ep.path,
    };
  }

  function buildCurl(ep: EndpointEntry): string {
    const req = resolveTargetRequest(ep);
    const parts = [`curl -X ${req.method} "${req.url}"`];
    if (req.method !== 'GET') {
      parts.push(`-H "Content-Type: application/json"`);
    }
    if (ep.requiresAuth && bearerToken.trim()) {
      parts.push(`-H "Authorization: Bearer ${bearerToken.trim()}"`);
    } else if (ep.requiresAuth) {
      parts.push(`-H "Authorization: Bearer <YOUR_CONVEX_JWT>"`);
    }
    if (req.body !== undefined) {
      const compact = req.body.replace(/\s+/g, ' ').replace(/'/g, "'\\''");
      parts.push(`-d '${compact}'`);
    }
    return parts.join(' \\\n  ');
  }

  async function handleCopy(key: string, text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(key);
      window.setTimeout(() => setCopiedId((prev) => (prev === key ? null : prev)), 1800);
    } catch {
      // Clipboard API may be unavailable on non-secure contexts
    }
  }

  async function handleExecute(ep: EndpointEntry) {
    const req = resolveTargetRequest(ep);
    if (!isAllowedServerUrl(req.url)) {
      setResponses((prev) => ({
        ...prev,
        [ep.id]: {
          status: 0,
          statusText: 'Blocked URL',
          durationMs: 0,
          body: 'Only https:// URLs (or http://localhost) are allowed.',
          ok: false,
        },
      }));
      return;
    }

    if (ep.method !== 'GET' && !ep.operation['x-convex-path']) {
      try {
        JSON.parse(draftBodies[ep.id] ?? getDefaultBody(ep));
      } catch {
        setResponses((prev) => ({
          ...prev,
          [ep.id]: {
            status: 0,
            statusText: 'Invalid JSON',
            durationMs: 0,
            body: 'Request body must be valid JSON before executing.',
            ok: false,
          },
        }));
        return;
      }
    }

    setLoadingMap((prev) => ({ ...prev, [ep.id]: true }));
    const started = performance.now();
    try {
      const headers: Record<string, string> = {};
      if (req.method !== 'GET') headers['Content-Type'] = 'application/json';
      if (bearerToken.trim()) headers['Authorization'] = `Bearer ${bearerToken.trim()}`;

      const res = await fetch(req.url, {
        method: req.method,
        headers,
        body: req.body,
      });
      const text = await res.text();
      let formatted = text;
      try {
        formatted = JSON.stringify(JSON.parse(text), null, 2);
      } catch {
        // Keep plain text body
      }
      setResponses((prev) => ({
        ...prev,
        [ep.id]: {
          status: res.status,
          statusText: res.statusText || (res.ok ? 'OK' : 'Error'),
          durationMs: Math.round(performance.now() - started),
          body: formatted || '(empty response)',
          ok: res.ok,
        },
      }));
    } catch (err) {
      setResponses((prev) => ({
        ...prev,
        [ep.id]: {
          status: 0,
          statusText: 'Network Error',
          durationMs: Math.round(performance.now() - started),
          body: err instanceof Error ? err.message : 'Request failed',
          ok: false,
        },
      }));
    } finally {
      setLoadingMap((prev) => ({ ...prev, [ep.id]: false }));
    }
  }

  return (
    <div className="min-h-screen bg-[#FFFDF5] text-[#121212] font-sans">
      {/* Top Bar */}
      <header className="sticky top-0 z-30 border-b-4 border-[#121212] bg-[#FFE600]">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3 px-4 py-3.5 sm:px-6">
          <div className="flex items-center gap-3">
            <a
              href="/"
              className="inline-flex items-center gap-1.5 rounded-lg border-2 border-[#121212] bg-white px-3 py-1.5 text-xs font-extrabold uppercase tracking-wide shadow-[2px_2px_0px_0px_#121212] transition-transform hover:-translate-y-0.5"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              App
            </a>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="text-lg font-extrabold tracking-tight sm:text-xl">
                  {spec?.info.title || 'Panam Dekho API'}
                </h1>
                <span className="rounded border-2 border-[#121212] bg-[#121212] px-2 py-0.5 font-mono text-[11px] font-bold text-[#FFE600]">
                  v{spec?.info.version || '1.0.0'}
                </span>
                <span className="rounded border-2 border-[#121212] bg-[#05DF72] px-2 py-0.5 font-mono text-[11px] font-bold text-[#121212]">
                  OAS {spec?.openapi || '3.0.3'}
                </span>
              </div>
              <p className="font-mono text-[11px] font-semibold text-[#121212]/80">
                panamdekho.vercel.app/docs
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <a
              href="/openapi.json"
              download="panamdekho-openapi.json"
              className="inline-flex items-center gap-1.5 rounded-lg border-2 border-[#121212] bg-white px-3 py-1.5 text-xs font-extrabold uppercase shadow-[2px_2px_0px_0px_#121212] transition-transform hover:-translate-y-0.5"
            >
              <Download className="h-3.5 w-3.5" />
              openapi.json
            </a>
            <button
              type="button"
              onClick={() => {
                setDraftToken(bearerToken);
                setIsAuthModalOpen(true);
              }}
              className={`inline-flex items-center gap-1.5 rounded-lg border-2 border-[#121212] px-3 py-1.5 text-xs font-extrabold uppercase shadow-[2px_2px_0px_0px_#121212] transition-transform hover:-translate-y-0.5 ${
                bearerToken.trim() ? 'bg-[#05DF72] text-[#121212]' : 'bg-white text-[#121212]'
              }`}
            >
              <Lock className="h-3.5 w-3.5" />
              {bearerToken.trim() ? 'Authorized' : 'Authorize'}
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-6xl space-y-6 px-4 py-6 sm:px-6">
        {/* Intro & Server Config */}
        <section className="rounded-xl border-4 border-[#121212] bg-white p-5 shadow-[6px_6px_0px_0px_#121212]">
          <p className="max-w-3xl text-sm font-medium leading-relaxed text-[#121212]/85">
            {spec?.info.description ||
              'Interactive OpenAPI 3.0.3 explorer for Panam Dekho HTTP routes and Convex RPC endpoints.'}
          </p>

          <div className="mt-4 grid gap-3 md:grid-cols-2">
            <label className="block">
              <span className="mb-1 flex items-center gap-1.5 text-[11px] font-extrabold uppercase tracking-wider text-[#121212]/70">
                <Server className="h-3.5 w-3.5" />
                Convex Site URL (HTTP Routes)
              </span>
              <input
                type="url"
                value={siteBaseUrl}
                onChange={(e) => setSiteBaseUrl(e.target.value)}
                className="w-full rounded-lg border-2 border-[#121212] bg-[#FFFDF5] px-3 py-2 font-mono text-xs font-semibold focus:bg-[#FFE600]/20 focus:outline-none"
                placeholder="https://your-deployment.convex.site"
              />
            </label>
            <label className="block">
              <span className="mb-1 flex items-center gap-1.5 text-[11px] font-extrabold uppercase tracking-wider text-[#121212]/70">
                <Terminal className="h-3.5 w-3.5" />
                Convex Cloud URL (RPC API)
              </span>
              <input
                type="url"
                value={cloudBaseUrl}
                onChange={(e) => setCloudBaseUrl(e.target.value)}
                className="w-full rounded-lg border-2 border-[#121212] bg-[#FFFDF5] px-3 py-2 font-mono text-xs font-semibold focus:bg-[#FFE600]/20 focus:outline-none"
                placeholder="https://your-deployment.convex.cloud"
              />
            </label>
          </div>
        </section>

        {/* Search & Tag Filter */}
        <section className="space-y-3">
          <div className="relative">
            <Search className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-[#121212]/60" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Filter endpoints by path, summary, or Convex function (e.g. transactions:list, /api/amfi/nav)..."
              className="w-full rounded-xl border-2 border-[#121212] bg-white py-2.5 pl-10 pr-4 font-mono text-xs font-semibold shadow-[3px_3px_0px_0px_#121212] focus:outline-none"
            />
          </div>

          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => setActiveTag('ALL')}
              className={`rounded-lg border-2 border-[#121212] px-3 py-1 text-xs font-extrabold uppercase transition-transform hover:-translate-y-0.5 ${
                activeTag === 'ALL'
                  ? 'bg-[#121212] text-[#FFE600]'
                  : 'bg-white text-[#121212] shadow-[2px_2px_0px_0px_#121212]'
              }`}
            >
              All ({endpoints.length})
            </button>
            {tags.map((tag) => (
              <button
                key={tag}
                type="button"
                onClick={() => setActiveTag(tag)}
                className={`rounded-lg border-2 border-[#121212] px-3 py-1 text-xs font-extrabold uppercase transition-transform hover:-translate-y-0.5 ${
                  activeTag === tag
                    ? 'bg-[#121212] text-[#FFE600]'
                    : 'bg-white text-[#121212] shadow-[2px_2px_0px_0px_#121212]'
                }`}
              >
                {tag}
              </button>
            ))}
          </div>
        </section>

        {/* Loading / Error */}
        {loadError && (
          <div className="rounded-xl border-4 border-[#121212] bg-[#FF4343] p-4 text-sm font-bold text-white shadow-[4px_4px_0px_0px_#121212]">
            Failed to load OpenAPI specification: {loadError}
          </div>
        )}

        {!spec && !loadError && (
          <div className="rounded-xl border-2 border-[#121212] bg-white p-8 text-center font-mono text-sm font-bold">
            Loading /openapi.json...
          </div>
        )}

        {/* Endpoint Groups */}
        {groupedByTag.map(([tag, items]) => {
          const tagMeta = spec?.tags?.find((t) => t.name === tag);
          return (
            <section key={tag} className="space-y-2.5">
              <div className="border-b-2 border-[#121212] pb-1.5">
                <h2 className="text-lg font-extrabold tracking-tight">
                  {tag}{' '}
                  <span className="font-mono text-xs font-bold text-[#121212]/60">
                    ({items.length})
                  </span>
                </h2>
                {tagMeta?.description && (
                  <p className="text-xs font-medium text-[#121212]/70">{tagMeta.description}</p>
                )}
              </div>

              <div className="space-y-2.5">
                {items.map((ep) => {
                  const isOpen = expandedId === ep.id;
                  const convexKind = ep.operation['x-convex-type'];
                  const convexPath = ep.operation['x-convex-path'];
                  const reqPreview = resolveTargetRequest(ep);
                  const liveRes = responses[ep.id];
                  const isRunning = Boolean(loadingMap[ep.id]);
                  const bodyValue = draftBodies[ep.id] ?? getDefaultBody(ep);

                  return (
                    <div
                      key={ep.id}
                      className="overflow-hidden rounded-xl border-2 border-[#121212] bg-white shadow-[4px_4px_0px_0px_#121212]"
                    >
                      <button
                        type="button"
                        onClick={() => setExpandedId(isOpen ? null : ep.id)}
                        className="flex w-full flex-wrap items-center justify-between gap-2 px-4 py-3 text-left transition-colors hover:bg-[#FFFDF5]"
                      >
                        <div className="flex min-w-0 flex-wrap items-center gap-2">
                          <span
                            className={`rounded border-2 border-[#121212] px-2 py-0.5 font-mono text-[11px] font-extrabold ${getMethodBadgeClasses(
                              ep.method
                            )}`}
                          >
                            {ep.method}
                          </span>
                          <span
                            className={`rounded border-2 border-[#121212] px-2 py-0.5 font-mono text-[10px] font-extrabold uppercase ${getConvexBadgeClasses(
                              convexKind
                            )}`}
                          >
                            {convexKind || 'HTTP'}
                          </span>
                          <code className="break-all select-text font-mono text-xs font-extrabold sm:text-sm">
                            {convexPath || ep.path}
                          </code>
                          <span className="text-xs font-semibold text-[#121212]/70">
                            — {ep.operation.summary}
                          </span>
                        </div>

                        <div className="flex items-center gap-2">
                          {ep.requiresAuth && (
                            <span
                              title="Requires Bearer JWT Authorization"
                              className="inline-flex items-center gap-1 rounded border border-[#121212] bg-[#EAE5D9] px-1.5 py-0.5 font-mono text-[10px] font-bold"
                            >
                              <Lock className="h-3 w-3" />
                              Auth
                            </span>
                          )}
                          {isOpen ? (
                            <ChevronDown className="h-4 w-4 shrink-0" />
                          ) : (
                            <ChevronRight className="h-4 w-4 shrink-0" />
                          )}
                        </div>
                      </button>

                      {isOpen && (
                        <div className="space-y-4 border-t-2 border-[#121212] bg-[#FFFDF5] p-4">
                          {ep.operation.description && (
                            <p className="text-xs font-medium leading-relaxed text-[#121212]/85 sm:text-sm">
                              {ep.operation.description}
                            </p>
                          )}

                          <div className="rounded-lg border-2 border-[#121212] bg-white px-3 py-2 font-mono text-[11px] font-bold">
                            <span className="text-[#121212]/60">Target: </span>
                            <span className="break-all">{reqPreview.url}</span>
                            {convexPath && (
                              <span className="ml-2 text-[#0066FF]">
                                (body.path = &quot;{convexPath}&quot;)
                              </span>
                            )}
                          </div>

                          {/* Request Body Playground */}
                          {ep.method !== 'GET' && (
                            <div className="space-y-1.5">
                              <div className="flex items-center justify-between">
                                <span className="text-[11px] font-extrabold uppercase tracking-wider">
                                  {convexPath ? 'Args JSON (wrapped into Convex RPC payload)' : 'Request Body JSON'}
                                </span>
                                <button
                                  type="button"
                                  onClick={() =>
                                    setDraftBodies((prev) => ({
                                      ...prev,
                                      [ep.id]: getDefaultBody(ep),
                                    }))
                                  }
                                  className="text-[11px] font-bold underline"
                                >
                                  Reset example
                                </button>
                              </div>
                              <textarea
                                value={bodyValue}
                                onChange={(e) =>
                                  setDraftBodies((prev) => ({
                                    ...prev,
                                    [ep.id]: e.target.value,
                                  }))
                                }
                                rows={Math.min(10, Math.max(4, bodyValue.split('\n').length + 1))}
                                spellCheck={false}
                                className="w-full rounded-lg border-2 border-[#121212] bg-[#121212] p-3 font-mono text-xs text-[#2EE59D] focus:outline-none"
                              />
                            </div>
                          )}

                          {/* Actions */}
                          <div className="flex flex-wrap items-center gap-2">
                            <button
                              type="button"
                              disabled={isRunning}
                              onClick={() => handleExecute(ep)}
                              className="inline-flex items-center gap-1.5 rounded-lg border-2 border-[#121212] bg-[#05DF72] px-4 py-2 text-xs font-extrabold uppercase shadow-[3px_3px_0px_0px_#121212] transition-transform hover:-translate-y-0.5 disabled:opacity-60"
                            >
                              <Play className="h-3.5 w-3.5 fill-current" />
                              {isRunning ? 'Executing...' : 'Execute'}
                            </button>

                            <button
                              type="button"
                              onClick={() => handleCopy(`curl:${ep.id}`, buildCurl(ep))}
                              className="inline-flex items-center gap-1.5 rounded-lg border-2 border-[#121212] bg-white px-3 py-2 text-xs font-extrabold uppercase shadow-[2px_2px_0px_0px_#121212] transition-transform hover:-translate-y-0.5"
                            >
                              {copiedId === `curl:${ep.id}` ? (
                                <Check className="h-3.5 w-3.5 text-[#05DF72]" />
                              ) : (
                                <Copy className="h-3.5 w-3.5" />
                              )}
                              {copiedId === `curl:${ep.id}` ? 'Copied cURL' : 'Copy cURL'}
                            </button>
                          </div>

                          {/* Live Response */}
                          {liveRes && (
                            <div className="space-y-1.5">
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <div className="flex items-center gap-2">
                                  <span
                                    className={`rounded border-2 border-[#121212] px-2 py-0.5 font-mono text-[11px] font-extrabold ${
                                      liveRes.ok
                                        ? 'bg-[#05DF72] text-[#121212]'
                                        : 'bg-[#FF4343] text-white'
                                    }`}
                                  >
                                    {liveRes.status || 'ERR'} {liveRes.statusText}
                                  </span>
                                  <span className="font-mono text-[11px] font-bold text-[#121212]/70">
                                    {liveRes.durationMs} ms
                                  </span>
                                </div>
                                <button
                                  type="button"
                                  onClick={() => handleCopy(`res:${ep.id}`, liveRes.body)}
                                  className="inline-flex items-center gap-1 font-mono text-[11px] font-bold underline"
                                >
                                  {copiedId === `res:${ep.id}` ? 'Copied' : 'Copy response'}
                                </button>
                              </div>
                              <pre className="max-h-80 overflow-auto select-text rounded-lg border-2 border-[#121212] bg-[#121212] p-3 font-mono text-xs text-[#FFFDF5]">
                                {liveRes.body}
                              </pre>
                            </div>
                          )}

                          {/* Documented Responses */}
                          {ep.operation.responses && (
                            <div className="space-y-1.5">
                              <span className="text-[11px] font-extrabold uppercase tracking-wider">
                                Responses
                              </span>
                              <div className="divide-y divide-[#121212]/15 rounded-lg border-2 border-[#121212] bg-white">
                                {Object.entries(ep.operation.responses).map(([code, r]) => (
                                  <div key={code} className="px-3 py-2 text-xs">
                                    <div className="flex items-center gap-2">
                                      <span
                                        className={`rounded border border-[#121212] px-1.5 py-0.5 font-mono text-[10px] font-extrabold ${
                                          code.startsWith('2')
                                            ? 'bg-[#05DF72] text-[#121212]'
                                            : code.startsWith('4') || code.startsWith('5')
                                            ? 'bg-[#FF4343] text-white'
                                            : 'bg-[#EAE5D9] text-[#121212]'
                                        }`}
                                      >
                                        {code}
                                      </span>
                                      <span className="font-semibold">{r.description}</span>
                                    </div>
                                    {r.content?.['application/json']?.example !== undefined && (
                                      <pre className="mt-1.5 overflow-x-auto select-text rounded bg-[#FFFDF5] p-2 font-mono text-[11px]">
                                        {JSON.stringify(
                                          r.content['application/json'].example,
                                          null,
                                          2
                                        )}
                                      </pre>
                                    )}
                                  </div>
                                ))}
                              </div>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </section>
          );
        })}

        {spec && filteredEndpoints.length === 0 && (
          <div className="rounded-xl border-2 border-[#121212] bg-white p-8 text-center text-sm font-bold">
            No endpoints match &quot;{search}&quot;.
          </div>
        )}

        <footer className="border-t-2 border-[#121212]/20 pt-4 pb-8 text-center font-mono text-[11px] font-semibold text-[#121212]/60">
          Panam Dekho API Documentation &middot; OpenAPI 3.0.3 &middot;{' '}
          <a href="/openapi.json" className="underline hover:text-[#121212]">
            /openapi.json
          </a>{' '}
          &middot; CSP-safe zero-CDN explorer
        </footer>
      </main>

      {/* Authorize Modal */}
      {isAuthModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#121212]/60 p-4"
          onClick={() => setIsAuthModalOpen(false)}
        >
          <div
            className="w-full max-w-md rounded-xl border-4 border-[#121212] bg-white p-5 shadow-[8px_8px_0px_0px_#121212]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b-2 border-[#121212] pb-3">
              <div className="flex items-center gap-2">
                <Shield className="h-4 w-4" />
                <h3 className="text-base font-extrabold uppercase">Available Authorizations</h3>
              </div>
              <button
                type="button"
                onClick={() => setIsAuthModalOpen(false)}
                className="rounded border-2 border-[#121212] p-1 hover:bg-[#FFE600]"
                aria-label="Close authorization modal"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="mt-4 space-y-3">
              <p className="text-xs font-medium text-[#121212]/80">
                Paste a Convex Auth JWT Bearer token to test authenticated queries, mutations, and
                actions. The token is kept strictly in memory for this tab and never saved to disk.
              </p>
              <label className="block">
                <span className="mb-1 block font-mono text-[11px] font-bold uppercase">
                  bearerAuth (http, Bearer JWT)
                </span>
                <input
                  type="password"
                  value={draftToken}
                  onChange={(e) => setDraftToken(e.target.value)}
                  placeholder="eyJhbGciOiJSUzI1NiIs..."
                  className="w-full rounded-lg border-2 border-[#121212] bg-[#FFFDF5] px-3 py-2 font-mono text-xs focus:outline-none"
                />
              </label>

              <div className="flex items-center justify-end gap-2 pt-2">
                {bearerToken.trim() && (
                  <button
                    type="button"
                    onClick={() => {
                      setBearerToken('');
                      setDraftToken('');
                      setIsAuthModalOpen(false);
                    }}
                    className="rounded-lg border-2 border-[#121212] bg-[#FF4343] px-3 py-1.5 text-xs font-extrabold uppercase text-white"
                  >
                    Logout
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    setBearerToken(draftToken.trim());
                    setIsAuthModalOpen(false);
                  }}
                  className="rounded-lg border-2 border-[#121212] bg-[#05DF72] px-4 py-1.5 text-xs font-extrabold uppercase shadow-[2px_2px_0px_0px_#121212]"
                >
                  Authorize
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
