import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { RunUsage } from "./pi-runner.js";

export type RunStatus = "queued" | "running" | "completed" | "failed";

export interface RunRecord {
  run_id: string;
  tenant: string;
  status: RunStatus;
  input: string;
  model: string;
  output: string;
  error?: string;
  duration_ms?: number;
  usage?: RunUsage | null;
  created_at: string;
  updated_at: string;
}

export class RunStore {
  private readonly records = new Map<string, RunRecord>();
  private readonly filePath: string | null;

  constructor(dataDir?: string) {
    if (dataDir && dataDir.trim().length > 0) {
      try {
        mkdirSync(dataDir, { recursive: true });
        this.filePath = join(dataDir, "runs.jsonl");
        this.hydrate();
      } catch (error) {
        process.stderr.write(
          `[store] warning: unable to initialize data dir "${dataDir}": ${
            error instanceof Error ? error.message : String(error)
          }\n`,
        );
        this.filePath = null;
      }
    } else {
      this.filePath = null;
    }
  }

  private hydrate(): void {
    if (!this.filePath || !existsSync(this.filePath)) return;
    try {
      const content = readFileSync(this.filePath, "utf8");
      for (const line of content.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const parsed = JSON.parse(trimmed) as RunRecord;
        if (parsed && typeof parsed.run_id === "string") {
          this.records.set(parsed.run_id, parsed);
        }
      }
    } catch (error) {
      process.stderr.write(
        `[store] warning: failed to hydrate runs.jsonl: ${
          error instanceof Error ? error.message : String(error)
        }\n`,
      );
    }
  }

  save(record: RunRecord, persist = false): void {
    this.records.set(record.run_id, { ...record });
    if (persist && this.filePath) {
      try {
        appendFileSync(this.filePath, `${JSON.stringify(record)}\n`, "utf8");
      } catch (error) {
        process.stderr.write(
          `[store] warning: failed to append run ${record.run_id}: ${
            error instanceof Error ? error.message : String(error)
          }\n`,
        );
      }
    }
  }

  get(runId: string): RunRecord | undefined {
    const record = this.records.get(runId);
    return record ? { ...record } : undefined;
  }
}
