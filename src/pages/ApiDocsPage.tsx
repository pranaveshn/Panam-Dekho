import { useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft,
  Check,
  ChevronDown,
  Copy,
  Download,
  Lock,
  Search,
  ShieldCheck,
} from 'lucide-react';

interface SchemaProperty {
  type?: string;
  description?: string;
  enum?: string[];
  pattern?: string;
  minimum?: number;
  maximum?: number;
  maxLength?: number;
  exclusiveMinimum?: number;
  default?: unknown;
}

interface OpenApiMedia {
  schema?: {
    type?: string;
    required?: string[];
    properties?: Record<string, SchemaProperty>;
    $ref?: string;
  };
  example?: unknown;
}

interface OpenApiResponse {
  description?: string;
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

const PLACEHOLDER_SITE_URL = 'https://<your-deployment>.convex.site';
const PLACEHOLDER_CLOUD_URL = 'https://<your-deployment>.convex.cloud';

function methodBadgeClass(method: string): string {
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

function rpcTypeLabel(kind?: string): string {
  if (kind === 'query') return 'Query';
  if (kind === 'mutation') return 'Mutation';
  if (kind === 'action') return 'Action';
  return 'HTTP';
}

function buildSafeCurl(ep: EndpointEntry): string {
  const convexPath = ep.operation['x-convex-path'];
  const convexType = ep.operation['x-convex-type'];
  const serverType = ep.operation['x-server-type'] || (convexType ? 'cloud' : 'site');
  const base = serverType === 'cloud' ? PLACEHOLDER_CLOUD_URL : PLACEHOLDER_SITE_URL;
  const example = ep.operation.requestBody?.content?.['application/json']?.example ?? {};

  const url = convexPath && convexType ? `${base}/api/${convexType}` : `${base}${ep.path}`;
  const method = convexPath && convexType ? 'POST' : ep.method;
  const lines = [`curl -X ${method} "${url}"`];

  if (method !== 'GET') {
    lines.push(`  -H "Content-Type: application/json"`);
  }
  if (ep.requiresAuth) {
    lines.push(`  -H "Authorization: Bearer <ACCESS_TOKEN>"`);
  }
  if (method !== 'GET') {
    const payload =
      convexPath && convexType
        ? { path: convexPath, args: example, format: 'json' }
        : example;
    const compact = JSON.stringify(payload).replace(/'/g, "'\\''");
    lines.push(`  -d '${compact}'`);
  }
  return lines.join(' \\\n');
}

function formatPropertyType(prop: SchemaProperty): string {
  if (prop.enum?.length) return prop.enum.join(' | ');
  return prop.type || 'any';
}

export default function ApiDocsPage() {
  const [spec, setSpec] = useState<OpenApiSpec | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [activeTag, setActiveTag] = useState<string>('ALL');
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  useEffect(() => {
    document.title = 'Panam Dekho — API Reference';
    fetch('/openapi.json')
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<OpenApiSpec>;
      })
      .then((data) => setSpec(data))
      .catch((err) => {
        setLoadError(err instanceof Error ? err.message : 'Unable to load API specification.');
      });
  }, []);

  const endpoints = useMemo<EndpointEntry[]>(() => {
    if (!spec) return [];
    const list: EndpointEntry[] = [];
    for (const [path, methods] of Object.entries(spec.paths)) {
      for (const [method, operation] of Object.entries(methods)) {
        const upper = method.toUpperCase();
        if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(upper)) continue;
        list.push({
          id: `${upper}:${path}`,
          method: upper,
          path,
          tag: operation.tags?.[0] || 'General',
          operation,
          requiresAuth: Boolean(operation.security && operation.security.length > 0),
        });
      }
    }
    return list;
  }, [spec]);

  const tags = useMemo(() => {
    if (!spec) return [];
    const ordered = (spec.tags || []).map((t) => t.name);
    const seen = new Set(ordered);
    for (const ep of endpoints) {
      if (!seen.has(ep.tag)) {
        ordered.push(ep.tag);
        seen.add(ep.tag);
      }
    }
    return ordered;
  }, [spec, endpoints]);

