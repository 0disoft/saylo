import { defineCollection } from 'astro:content';
import { glob } from 'astro/loaders';
import { z } from 'astro/zod';
import { locales } from './lib/locales';

const articles = defineCollection({
  loader: glob({
    base: './src/content/articles',
    pattern: '**/*.md',
    // Use the file path for collection identity so localized slugs can repeat.
    generateId: ({ entry }) => entry,
  }),
  schema: z.object({
    articleId: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
    locale: z.enum(locales),
    slug: z.string().regex(/^(?:[\p{L}\p{N}][\p{L}\p{M}\p{N}]*)(?:-[\p{L}\p{N}][\p{L}\p{M}\p{N}]*)*$/u)
      .refine(slug => slug.normalize('NFC') === slug, 'Use a Unicode NFC slug.'),
    title: z.string().trim().min(1),
    description: z.string().trim().min(1),
    draft: z.boolean().default(true),
    ads: z.boolean().optional(),
    sourceLocale: z.enum(locales).optional(),
    reviewedRevision: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  }),
});

export const collections = { articles };
