import fs from 'node:fs';
import path from 'node:path';
import type { AgentThreadDto } from '@sticker-foundry/protocol';

interface ThreadsFile {
  threads: AgentThreadDto[];
}

/**
 * Persistent sent email thread tracker stored strictly in
 * `<BRIDGE_STATE_DIR>/bridge_email_threads.json` (mode 0600, atomic rename).
 */
export class ThreadStore {
  readonly filePath: string;
  private threads: AgentThreadDto[] = [];

  constructor(readonly stateDir: string) {
    this.filePath = path.join(stateDir, 'bridge_email_threads.json');
    this.load();
  }

  private load(): void {
    if (!fs.existsSync(this.filePath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as Partial<ThreadsFile>;
      if (Array.isArray(parsed.threads)) {
        this.threads = parsed.threads.filter((t): t is AgentThreadDto => Boolean(t && typeof t.id === 'string'));
      }
    } catch {
      this.threads = [];
    }
  }

  private save(): void {
    fs.mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ threads: this.threads }, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, this.filePath);
    try {
      fs.chmodSync(this.filePath, 0o600);
    } catch {
      /* ignore */
    }
  }

  add(thread: AgentThreadDto): AgentThreadDto {
    this.threads.unshift(thread);
    if (this.threads.length > 500) this.threads.length = 500;
    this.save();
    return { ...thread };
  }

  list(projectId?: string): AgentThreadDto[] {
    const src = projectId ? this.threads.filter((t) => t.project_id === projectId) : this.threads;
    return src.map((t) => ({ ...t }));
  }

  listPending(): AgentThreadDto[] {
    return this.threads.filter((t) => t.status === 'pending').map((t) => ({ ...t }));
  }

  markReplied(
    threadId: string,
    update: {
      replied_at: number;
      new_candidate_id?: string | null;
      new_seq?: number | null;
      new_label?: string | null;
      new_ref_id?: string | null;
      preview_url?: string | null;
    },
  ): AgentThreadDto | null {
    const found = this.threads.find((t) => t.id === threadId);
    if (!found) return null;
    found.status = 'replied';
    found.replied_at = update.replied_at;
    if (update.new_candidate_id !== undefined) found.new_candidate_id = update.new_candidate_id;
    if (update.new_seq !== undefined) found.new_seq = update.new_seq;
    if (update.new_label !== undefined) found.new_label = update.new_label;
    if (update.new_ref_id !== undefined) found.new_ref_id = update.new_ref_id;
    if (update.preview_url !== undefined) found.preview_url = update.preview_url;
    this.save();
    return { ...found };
  }
}
