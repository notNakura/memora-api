// The answers carry ID numbers, grades and tokens: the phone must not keep a copy in its HTTP cache.
import request from 'supertest';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createTestContext, signUpComplete } from './helpers.js';

let ctx: Awaited<ReturnType<typeof createTestContext>>;
beforeAll(async () => {
  ctx = await createTestContext();
});
afterAll(() => ctx.close());

it('no answer can be stored: data, sync, errors and unknown routes', async () => {
  const { accessToken } = await signUpComplete(ctx);
  const get = (path: string, token = accessToken) => request(ctx.app).get(path).set('Authorization', `Bearer ${token}`);
  const answers = [await get('/me'), await get('/sync/pull'), await get('/me', 'invalid'), await get('/unknown')];
  expect(answers.map((r) => [r.status, r.headers['cache-control'], r.headers.etag])).toEqual(
    [200, 200, 401, 404].map((status) => [status, 'no-store', undefined]),
  );
});
