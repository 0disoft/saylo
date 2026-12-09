import type { APIRoute } from 'astro';
import { getPublishedSite } from './lib/articles';

export const GET: APIRoute = async () => {
  const { home, pages } = await getPublishedSite();
  return Response.json({ format: 'saylo-site-index/v1', origin: new URL(home.url).origin, pages });
};
