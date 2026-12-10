import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

export const origin = 'https://saylo-1-9.invalid/';

export function fixtureFetch(root, paths = []) {
  return async input => {
    const url = new URL(input);
    assert.equal(url.origin, new URL(origin).origin);
    assert.match(url.pathname, /^\/(?:releases\/[a-f0-9]{64}\/(?:manifest|[a-f0-9]{64})|blobs\/[a-f0-9]{64})\.json$/);
    const file = url.pathname.slice(1);
    paths.push(file);
    return new Response(await readFile(new URL(file, root)));
  };
}
