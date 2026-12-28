import { defineSandboxProxy } from '@vercel/sandbox/proxy';
import { Sandbox } from '@vercel/sandbox';
import {
  isAllowedGithubGraphqlRequest,
  githubPrCreateRepositoryId,
  readGithubProxyScope,
  verifyGithubProxyScope,
} from '@cloud-opencode/runtime-provider';

const MAX_BODY_BYTES = 64 * 1024;

async function readBoundedBody(request: Request): Promise<string | null> {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > MAX_BODY_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Called only after Vercel's proxy helper has authenticated the source sandbox. */
export async function forwardGithubGraphql(
  request: Request,
  sandboxName: string,
  scopeToken: string,
  githubToken: string,
  fetchUpstream: typeof fetch = fetch,
): Promise<Response> {
  const url = new URL(request.url);
  if (
    request.method !== 'POST' ||
    url.origin !== 'https://api.github.com' ||
    url.pathname !== '/graphql' ||
    url.search
  ) {
    return new Response('Forbidden', { status: 403 });
  }
  const allowed = verifyGithubProxyScope(githubToken, scopeToken, sandboxName);
  if (!allowed) return new Response('Forbidden', { status: 403 });
  const raw = await readBoundedBody(request);
  if (raw === null) return new Response('Invalid request', { status: 400 });
  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    return new Response('Invalid request', { status: 400 });
  }
  if (!isAllowedGithubGraphqlRequest(payload, allowed.repositories)) {
    const repositoryId = allowed.allowPrCreate ? githubPrCreateRepositoryId(payload) : null;
    if (!repositoryId) return new Response('Forbidden', { status: 403 });
    // A node ID is not a repository name. Resolve it with a fixed query and
    // authorize the result before forwarding the mutation.
    const lookup = await fetchUpstream('https://api.github.com/graphql', {
      method: 'POST',
      headers: { authorization: `Bearer ${githubToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        query: 'query($id:ID!){node(id:$id){__typename ... on Repository{name owner{login}}}}',
        variables: { id: repositoryId },
      }),
      redirect: 'manual',
      signal: AbortSignal.timeout(20_000),
    });
    if (!lookup.ok) return new Response('Forbidden', { status: 403 });
    const result: unknown = await lookup.json();
    const node = (
      result as {
        data?: { node?: { __typename?: unknown; name?: unknown; owner?: { login?: unknown } } };
      }
    )?.data?.node;
    if (
      node?.__typename !== 'Repository' ||
      typeof node.name !== 'string' ||
      typeof node.owner?.login !== 'string' ||
      !allowed.repositories.includes(`${node.owner.login}/${node.name}`.toLowerCase())
    ) {
      return new Response('Forbidden', { status: 403 });
    }
  }
  const input = payload as {
    query: string;
    variables: Record<string, unknown>;
    operationName?: unknown;
  };
  if (input.operationName !== undefined && typeof input.operationName !== 'string')
    return new Response('Invalid request', { status: 400 });
  const headers = new Headers({
    authorization: `Bearer ${githubToken}`,
    'content-type': 'application/json',
    accept: request.headers.get('accept') ?? 'application/json',
  });
  for (const name of ['graphql-features', 'x-github-api-version', 'user-agent', 'time-zone']) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  return fetchUpstream('https://api.github.com/graphql', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      query: input.query,
      variables: input.variables,
      ...(input.operationName ? { operationName: input.operationName } : {}),
    }),
    redirect: 'manual',
    signal: AbortSignal.timeout(20_000),
  });
}

export async function matchesGithubProxySandbox(
  meta: { sandboxName: string; sandboxId: string },
  expectedName: string,
  lookupSessionId: (name: string) => Promise<string>,
): Promise<boolean> {
  if (meta.sandboxName === expectedName) return true;
  if (meta.sandboxName !== meta.sandboxId) return false;
  return (await lookupSessionId(expectedName)) === meta.sandboxId;
}

export function createGithubGraphqlProxy(scopeToken: string, githubToken: string) {
  return defineSandboxProxy(
    async (request, meta) => {
      const scope = readGithubProxyScope(githubToken, scopeToken);
      if (!scope) return new Response('Forbidden', { status: 403 });
      // Some non-persistent sessions identify themselves by session ID rather
      // than a name. Bind those to the signed name's current attached session.
      const matches = await matchesGithubProxySandbox(meta, scope.sandboxName, async (name) => {
        const sandbox = await Sandbox.get({ name, resume: false });
        return sandbox.currentSession().sessionId;
      });
      if (!matches) return new Response('Forbidden', { status: 403 });
      return forwardGithubGraphql(request, scope.sandboxName, scopeToken, githubToken);
    },
    {
      onInvalidRequest: () => new Response('Forbidden', { status: 403 }),
    },
  );
}
