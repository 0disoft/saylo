import type { SupportEnvironment } from '@0disoft/saylo-vite/client';
import type { HttpCatalogRelease } from '@0disoft/saylo-vite/http';
declare global {
  const __SAYLO_SUPPORT_ENV__: SupportEnvironment;
  namespace App {
    interface Locals {
      locale: string;
      sayloRelease?: HttpCatalogRelease;
      sayloAuditBoot?: { manifestUrl: string | null; boot: string };
    }
  }
}
export {};
