import { env } from '$env/dynamic/private';
import type { RequestHandler } from './$types';

async function proxyToPaintelApi(
  event: Parameters<RequestHandler>[0]
): Promise<Response> {
  const apiBase = (env.PAINTEL_API_URL || 'http://127.0.0.1:4000').replace(/\/+$/, '');
  const apiKey = env.PAINTEL_API_KEY || '';
  const pathParam = event.params.path || '';
  const targetUrl = `${apiBase}/api/${pathParam}${event.url.search}`;

  const headers = new Headers();
  if (apiKey) {
    headers.set('Authorization', `Bearer ${apiKey}`);
  }
  const incomingCt = event.request.headers.get('content-type');
  if (incomingCt) {
    headers.set('Content-Type', incomingCt);
  }
  const accept = event.request.headers.get('accept');
  if (accept) {
    headers.set('Accept', accept);
  }

  const hasBody = !['GET', 'HEAD'].includes(event.request.method);
  const bodyBuffer = hasBody ? await event.request.arrayBuffer() : undefined;

  try {
    const upstream = await fetch(targetUrl, {
      method: event.request.method,
      headers,
      body: bodyBuffer && bodyBuffer.byteLength > 0 ? bodyBuffer : undefined,
      signal: AbortSignal.timeout(45_000),
    });

    const outHeaders = new Headers();
    const ct = upstream.headers.get('content-type');
    if (ct) outHeaders.set('Content-Type', ct);
    const cd = upstream.headers.get('content-disposition');
    if (cd) outHeaders.set('Content-Disposition', cd);

    return new Response(upstream.body, {
      status: upstream.status,
      headers: outHeaders,
    });
  } catch (err) {
    return new Response(
      JSON.stringify({
        error: 'BadGateway',
        message: `paintel-api unreachable at ${apiBase}: ${(err as Error).message}`,
      }),
      {
        status: 502,
        headers: { 'Content-Type': 'application/json' },
      }
    );
  }
}

export const GET: RequestHandler = proxyToPaintelApi;
export const POST: RequestHandler = proxyToPaintelApi;
export const PUT: RequestHandler = proxyToPaintelApi;
export const PATCH: RequestHandler = proxyToPaintelApi;
export const DELETE: RequestHandler = proxyToPaintelApi;
