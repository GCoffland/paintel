import type { RequestHandler } from './$types';

export const GET: RequestHandler = async () => {
  return new Response(
    JSON.stringify({ status: 'ok', service: 'paintel-web', version: '0.1.5' }),
    {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }
  );
};
