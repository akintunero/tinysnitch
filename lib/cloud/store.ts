import { randomUUID } from "node:crypto";
import type { Db } from "../database/db";
import type { CloudSnapshot } from "./types";

export const KEEP_PER_ACCOUNT = 20;
export type SnapshotMeta = { id: string; provider: string; account: string; profile: string; regions: string[]; takenAt: string; /** Fixes waiting for a person, filled in by the API. */ pending?: number };

type Row = { id: string; provider: string; account: string; data_json: string };

export function saveSnapshot(db: Db, s: CloudSnapshot): string {
  const id = randomUUID();
  db.prepare("INSERT INTO cloud_snapshots (id, provider, account, taken_at, data_json) VALUES (?, ?, ?, ?, ?)").run(id, s.provider, s.account, s.takenAt, JSON.stringify(s));
  db.prepare("DELETE FROM cloud_snapshots WHERE provider = ? AND account = ? AND id NOT IN (SELECT id FROM cloud_snapshots WHERE provider = ? AND account = ? ORDER BY taken_at DESC LIMIT ?)")
    .run(s.provider, s.account, s.provider, s.account, KEEP_PER_ACCOUNT);
  return id;
}

export function getSnapshot(db: Db, id: string): CloudSnapshot | null {
  const row = db.prepare("SELECT data_json FROM cloud_snapshots WHERE id = ?").get(id) as Row | undefined;
  return row ? (JSON.parse(row.data_json) as CloudSnapshot) : null;
}

/** The newest snapshot of each account, newest first. */
export function latestSnapshots(db: Db): SnapshotMeta[] {
  const rows = db.prepare("SELECT id, provider, account, data_json FROM cloud_snapshots ORDER BY taken_at DESC").all() as Row[];
  const seen = new Set<string>();
  return rows.flatMap((r) => {
    const key = `${r.provider}:${r.account}`;
    if (seen.has(key)) return [];
    seen.add(key);
    const s = JSON.parse(r.data_json) as CloudSnapshot;
    return [{ id: r.id, provider: r.provider, account: r.account, profile: s.profile, regions: s.regions, takenAt: s.takenAt }];
  });
}
