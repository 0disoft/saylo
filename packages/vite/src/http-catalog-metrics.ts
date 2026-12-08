/** Aggregate work for a single activation. Stage times are cumulative across requests. */
export interface HttpCatalogActivationMetrics {
  readonly requests: number;
  /** Artifact body bytes delivered by fetch. With read limits, includes the chunk that crossed a limit. */
  readonly receivedBytes: number;
  /** First configured read limit exceeded in the attempt, if any. */
  readonly readLimitExceeded?: 'artifact' | 'activation';
  /** HTTP 304 responses on v2 reads when the conditional blob cache is enabled. Includes fallback cases. */
  readonly notModifiedResponses?: number;
  /** Encoded bytes retained by a successful conditional activation. Zero on failure. */
  readonly cachedBlobBytes?: number;
  /** Immutable v3 artifact reads supplied by the bounded verification cache. */
  readonly reusedRevisionArtifacts?: number;
  /** V3 pairs whose catalog semantics were already verified with the same base. */
  readonly reusedRevisionPairs?: number;
  /** Encoded v3 artifact bytes retained after a successful activation. */
  readonly cachedRevisionBytes?: number;
  readonly decodedCatalogs: number;
  readonly reusedCatalogs: number;
  readonly downloadMs: number;
  readonly integrityMs: number;
  readonly decodeMs: number;
  readonly validationMs: number;
}

export type ActivationMeasurement = { -readonly [Key in keyof HttpCatalogActivationMetrics]: HttpCatalogActivationMetrics[Key] };

export function createActivationMeasurement(): ActivationMeasurement {
  return { requests: 0, receivedBytes: 0, decodedCatalogs: 0, reusedCatalogs: 0,
    downloadMs: 0, integrityMs: 0, decodeMs: 0, validationMs: 0 };
}

export function measureCatalogStage<T>(metrics: ActivationMeasurement | undefined,
  stage: 'decodeMs' | 'validationMs', work: () => T): T {
  if (!metrics) return work();
  const started = performance.now();
  try { return work(); }
  finally { metrics[stage] += performance.now() - started; }
}
