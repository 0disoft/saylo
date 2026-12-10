import { CatalogError } from '@0disoft/saylo-core';
import type { CatalogDiagnostic } from '@0disoft/saylo-core';
import type { MissingTranslation } from '@0disoft/saylo-typegen/catalog-completeness';
import { readCheckLocales as normalizeCheckLocales } from '@0disoft/saylo-typegen/config';

/** Snapshot direct plugin options as well as JSON-config inputs. */
export function readCheckLocales(value: readonly string[] | undefined): readonly string[] | undefined {
  return normalizeCheckLocales(value, locale => {
    if (typeof locale !== 'string' || !locale.trim()) throw new TypeError('checkLocales must contain valid BCP 47 locales.');
    return Intl.getCanonicalLocales(locale)[0]!;
  });
}

/** Runs after ordinary schema validation, before chunk or type generation. */
export function assertCompleteTranslations(missing: readonly MissingTranslation[]): void {
  const diagnostics: CatalogDiagnostic[] = missing.map(issue => {
    const { locale, namespace, sourceName, code, baseSourceName } = issue;
    if (code === 'MISSING_NAMESPACE') return { locale, namespace, sourceName, code,
      message: `Missing namespace ${JSON.stringify(namespace)} for locale ${JSON.stringify(locale)}. Create this file with every key from ${baseSourceName}.` };
    return { locale, namespace, sourceName, id: issue.id, code,
      message: `Missing translation ${JSON.stringify(`${namespace}:${issue.id}`)} for locale ${JSON.stringify(locale)} (base: ${baseSourceName}).` };
  });
  if (diagnostics.length) throw new CatalogError(diagnostics);
}
