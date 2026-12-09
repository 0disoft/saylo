export type ArticleAds =
  | { provider: 'adsense'; client: string; slot: string }
  | { provider: 'custom' };

export const articleAds: ArticleAds | null = import.meta.env.SAYLO_ARTICLE_ADS;
