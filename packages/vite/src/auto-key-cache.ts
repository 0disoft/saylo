import { lstat, readFile } from 'node:fs/promises';
import type { SourceFacts } from './auto-key-analysis.js';

interface SourceInput {
  readonly source: string;
  readonly stamp: string;
  readonly facts?: SourceFacts;
}

async function fileStamp(file: string): Promise<string> {
  const info = await lstat(file, { bigint: true });
  if (!info.isFile()) throw new Error(`[saylo:auto-keys] Source is no longer a regular file: ${file}`);
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':');
}

/** Bound retained source text and per-file facts. Resolution and key selection are always run on the current inputs. */
export class KeySourceCache {
  hits = 0;
  parsed = 0;
  private entries = new Map<string, SourceInput>();
  private units = 0;

  constructor(private readonly readSource = (file: string) => readFile(file, 'utf8')) {}

  snapshot(): ReadonlyMap<string, SourceInput> {
    // A large scan must be able to use its starting entries even if new files evict them.
    return new Map(this.entries);
  }

  async read(file: string, previousEntries: ReadonlyMap<string, SourceInput>): Promise<SourceInput> {
    const stamp = await fileStamp(file);
    const previous = previousEntries.get(file);
    if (previous?.stamp === stamp) {
      this.hits++;
      return previous;
    }
    const source = await this.readSource(file);
    if (stamp !== await fileStamp(file)) throw new Error(`[saylo:auto-keys] Source changed while reading ${file}; retry the scan.`);
    if (previous?.facts && previous.source === source) this.hits++;
    else this.parsed++;
    return { source, stamp, ...(previous?.facts && previous.source === source ? { facts: previous.facts } : {}) };
  }

  store(file: string, input: SourceInput, facts: SourceFacts): void {
    const previous = this.entries.get(file);
    if (previous) {
      this.units -= previous.source.length;
      this.entries.delete(file);
    }
    const maxUnits = 4 * 1024 * 1024;
    if (input.source.length > maxUnits) return;
    this.entries.set(file, { ...input, facts });
    this.units += input.source.length;
    for (const [oldest, entry] of this.entries) {
      if (this.entries.size <= 1024 && this.units <= maxUnits) break;
      this.entries.delete(oldest);
      this.units -= entry.source.length;
    }
  }
}