  const filteredEndpoints = useMemo(() => {
    const q = search.trim().toLowerCase();
    return endpoints.filter((ep) => {
      if (activeTag !== 'ALL' && ep.tag !== activeTag) return false;
      if (!q) return true;
      return (
        ep.path.toLowerCase().includes(q) ||
        ep.tag.toLowerCase().includes(q) ||
        (ep.operation.summary || '').toLowerCase().includes(q) ||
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

  async function handleCopy(key: string, value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedId(key);
      window.setTimeout(() => setCopiedId((prev) => (prev === key ? null : prev)), 1600);
    } catch {
      // Clipboard API unavailable in restricted contexts
    }
  }

  return (
    <div className="min-h-screen bg-[#FFFDF5] text-[#121212] font-sans">
      {/* Header */}
      <header className="sticky top-0 z-30 border-b-2 border-[#121212] bg-[#FFFDF5]/95 backdrop-blur-sm">
        <div className="mx-auto flex max-w-6xl items-center justify-between gap-4 px-4 py-3 sm:px-6">
          <div className="flex min-w-0 items-center gap-3">
            <a
              href="/"
              className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border-2 border-[#121212] bg-white px-2.5 py-1.5 text-xs font-bold transition-colors hover:bg-[#FFE600] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#121212]"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              App
            </a>
            <div className="flex min-w-0 items-center gap-2">
              <h1 className="truncate text-base font-extrabold tracking-tight sm:text-lg">
                {spec?.info.title || 'Panam Dekho API'}
              </h1>
              <span className="hidden rounded border border-[#121212] bg-[#FFE600] px-1.5 py-0.5 font-mono text-[11px] font-bold sm:inline-block">
                v{spec?.info.version || '1.0.0'}
              </span>
            </div>
          </div>

          <a
            href="/openapi.json"
            download="panamdekho-openapi.json"
            className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border-2 border-[#121212] bg-[#121212] px-3 py-1.5 text-xs font-bold text-[#FFE600] transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#121212]"
          >
            <Download className="h-3.5 w-3.5" />
            OpenAPI JSON
          </a>
        </div>
      </header>

      <div className="mx-auto grid max-w-6xl gap-8 px-4 py-8 sm:px-6 lg:grid-cols-[220px_minmax(0,1fr)]">
        {/* Sidebar Navigation */}
        <aside className="hidden lg:block">
          <nav className="sticky top-20 space-y-5" aria-label="Documentation sections">
            <div>
              <h2 className="mb-2 text-xs font-extrabold uppercase tracking-wider text-[#121212]/60">
                Guide
              </h2>
              <ul className="space-y-1 text-sm font-medium">
                <li>
                  <a
                    href="#overview"
                    className="block rounded-md px-2.5 py-1.5 transition-colors hover:bg-[#FFE600]/40"
                  >
                    Overview & Base URLs
                  </a>
                </li>
                <li>
                  <a
                    href="#authentication"
                    className="block rounded-md px-2.5 py-1.5 transition-colors hover:bg-[#FFE600]/40"
                  >
                    Authentication
                  </a>
                </li>
              </ul>
            </div>

            <div>
              <h2 className="mb-2 text-xs font-extrabold uppercase tracking-wider text-[#121212]/60">
                Reference
              </h2>
              <ul className="space-y-1 text-sm">
                <li>
                  <button
                    type="button"
                    onClick={() => setActiveTag('ALL')}
                    className={`flex w-full items-center justify-between rounded-md px-2.5 py-1.5 text-left font-medium transition-colors ${
                      activeTag === 'ALL'
                        ? 'bg-[#121212] text-[#FFE600]'
                        : 'hover:bg-[#FFE600]/40'
                    }`}
                  >
                    <span>All Endpoints</span>
                    <span className="font-mono text-xs tabular-nums opacity-75">
                      {endpoints.length}
                    </span>
                  </button>
                </li>
                {tags.map((tag) => {
                  const count = endpoints.filter((e) => e.tag === tag).length;
                  return (
                    <li key={tag}>
                      <button
                        type="button"
                        onClick={() => setActiveTag(tag)}
                        className={`flex w-full items-center justify-between rounded-md px-2.5 py-1.5 text-left font-medium transition-colors ${
                          activeTag === tag
                            ? 'bg-[#121212] text-[#FFE600]'
                            : 'hover:bg-[#FFE600]/40'
                        }`}
                      >
                        <span className="truncate">{tag}</span>
                        <span className="font-mono text-xs tabular-nums opacity-75">{count}</span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          </nav>
        </aside>

        {/* Main Reading Column */}
        <main className="min-w-0 max-w-4xl space-y-10">
          {/* Overview */}
          <section id="overview" className="scroll-mt-20 space-y-4">
            <h2 className="text-3xl font-extrabold tracking-tight">API Reference</h2>
            <p className="max-w-2xl text-sm leading-relaxed text-[#121212]/80 sm:text-[15px]">
              Read-only reference for Panam Dekho&apos;s public HTTP endpoints and Convex RPC
              functions. This page intentionally excludes live execution tools, internal security
              endpoints, and real deployment credentials.
            </p>

            <div className="overflow-x-auto rounded-lg border-2 border-[#121212] bg-white">
              <table className="w-full text-left text-xs sm:text-sm">
                <thead className="border-b-2 border-[#121212] bg-[#EAE5D9]/60">
                  <tr>
                    <th className="px-4 py-2.5 font-extrabold">Surface</th>
                    <th className="px-4 py-2.5 font-extrabold">Base URL Placeholder</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#121212]/15">
                  <tr>
                    <td className="px-4 py-2.5 font-semibold whitespace-nowrap">HTTP Routes</td>
                    <td className="px-4 py-2.5">
                      <code className="select-text font-mono text-xs">{PLACEHOLDER_SITE_URL}</code>
                    </td>
                  </tr>
                  <tr>
                    <td className="px-4 py-2.5 font-semibold whitespace-nowrap">Convex RPC</td>
                    <td className="px-4 py-2.5">
                      <code className="select-text font-mono text-xs">{PLACEHOLDER_CLOUD_URL}</code>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </section>

          {/* Authentication */}
          <section id="authentication" className="scroll-mt-20 space-y-3 border-t-2 border-[#121212]/15 pt-8">
            <h2 className="text-xl font-extrabold tracking-tight">Authentication</h2>
            <p className="max-w-2xl text-sm leading-relaxed text-[#121212]/80">
              Endpoints marked with a lock require a valid short-lived user session JWT passed in
              the <code className="select-text rounded bg-[#EAE5D9] px-1.5 py-0.5 font-mono text-xs">Authorization</code> header.
            </p>
            <pre className="overflow-x-auto select-text rounded-lg border-2 border-[#121212] bg-[#121212] px-4 py-3 font-mono text-xs text-[#FFFDF5]">
              Authorization: Bearer &lt;ACCESS_TOKEN&gt;
            </pre>
            <p className="flex items-start gap-2 rounded-lg border-2 border-[#121212] bg-[#FFE600]/25 px-3.5 py-2.5 text-xs font-medium leading-relaxed text-[#121212]">
              <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0" />
              <span>
                Never hardcode live tokens, deployment URLs, or server secrets in client bundles or
                shared documentation. Substitute your own environment values at runtime.
              </span>
            </p>
          </section>

          {/* Search & Mobile Filter */}
          <section className="space-y-3 border-t-2 border-[#121212]/15 pt-8">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <h2 className="text-xl font-extrabold tracking-tight">Endpoints</h2>
              <div className="relative w-full sm:max-w-xs">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#121212]/50" />
                <input
                  type="search"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Search path or summary..."
                  aria-label="Search API endpoints"
                  className="w-full rounded-lg border-2 border-[#121212] bg-white py-2 pl-9 pr-3 text-xs font-medium placeholder:text-[#121212]/45 focus:outline-none focus:ring-2 focus:ring-[#FFE600]"
                />
              </div>
            </div>

            <div className="flex flex-wrap gap-1.5 lg:hidden">
              <button
                type="button"
                onClick={() => setActiveTag('ALL')}
                className={`rounded-md border border-[#121212] px-2.5 py-1 text-xs font-bold ${
                  activeTag === 'ALL' ? 'bg-[#121212] text-[#FFE600]' : 'bg-white text-[#121212]'
                }`}
              >
                All ({endpoints.length})
              </button>
              {tags.map((tag) => (
                <button
                  key={tag}
                  type="button"
                  onClick={() => setActiveTag(tag)}
                  className={`rounded-md border border-[#121212] px-2.5 py-1 text-xs font-bold ${
                    activeTag === tag ? 'bg-[#121212] text-[#FFE600]' : 'bg-white text-[#121212]'
                  }`}
                >
                  {tag}
                </button>
              ))}
            </div>
          </section>

          {/* Status States */}
          {loadError && (
            <div
              role="alert"
              className="rounded-lg border-2 border-[#121212] bg-[#FF4343] px-4 py-3 text-sm font-bold text-white"
            >
              Failed to load API specification: {loadError}
            </div>
          )}

          {!spec && !loadError && (
            <div className="rounded-lg border-2 border-[#121212] bg-white p-8 text-center font-mono text-xs font-semibold text-[#121212]/70">
              Loading specification...
            </div>
          )}

          {/* Endpoint Groups */}
          <div className="space-y-8">
            {groupedByTag.map(([tag, items]) => {
              const tagMeta = spec?.tags?.find((t) => t.name === tag);
              return (
                <section key={tag} className="space-y-3">
                  <div className="border-b-2 border-[#121212] pb-2">
                    <h3 className="text-lg font-extrabold tracking-tight">{tag}</h3>
                    {tagMeta?.description && (
                      <p className="mt-0.5 text-xs text-[#121212]/70">{tagMeta.description}</p>
                    )}
                  </div>

                  <div className="divide-y divide-[#121212]/20 overflow-hidden rounded-lg border-2 border-[#121212] bg-white">
                    {items.map((ep) => {
                      const isOpen = expandedId === ep.id;
                      const convexPath = ep.operation['x-convex-path'];
                      const convexType = ep.operation['x-convex-type'];
                      const jsonMedia = ep.operation.requestBody?.content?.['application/json'];
                      const schemaProps = jsonMedia?.schema?.properties;
                      const requiredFields = new Set(jsonMedia?.schema?.required || []);
                      const curl = buildSafeCurl(ep);

                      return (
                        <article key={ep.id} className="bg-white">
                          <button
                            type="button"
                            aria-expanded={isOpen}
                            onClick={() => setExpandedId(isOpen ? null : ep.id)}
                            className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-[#FFFDF5] focus-visible:bg-[#FFE600]/20 focus-visible:outline-none"
                          >
                            <div className="flex min-w-0 flex-wrap items-center gap-2">
                              <span
                                className={`inline-flex w-12 shrink-0 justify-center rounded border border-[#121212] px-1.5 py-0.5 font-mono text-[11px] font-extrabold ${methodBadgeClass(
                                  ep.method
                                )}`}
                              >
                                {ep.method}
                              </span>
                              <code className="break-all select-text font-mono text-xs font-bold sm:text-[13px]">
                                {convexPath || ep.path}
                              </code>
                              <span className="text-xs font-medium text-[#121212]/65">
                                {ep.operation.summary}
                              </span>
                            </div>

                            <div className="flex shrink-0 items-center gap-2">
                              {convexType && (
                                <span className="hidden rounded bg-[#EAE5D9] px-1.5 py-0.5 font-mono text-[10px] font-bold uppercase text-[#121212]/80 sm:inline-block">
                                  {rpcTypeLabel(convexType)}
                                </span>
                              )}
                              {ep.requiresAuth && (
                                <Lock
                                  className="h-3.5 w-3.5 text-[#121212]/65"
                                  aria-label="Requires Bearer JWT"
                                />
                              )}
                              <ChevronDown
                                className={`h-4 w-4 transition-transform ${
                                  isOpen ? 'rotate-180' : ''
                                }`}
                              />
                            </div>
                          </button>

                          {isOpen && (
                            <div className="space-y-4 border-t border-[#121212]/15 bg-[#FFFDF5] px-4 py-4">
                              {ep.operation.description && (
                                <p className="max-w-2xl text-xs leading-relaxed text-[#121212]/80 sm:text-sm">
                                  {ep.operation.description}
                                </p>
                              )}

                              {/* Request Fields Table */}
                              {schemaProps && Object.keys(schemaProps).length > 0 && (
                                <div className="space-y-1.5">
                                  <h4 className="text-[11px] font-extrabold uppercase tracking-wider text-[#121212]/65">
                                    Request Fields
                                  </h4>
                                  <div className="overflow-x-auto rounded-md border border-[#121212]/25 bg-white">
                                    <table className="w-full text-left text-xs">
                                      <thead className="border-b border-[#121212]/15 bg-[#EAE5D9]/50">
                                        <tr>
                                          <th className="px-3 py-2 font-bold">Field</th>
                                          <th className="px-3 py-2 font-bold">Type</th>
                                          <th className="px-3 py-2 font-bold">Required</th>
                                          <th className="px-3 py-2 font-bold">Description</th>
                                        </tr>
                                      </thead>
                                      <tbody className="divide-y divide-[#121212]/10">
                                        {Object.entries(schemaProps).map(([name, prop]) => (
                                          <tr key={name}>
                                            <td className="px-3 py-2 font-mono font-bold whitespace-nowrap">
                                              {name}
                                            </td>
                                            <td className="px-3 py-2 font-mono text-[11px] text-[#121212]/75 whitespace-nowrap">
                                              {formatPropertyType(prop)}
                                            </td>
                                            <td className="px-3 py-2 font-semibold">
                                              {requiredFields.has(name) ? 'Yes' : 'No'}
                                            </td>
                                            <td className="px-3 py-2 text-[#121212]/75">
                                              {prop.description || '—'}
                                            </td>
                                          </tr>
                                        ))}
                                      </tbody>
                                    </table>
                                  </div>
                                </div>
                              )}

                              {/* Safe cURL Example */}
                              <div className="space-y-1.5">
                                <div className="flex items-center justify-between">
                                  <h4 className="text-[11px] font-extrabold uppercase tracking-wider text-[#121212]/65">
                                    Example Request (Placeholders)
                                  </h4>
                                  <button
                                    type="button"
                                    onClick={() => handleCopy(ep.id, curl)}
                                    className="inline-flex items-center gap-1 rounded border border-[#121212] bg-white px-2 py-0.5 text-[11px] font-bold transition-colors hover:bg-[#FFE600]"
                                  >
                                    {copiedId === ep.id ? (
                                      <>
                                        <Check className="h-3 w-3" />
                                        Copied
                                      </>
                                    ) : (
                                      <>
                                        <Copy className="h-3 w-3" />
                                        Copy cURL
                                      </>
                                    )}
                                  </button>
                                </div>
                                <pre className="overflow-x-auto select-text rounded-md border border-[#121212] bg-[#121212] p-3 font-mono text-xs leading-relaxed text-[#FFFDF5]">
                                  {curl}
                                </pre>
                              </div>

                              {/* Responses */}
                              {ep.operation.responses && (
                                <div className="space-y-1.5">
                                  <h4 className="text-[11px] font-extrabold uppercase tracking-wider text-[#121212]/65">
                                    Responses
                                  </h4>
                                  <ul className="space-y-1 text-xs">
                                    {Object.entries(ep.operation.responses).map(([code, r]) => (
                                      <li key={code} className="flex items-baseline gap-2.5">
                                        <span
                                          className={`inline-flex min-w-10 justify-center rounded border border-[#121212] px-1.5 py-0.5 font-mono text-[10px] font-extrabold tabular-nums ${
                                            code.startsWith('2')
                                              ? 'bg-[#05DF72] text-[#121212]'
                                              : code.startsWith('4') || code.startsWith('5')
                                              ? 'bg-[#FF4343] text-white'
                                              : 'bg-[#EAE5D9] text-[#121212]'
                                          }`}
                                        >
                                          {code}
                                        </span>
                                        <span className="text-[#121212]/80">{r.description}</span>
                                      </li>
                                    ))}
                                  </ul>
                                </div>
                              )}
                            </div>
                          )}
                        </article>
                      );
                    })}
                  </div>
                </section>
              );
            })}
          </div>

          {spec && filteredEndpoints.length === 0 && (
            <div className="rounded-lg border-2 border-[#121212] bg-white p-8 text-center text-sm font-semibold text-[#121212]/70">
              No endpoints match &ldquo;{search}&rdquo;.
            </div>
          )}

          <footer className="border-t border-[#121212]/15 pt-5 pb-10 text-xs text-[#121212]/60">
            Panam Dekho API Reference &middot; OpenAPI {spec?.openapi || '3.0.3'} &middot;{' '}
            <a href="/openapi.json" className="underline hover:text-[#121212]">
              openapi.json
            </a>
          </footer>
        </main>
      </div>
    </div>
  );
}
