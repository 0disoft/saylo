interface PublicationRoutes {
  readonly locales: readonly string[];
  readonly defaultLocale: string;
  readonly articleSegment: string;
  readonly prefixes: Readonly<Record<string, string>>;
}

export const publicationRoutes: PublicationRoutes = import.meta.env.SAYLO_PUBLICATION_ROUTES;
export const locales = publicationRoutes.locales;
