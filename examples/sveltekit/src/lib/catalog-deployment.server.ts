import contract from 'virtual:saylo/catalog-release-contract';
import { createHttpCatalogPointer } from '@0disoft/saylo-vite/http-server';

const pointerUrl = process.env.SAYLO_CATALOG_RELEASE_POINTER;
const pointer = contract && pointerUrl ? createHttpCatalogPointer(contract, pointerUrl, {
  backgroundRefresh: process.env.SAYLO_CATALOG_REFRESH_MODE === 'background',
  onError(error) { console.warn('[saylo] Catalog release unavailable:', error instanceof Error ? error.message : String(error)); },
}) : undefined;

export const selectHttpRelease = () => pointer?.select();
