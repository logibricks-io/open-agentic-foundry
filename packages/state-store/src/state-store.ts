import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  assertValidTaskTransition,
  type CartridgeManifest,
  CartridgeManifestSchema,
  type Clock,
  type DecisionChannel,
  type DecisionResolution,
  DecisionResolutionSchema,
  type DecisionTicket,
  DecisionTicketSchema,
  FailClosedError,
  type Lease,
  type LeaseMetadata,
  LeaseMetadataSchema,
  LeaseSchema,
  type PairedCapsule,
  PairedCapsuleSchema,
  type ResourceKey,
  ResourceKeySchema,
  SystemClock,
  type Task,
  type TaskPriority,
  TaskSchema,
  type TaskState,
} from "@foundry/contracts";
import { CURRENT_SCHEMA_VERSION, INITIAL_SCHEMA_SQL } from "./schema.js";

const SQLITE_MAGIC_HEADER = Buffer.from("SQLite format 3\0", "utf8");
const GENESIS_AUDIT_HASH = "0".repeat(64);

export interface FoundryStateStoreOptions {
  dbPath: string;
  clock?: Clock;
}

export interface RegisteredProject {
  id: string;
  repo: string;
  manifest: CartridgeManifest;
  bareMirrorPath: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface EnqueueTaskInput {
  id: string;
  projectId: string;
  title: string;
  priority?: TaskPriority;
  sourceIssueRef?: string | null;
  capsuleId?: string | null;
  worktreePath?: string | null;
  branchName?: string | null;
  baseSha?: string | null;
  actorId?: string;
}

export interface AcquireLeaseInput {
  resourceKey: ResourceKey;
  ownerWorkerId: string;
  ttlMs: number;
  metadata?: LeaseMetadata;
}

export interface HeartbeatLeaseInput {
  resourceKey: ResourceKey;
  fencingToken: number;
  ttlMs: number;
  metadata?: LeaseMetadata;
}

export interface ReleaseLeaseInput {
  resourceKey: ResourceKey;
  fencingToken: number;
  actorId?: string;
}

export interface TransitionTaskInput {
  taskId: string;
  fencingToken: number;
  toState: TaskState;
  actorId?: string;
  patch?: {
    worktreePath?: string | null;
    branchName?: string | null;
    baseSha?: string | null;
    candidateSha?: string | null;
    reviewedSha?: string | null;
    mergedSha?: string | null;
    incrementAttemptCount?: boolean;
    incrementReviewRejectionCount?: boolean;
  };
}

export interface ParkTaskForDecisionInput {
  taskId: string;
  fencingToken: number;
  ticket: DecisionTicket;
  releaseResourceKeys?: ResourceKey[];
  actorId?: string;
}

export interface ResolveDecisionTicketInput {
  resolutionId: string;
  ticketId: string;
  selectedOptionId: string;
  actorId: string;
  channel: DecisionChannel;
  deliveryId: string;
  reviewedHeadSha: string;
  guidanceNote?: string;
  rawPayloadSha256: string;
}

export interface WorktreeInspectionSummary {
  exists: boolean;
  headSha?: string | null;
  clean?: boolean;
}

export interface RecoverExpiredLeasesOptions {
  reapProcessGroup?: (pgid: number) => Promise<void> | void;
  inspectWorktree?: (worktreePath: string) => Promise<WorktreeInspectionSummary> | WorktreeInspectionSummary;
}

export interface ReclaimedLeaseReport {
  resourceKey: ResourceKey;
  previousOwnerWorkerId: string;
  expiredFencingToken: number;
  nextFencingTokenBarrier: number;
  reapedPgid?: number;
  taskId?: string;
  committedTaskState?: TaskState;
  worktreeInspection?: WorktreeInspectionSummary;
}

export interface AuditEventRecord {
  seq: number;
  eventType: string;
  entityType: string;
  entityId: string;
  actorId: string;
  fencingToken: number | null;
  payload: Record<string, unknown>;
  createdAt: string;
  prevHash: string;
  eventHash: string;
}

export interface ReleaseLedgerEntry {
  id: string;
  projectId: string;
  taskId: string;
  channel: string;
  version: string;
  commitSha: string;
  artifactSha256: string;
  status: "PUBLISHED" | "SOAKING" | "PROMOTED" | "ABORTED";
  soakStartedAt: string;
  soakExpiresAt: string;
  promotedAt: string | null;
}

function parseJsonFailClosed<T>(raw: string, context: string): T {
  try {
    return JSON.parse(raw) as T;
  } catch (err) {
    throw new FailClosedError(
      "UNKNOWN_STATE_STORE_FAILURE",
      `Corrupted JSON in SQLite state store (${context})`,
      { cause: err },
    );
  }
}

function computeAuditEventHash(input: {
  prevHash: string;
  eventType: string;
  entityType: string;
  entityId: string;
  actorId: string;
  fencingToken: number | null;
  payloadJson: string;
  createdAt: string;
}): string {
  return crypto
    .createHash("sha256")
    .update(
      [
        input.prevHash,
        input.eventType,
        input.entityType,
        input.entityId,
        input.actorId,
        input.fencingToken === null ? "null" : String(input.fencingToken),
        input.payloadJson,
        input.createdAt,
      ].join("|"),
      "utf8",
    )
    .digest("hex");
}

export class FoundryStateStore {
  private readonly db: DatabaseSync;
  private readonly clock: Clock;
  private closed = false;

  public constructor(options: FoundryStateStoreOptions) {
    this.clock = options.clock ?? new SystemClock();
    const { dbPath } = options;

    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
      if (fs.existsSync(dbPath)) {
        let stat: fs.Stats;
        try {
          stat = fs.statSync(dbPath);
        } catch (err) {
          throw new FailClosedError(
            "UNKNOWN_STATE_STORE_FAILURE",
            `Unable to stat SQLite database "${dbPath}"`,
            { cause: err },
          );
        }
        if (stat.size > 0) {
          const header = Buffer.alloc(16);
          const fd = fs.openSync(dbPath, "r");
          try {
            const bytesRead = fs.readSync(fd, header, 0, 16, 0);
            if (bytesRead < 16 || !header.equals(SQLITE_MAGIC_HEADER)) {
              const backupPath = `${dbPath}.corrupt.${String(this.clock.nowMs())}.bak`;
              fs.copyFileSync(dbPath, backupPath);
              throw new FailClosedError(
                "UNKNOWN_STATE_STORE_FAILURE",
                `Corrupted SQLite header in "${dbPath}"; preserved backup at "${backupPath}"`,
                { details: { dbPath, backupPath } },
              );
            }
          } finally {
            fs.closeSync(fd);
          }
        }
      }
    }

    try {
      this.db = new DatabaseSync(dbPath);
      this.db.exec("PRAGMA journal_mode = WAL;");
      this.db.exec("PRAGMA synchronous = NORMAL;");
      this.db.exec("PRAGMA foreign_keys = ON;");
      this.db.exec("PRAGMA busy_timeout = 5000;");

      const integrityRow = this.db.prepare("PRAGMA quick_check(1);").get() as
        | { quick_check?: string }
        | undefined;
      if (integrityRow?.quick_check !== "ok") {
        throw new Error(`SQLite quick_check failed: ${String(integrityRow?.quick_check)}`);
      }

      this.initializeSchema();
    } catch (err) {
      if (err instanceof FailClosedError) {
        throw err;
      }
      throw new FailClosedError(
        "UNKNOWN_STATE_STORE_FAILURE",
        `Failed closed while opening SQLite state store "${dbPath}": ${String(err)}`,
        { cause: err },
      );
    }
  }

  private initializeSchema(): void {
    this.runImmediateTransaction(() => {
      this.db.exec(INITIAL_SCHEMA_SQL);
      const maxVersionRow = this.db
        .prepare("SELECT MAX(version) AS max_version FROM schema_migrations")
        .get() as { max_version: number | null } | undefined;

      const maxVersion = maxVersionRow?.max_version ?? null;
      if (maxVersion !== null && maxVersion > CURRENT_SCHEMA_VERSION) {
        throw new FailClosedError(
          "UNKNOWN_STATE_STORE_FAILURE",
          `Database schema version ${String(maxVersion)} is newer than supported version ${String(CURRENT_SCHEMA_VERSION)}`,
        );
      }

      if (maxVersion === null) {
        this.db
          .prepare("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)")
          .run(CURRENT_SCHEMA_VERSION, this.clock.nowIso());
      }
    });
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new FailClosedError(
        "UNKNOWN_STATE_STORE_FAILURE",
        "FoundryStateStore handle is already closed",
      );
    }
  }

  private runImmediateTransaction<T>(fn: () => T): T {
    this.assertOpen();
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const result = fn();
      this.db.exec("COMMIT;");
      return result;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;");
      } catch {
        // Ignore rollback failure if SQLite already aborted the transaction.
      }
      throw err;
    }
  }

  public getJournalMode(): string {
    this.assertOpen();
    const row = this.db.prepare("PRAGMA journal_mode;").get() as
      | { journal_mode: string }
      | undefined;
    return (row?.journal_mode ?? "").toLowerCase();
  }

  public close(): void {
    if (!this.closed) {
      this.db.close();
      this.closed = true;
    }
  }

  private appendAuditEventInTx(input: {
    eventType: string;
    entityType: string;
    entityId: string;
    actorId: string;
    fencingToken?: number | null;
    payload: Record<string, unknown>;
  }): AuditEventRecord {
    const lastRow = this.db
      .prepare("SELECT event_hash FROM audit_events ORDER BY seq DESC LIMIT 1")
      .get() as { event_hash: string } | undefined;

    const prevHash = lastRow?.event_hash ?? GENESIS_AUDIT_HASH;
    const createdAt = this.clock.nowIso();
    const fencingToken = input.fencingToken ?? null;
    const payloadJson = JSON.stringify(input.payload);
    const eventHash = computeAuditEventHash({
      prevHash,
      eventType: input.eventType,
      entityType: input.entityType,
      entityId: input.entityId,
      actorId: input.actorId,
      fencingToken,
      payloadJson,
      createdAt,
    });

    const info = this.db
      .prepare(
        `INSERT INTO audit_events (
          event_type, entity_type, entity_id, actor_id, fencing_token, payload_json, created_at, prev_hash, event_hash
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.eventType,
        input.entityType,
        input.entityId,
        input.actorId,
        fencingToken,
        payloadJson,
        createdAt,
        prevHash,
        eventHash,
      );

    return {
      seq: Number(info.lastInsertRowid),
      eventType: input.eventType,
      entityType: input.entityType,
      entityId: input.entityId,
      actorId: input.actorId,
      fencingToken,
      payload: input.payload,
      createdAt,
      prevHash,
      eventHash,
    };
  }

  public listAuditEvents(entityId?: string): AuditEventRecord[] {
    this.assertOpen();
    const rows = (
      entityId
        ? this.db
            .prepare("SELECT * FROM audit_events WHERE entity_id = ? ORDER BY seq ASC")
            .all(entityId)
        : this.db.prepare("SELECT * FROM audit_events ORDER BY seq ASC").all()
    ) as Array<{
      seq: number;
      event_type: string;
      entity_type: string;
      entity_id: string;
      actor_id: string;
      fencing_token: number | null;
      payload_json: string;
      created_at: string;
      prev_hash: string;
      event_hash: string;
    }>;

    return rows.map((r) => ({
      seq: r.seq,
      eventType: r.event_type,
      entityType: r.entity_type,
      entityId: r.entity_id,
      actorId: r.actor_id,
      fencingToken: r.fencing_token,
      payload: parseJsonFailClosed<Record<string, unknown>>(
        r.payload_json,
        `audit_events.seq=${String(r.seq)}`,
      ),
      createdAt: r.created_at,
      prevHash: r.prev_hash,
      eventHash: r.event_hash,
    }));
  }

  public verifyAuditChainIntegrity(): {
    valid: boolean;
    eventCount: number;
    brokenAtSeq?: number;
  } {
    this.assertOpen();
    const rows = this.db
      .prepare("SELECT * FROM audit_events ORDER BY seq ASC")
      .all() as Array<{
      seq: number;
      event_type: string;
      entity_type: string;
      entity_id: string;
      actor_id: string;
      fencing_token: number | null;
      payload_json: string;
      created_at: string;
      prev_hash: string;
      event_hash: string;
    }>;

    let expectedPrev = GENESIS_AUDIT_HASH;
    for (const row of rows) {
      if (row.prev_hash !== expectedPrev) {
        return { valid: false, eventCount: rows.length, brokenAtSeq: row.seq };
      }
      const recomputed = computeAuditEventHash({
        prevHash: row.prev_hash,
        eventType: row.event_type,
        entityType: row.entity_type,
        entityId: row.entity_id,
        actorId: row.actor_id,
        fencingToken: row.fencing_token,
        payloadJson: row.payload_json,
        createdAt: row.created_at,
      });
      if (recomputed !== row.event_hash) {
        return { valid: false, eventCount: rows.length, brokenAtSeq: row.seq };
      }
      expectedPrev = row.event_hash;
    }

    return { valid: true, eventCount: rows.length };
  }

  // ---------------------------------------------------------------------------
  // Projects & Paired Capsules
  // ---------------------------------------------------------------------------

  public upsertProject(input: {
    manifest: CartridgeManifest;
    bareMirrorPath?: string | null;
    actorId?: string;
  }): RegisteredProject {
    const validated = CartridgeManifestSchema.parse(input.manifest);
    const nowIso = this.clock.nowIso();

    return this.runImmediateTransaction(() => {
      const existing = this.db
        .prepare("SELECT created_at FROM projects WHERE id = ?")
        .get(validated.project.id) as { created_at: string } | undefined;

      const createdAt = existing?.created_at ?? nowIso;
      const bareMirrorPath = input.bareMirrorPath ?? null;

      this.db
        .prepare(
          `INSERT INTO projects (id, repo, manifest_json, bare_mirror_path, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             repo = excluded.repo,
             manifest_json = excluded.manifest_json,
             bare_mirror_path = excluded.bare_mirror_path,
             updated_at = excluded.updated_at`,
        )
        .run(
          validated.project.id,
          validated.project.repo,
          JSON.stringify(validated),
          bareMirrorPath,
          createdAt,
          nowIso,
        );

      this.appendAuditEventInTx({
        eventType: existing ? "PROJECT_UPDATED" : "PROJECT_REGISTERED",
        entityType: "project",
        entityId: validated.project.id,
        actorId: input.actorId ?? "control-plane",
        payload: { repo: validated.project.repo, bareMirrorPath },
      });

      return {
        id: validated.project.id,
        repo: validated.project.repo,
        manifest: validated,
        bareMirrorPath,
        createdAt,
        updatedAt: nowIso,
      };
    });
  }

  public getProject(projectId: string): RegisteredProject | null {
    this.assertOpen();
    const row = this.db
      .prepare("SELECT * FROM projects WHERE id = ?")
      .get(projectId) as
      | {
          id: string;
          repo: string;
          manifest_json: string;
          bare_mirror_path: string | null;
          created_at: string;
          updated_at: string;
        }
      | undefined;

    if (!row) {
      return null;
    }

    const rawManifest = parseJsonFailClosed<unknown>(
      row.manifest_json,
      `projects.id=${row.id}`,
    );
    const parsed = CartridgeManifestSchema.safeParse(rawManifest);
    if (!parsed.success) {
      throw new FailClosedError(
        "UNKNOWN_STATE_STORE_FAILURE",
        `Stored manifest for project "${row.id}" failed schema verification`,
        { details: { issues: parsed.error.issues } },
      );
    }

    return {
      id: row.id,
      repo: row.repo,
      manifest: parsed.data,
      bareMirrorPath: row.bare_mirror_path,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  public listProjects(): RegisteredProject[] {
    this.assertOpen();
    const rows = this.db
      .prepare("SELECT * FROM projects ORDER BY updated_at DESC, id ASC")
      .all() as Array<{
      id: string;
      repo: string;
      manifest_json: string;
      bare_mirror_path: string | null;
      created_at: string;
      updated_at: string;
    }>;

    return rows.map((row) => {
      const rawManifest = parseJsonFailClosed<unknown>(
        row.manifest_json,
        `projects.id=${row.id}`,
      );
      const parsed = CartridgeManifestSchema.safeParse(rawManifest);
      if (!parsed.success) {
        throw new FailClosedError(
          "UNKNOWN_STATE_STORE_FAILURE",
          `Stored manifest for project "${row.id}" failed schema verification`,
          { details: { issues: parsed.error.issues } },
        );
      }
      return {
        id: row.id,
        repo: row.repo,
        manifest: parsed.data,
        bareMirrorPath: row.bare_mirror_path,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      };
    });
  }

  public createPairedCapsule(input: {
    id: string;
    upstreamTaskId: string;
    downstreamTaskIds: string[];
    actorId?: string;
  }): PairedCapsule {
    const nowIso = this.clock.nowIso();
    const capsule = PairedCapsuleSchema.parse({
      id: input.id,
      upstream_task_id: input.upstreamTaskId,
      downstream_task_ids: input.downstreamTaskIds,
      status: "ACTIVE",
      created_at: nowIso,
      updated_at: nowIso,
    });

    return this.runImmediateTransaction(() => {
      this.db
        .prepare(
          `INSERT INTO paired_capsules (id, upstream_task_id, downstream_task_ids_json, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          capsule.id,
          capsule.upstream_task_id,
          JSON.stringify(capsule.downstream_task_ids),
          capsule.status,
          capsule.created_at,
          capsule.updated_at,
        );

      this.appendAuditEventInTx({
        eventType: "PAIRED_CAPSULE_CREATED",
        entityType: "paired_capsule",
        entityId: capsule.id,
        actorId: input.actorId ?? "control-plane",
        payload: {
          upstreamTaskId: capsule.upstream_task_id,
          downstreamTaskIds: capsule.downstream_task_ids,
        },
      });

      return capsule;
    });
  }

  public getPairedCapsule(capsuleId: string): PairedCapsule | null {
    this.assertOpen();
    const row = this.db
      .prepare("SELECT * FROM paired_capsules WHERE id = ?")
      .get(capsuleId) as
      | {
          id: string;
          upstream_task_id: string;
          downstream_task_ids_json: string;
          status: string;
          created_at: string;
          updated_at: string;
        }
      | undefined;

    if (!row) {
      return null;
    }

    return PairedCapsuleSchema.parse({
      id: row.id,
      upstream_task_id: row.upstream_task_id,
      downstream_task_ids: parseJsonFailClosed<unknown>(
        row.downstream_task_ids_json,
        `paired_capsules.downstream_task_ids.${row.id}`,
      ),
      status: row.status,
      created_at: row.created_at,
      updated_at: row.updated_at,
    });
  }

  public updatePairedCapsuleStatus(
    capsuleId: string,
    status: PairedCapsule["status"],
    actorId = "control-plane",
  ): PairedCapsule {
    return this.runImmediateTransaction(() => {
      const existing = this.getPairedCapsule(capsuleId);
      if (!existing) {
        throw new FailClosedError(
          "UNKNOWN_READ_FAILURE",
          `PairedCapsule "${capsuleId}" does not exist`,
        );
      }
      const nowIso = this.clock.nowIso();
      const updated = PairedCapsuleSchema.parse({
        ...existing,
        status,
        updated_at: nowIso,
      });

      this.db
        .prepare("UPDATE paired_capsules SET status = ?, updated_at = ? WHERE id = ?")
        .run(updated.status, updated.updated_at, updated.id);

      this.appendAuditEventInTx({
        eventType: "PAIRED_CAPSULE_STATUS_UPDATED",
        entityType: "paired_capsule",
        entityId: updated.id,
        actorId,
        payload: { fromStatus: existing.status, toStatus: updated.status },
      });

      return updated;
    });
  }

  // ---------------------------------------------------------------------------
  // Monotonic Fencing Leases
  // ---------------------------------------------------------------------------

  private nextFencingTokenInTx(resourceKey: ResourceKey): number {
    const row = this.db
      .prepare(
        `INSERT INTO lease_sequences (resource_key, last_fencing_token)
         VALUES (?, 1)
         ON CONFLICT(resource_key) DO UPDATE SET
           last_fencing_token = last_fencing_token + 1
         RETURNING last_fencing_token`,
      )
      .get(resourceKey) as { last_fencing_token: number };
    return row.last_fencing_token;
  }

  private hydrateLeaseRow(row: {
    resource_key: string;
    owner_worker_id: string;
    fencing_token: number;
    acquired_at: string;
    heartbeat_at: string;
    expires_at: string;
    metadata_json: string | null;
  }): Lease {
    const metadata =
      row.metadata_json !== null
        ? LeaseMetadataSchema.parse(
            parseJsonFailClosed<unknown>(row.metadata_json, `leases.${row.resource_key}`),
          )
        : undefined;

    return LeaseSchema.parse({
      resource_key: row.resource_key,
      owner_worker_id: row.owner_worker_id,
      fencing_token: row.fencing_token,
      acquired_at: row.acquired_at,
      heartbeat_at: row.heartbeat_at,
      expires_at: row.expires_at,
      ...(metadata !== undefined ? { metadata } : {}),
    });
  }

  public getLease(resourceKey: ResourceKey): Lease | null {
    this.assertOpen();
    ResourceKeySchema.parse(resourceKey);
    const row = this.db
      .prepare("SELECT * FROM leases WHERE resource_key = ?")
      .get(resourceKey) as
      | {
          resource_key: string;
          owner_worker_id: string;
          fencing_token: number;
          acquired_at: string;
          heartbeat_at: string;
          expires_at: string;
          expires_at_ms: number;
          metadata_json: string | null;
        }
      | undefined;

    return row ? this.hydrateLeaseRow(row) : null;
  }

  public acquireLease(input: AcquireLeaseInput): Lease {
    const resourceKey = ResourceKeySchema.parse(input.resourceKey);
    if (!Number.isFinite(input.ttlMs) || input.ttlMs <= 0) {
      throw new FailClosedError(
        "SCHEMA_INVALID",
        `Lease ttlMs must be positive finite milliseconds, got ${String(input.ttlMs)}`,
      );
    }
    const metadata =
      input.metadata !== undefined ? LeaseMetadataSchema.parse(input.metadata) : undefined;

    return this.runImmediateTransaction(() => {
      const nowMs = this.clock.nowMs();
      const nowIso = new Date(nowMs).toISOString();
      const expiresAtMs = nowMs + Math.trunc(input.ttlMs);
      const expiresAtIso = new Date(expiresAtMs).toISOString();

      const existing = this.db
        .prepare("SELECT * FROM leases WHERE resource_key = ?")
        .get(resourceKey) as
        | {
            resource_key: string;
            owner_worker_id: string;
            fencing_token: number;
            expires_at: string;
            expires_at_ms: number;
          }
        | undefined;

      if (existing && existing.expires_at_ms > nowMs) {
        throw new FailClosedError(
          "LEASE_CONFLICT",
          `Resource "${resourceKey}" is currently leased by "${existing.owner_worker_id}" until ${existing.expires_at} (token=${String(existing.fencing_token)})`,
          {
            details: {
              resourceKey,
              currentOwner: existing.owner_worker_id,
              fencingToken: existing.fencing_token,
              expiresAt: existing.expires_at,
            },
          },
        );
      }

      const fencingToken = this.nextFencingTokenInTx(resourceKey);
      const metadataJson = metadata !== undefined ? JSON.stringify(metadata) : null;

      this.db
        .prepare(
          `INSERT INTO leases (
             resource_key, owner_worker_id, fencing_token, acquired_at, heartbeat_at, expires_at, expires_at_ms, metadata_json
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(resource_key) DO UPDATE SET
             owner_worker_id = excluded.owner_worker_id,
             fencing_token = excluded.fencing_token,
             acquired_at = excluded.acquired_at,
             heartbeat_at = excluded.heartbeat_at,
             expires_at = excluded.expires_at,
             expires_at_ms = excluded.expires_at_ms,
             metadata_json = excluded.metadata_json`,
        )
        .run(
          resourceKey,
          input.ownerWorkerId,
          fencingToken,
          nowIso,
          nowIso,
          expiresAtIso,
          expiresAtMs,
          metadataJson,
        );

      this.appendAuditEventInTx({
        eventType: existing ? "LEASE_EXPIRED_TAKEN_OVER" : "LEASE_ACQUIRED",
        entityType: "lease",
        entityId: resourceKey,
        actorId: input.ownerWorkerId,
        fencingToken,
        payload: {
          previousOwner: existing?.owner_worker_id ?? null,
          previousFencingToken: existing?.fencing_token ?? null,
          expiresAt: expiresAtIso,
        },
      });

      return LeaseSchema.parse({
        resource_key: resourceKey,
        owner_worker_id: input.ownerWorkerId,
        fencing_token: fencingToken,
        acquired_at: nowIso,
        heartbeat_at: nowIso,
        expires_at: expiresAtIso,
        ...(metadata !== undefined ? { metadata } : {}),
      });
    });
  }

  public heartbeatLease(input: HeartbeatLeaseInput): Lease {
    const resourceKey = ResourceKeySchema.parse(input.resourceKey);
    if (!Number.isFinite(input.ttlMs) || input.ttlMs <= 0) {
      throw new FailClosedError(
        "SCHEMA_INVALID",
        `Lease ttlMs must be positive finite milliseconds, got ${String(input.ttlMs)}`,
      );
    }
    const metadata =
      input.metadata !== undefined ? LeaseMetadataSchema.parse(input.metadata) : undefined;

    return this.runImmediateTransaction(() => {
      const nowMs = this.clock.nowMs();
      const nowIso = new Date(nowMs).toISOString();
      const expiresAtMs = nowMs + Math.trunc(input.ttlMs);
      const expiresAtIso = new Date(expiresAtMs).toISOString();

      const updateResult =
        metadata !== undefined
          ? this.db
              .prepare(
                `UPDATE leases
                 SET heartbeat_at = ?, expires_at = ?, expires_at_ms = ?, metadata_json = ?
                 WHERE resource_key = ? AND fencing_token = ? AND expires_at_ms > ?`,
              )
              .run(
                nowIso,
                expiresAtIso,
                expiresAtMs,
                JSON.stringify(metadata),
                resourceKey,
                input.fencingToken,
                nowMs,
              )
          : this.db
              .prepare(
                `UPDATE leases
                 SET heartbeat_at = ?, expires_at = ?, expires_at_ms = ?
                 WHERE resource_key = ? AND fencing_token = ? AND expires_at_ms > ?`,
              )
              .run(nowIso, expiresAtIso, expiresAtMs, resourceKey, input.fencingToken, nowMs);

      if (updateResult.changes === 0) {
        throw new FailClosedError(
          "STALE_FENCING_TOKEN",
          `Cannot heartbeat lease "${resourceKey}" with stale or expired fencing_token=${String(input.fencingToken)}`,
          { details: { resourceKey, fencingToken: input.fencingToken } },
        );
      }

      const updated = this.db
        .prepare("SELECT * FROM leases WHERE resource_key = ?")
        .get(resourceKey) as {
        resource_key: string;
        owner_worker_id: string;
        fencing_token: number;
        acquired_at: string;
        heartbeat_at: string;
        expires_at: string;
        metadata_json: string | null;
      };

      return this.hydrateLeaseRow(updated);
    });
  }

  public releaseLease(input: ReleaseLeaseInput): void {
    const resourceKey = ResourceKeySchema.parse(input.resourceKey);

    this.runImmediateTransaction(() => {
      const existing = this.db
        .prepare("SELECT owner_worker_id FROM leases WHERE resource_key = ? AND fencing_token = ?")
        .get(resourceKey, input.fencingToken) as { owner_worker_id: string } | undefined;

      if (!existing) {
        throw new FailClosedError(
          "STALE_FENCING_TOKEN",
          `Cannot release lease "${resourceKey}": fencing_token=${String(input.fencingToken)} is no longer active`,
          { details: { resourceKey, fencingToken: input.fencingToken } },
        );
      }

      this.db
        .prepare("DELETE FROM leases WHERE resource_key = ? AND fencing_token = ?")
        .run(resourceKey, input.fencingToken);

      this.appendAuditEventInTx({
        eventType: "LEASE_RELEASED",
        entityType: "lease",
        entityId: resourceKey,
        actorId: input.actorId ?? existing.owner_worker_id,
        fencingToken: input.fencingToken,
        payload: {},
      });
    });
  }

  private assertValidTaskLeaseInTx(taskId: string, fencingToken: number): { owner_worker_id: string } {
    const resourceKey = `task:${taskId}`;
    const nowMs = this.clock.nowMs();
    const row = this.db
      .prepare(
        "SELECT owner_worker_id, fencing_token, expires_at_ms FROM leases WHERE resource_key = ?",
      )
      .get(resourceKey) as
      | {
          owner_worker_id: string;
          fencing_token: number;
          expires_at_ms: number;
        }
      | undefined;

    if (!row || row.fencing_token !== fencingToken || row.expires_at_ms <= nowMs) {
      throw new FailClosedError(
        "STALE_FENCING_TOKEN",
        `Rejected write to task "${taskId}" with stale or expired fencing_token=${String(fencingToken)}`,
        {
          details: {
            taskId,
            providedFencingToken: fencingToken,
            activeFencingToken: row?.fencing_token ?? null,
            leaseExpired: row ? row.expires_at_ms <= nowMs : true,
          },
        },
      );
    }

    return { owner_worker_id: row.owner_worker_id };
  }

  // ---------------------------------------------------------------------------
  // Tasks & Atomic Fenced State Machine
  // ---------------------------------------------------------------------------

  private hydrateTaskRow(row: {
    id: string;
    project_id: string;
    capsule_id: string | null;
    title: string;
    source_issue_ref: string | null;
    priority: number;
    state: string;
    previous_state: string | null;
    worktree_path: string | null;
    branch_name: string | null;
    base_sha: string | null;
    candidate_sha: string | null;
    reviewed_sha: string | null;
    merged_sha: string | null;
    active_ticket_id: string | null;
    attempt_count: number;
    review_rejection_count: number;
    created_at: string;
    updated_at: string;
  }): Task {
    const parsed = TaskSchema.safeParse({
      id: row.id,
      project_id: row.project_id,
      capsule_id: row.capsule_id,
      title: row.title,
      source_issue_ref: row.source_issue_ref,
      priority: row.priority,
      state: row.state,
      previous_state: row.previous_state,
      worktree_path: row.worktree_path,
      branch_name: row.branch_name,
      base_sha: row.base_sha,
      candidate_sha: row.candidate_sha,
      reviewed_sha: row.reviewed_sha,
      merged_sha: row.merged_sha,
      active_ticket_id: row.active_ticket_id,
      attempt_count: row.attempt_count,
      review_rejection_count: row.review_rejection_count,
      created_at: row.created_at,
      updated_at: row.updated_at,
    });
    if (!parsed.success) {
      throw new FailClosedError(
        "UNKNOWN_STATE_STORE_FAILURE",
        `Stored task "${row.id}" failed contract validation`,
        { details: { issues: parsed.error.issues } },
      );
    }
    return parsed.data;
  }

  public enqueueTask(input: EnqueueTaskInput): Task {
    const nowIso = this.clock.nowIso();
    const task = TaskSchema.parse({
      id: input.id,
      project_id: input.projectId,
      capsule_id: input.capsuleId ?? null,
      title: input.title,
      source_issue_ref: input.sourceIssueRef ?? null,
      priority: input.priority ?? 2,
      state: "QUEUED",
      previous_state: null,
      worktree_path: input.worktreePath ?? null,
      branch_name: input.branchName ?? null,
      base_sha: input.baseSha ?? null,
      candidate_sha: null,
      reviewed_sha: null,
      merged_sha: null,
      active_ticket_id: null,
      attempt_count: 0,
      review_rejection_count: 0,
      created_at: nowIso,
      updated_at: nowIso,
    });

    return this.runImmediateTransaction(() => {
      this.db
        .prepare(
          `INSERT INTO tasks (
             id, project_id, capsule_id, title, source_issue_ref, priority, state, previous_state,
             worktree_path, branch_name, base_sha, candidate_sha, reviewed_sha, merged_sha,
             active_ticket_id, attempt_count, review_rejection_count, granted_redline_globs_json,
             created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?)`,
        )
        .run(
          task.id,
          task.project_id,
          task.capsule_id,
          task.title,
          task.source_issue_ref,
          task.priority,
          task.state,
          task.previous_state,
          task.worktree_path,
          task.branch_name,
          task.base_sha,
          task.candidate_sha,
          task.reviewed_sha,
          task.merged_sha,
          task.active_ticket_id,
          task.attempt_count,
          task.review_rejection_count,
          task.created_at,
          task.updated_at,
        );

      this.appendAuditEventInTx({
        eventType: "TASK_ENQUEUED",
        entityType: "task",
        entityId: task.id,
        actorId: input.actorId ?? "control-plane",
        payload: { projectId: task.project_id, priority: task.priority },
      });

      return task;
    });
  }

  public getTask(taskId: string): Task | null {
    this.assertOpen();
    const row = this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(taskId) as
      | Parameters<FoundryStateStore["hydrateTaskRow"]>[0]
      | undefined;
    return row ? this.hydrateTaskRow(row) : null;
  }

  public getGrantedRedlineGlobs(taskId: string): string[] {
    this.assertOpen();
    const row = this.db
      .prepare("SELECT granted_redline_globs_json FROM tasks WHERE id = ?")
      .get(taskId) as { granted_redline_globs_json: string } | undefined;
    if (!row) {
      return [];
    }
    return parseJsonFailClosed<string[]>(
      row.granted_redline_globs_json,
      `tasks.granted_redline_globs_json.${taskId}`,
    );
  }

  public listTasksByState(state: TaskState): Task[] {
    this.assertOpen();
    const rows = this.db
      .prepare(
        "SELECT * FROM tasks WHERE state = ? ORDER BY priority ASC, created_at ASC, id ASC",
      )
      .all(state) as Array<Parameters<FoundryStateStore["hydrateTaskRow"]>[0]>;
    return rows.map((r) => this.hydrateTaskRow(r));
  }

  public claimNextQueuedTask(input: {
    ownerWorkerId: string;
    ttlMs: number;
    metadata?: LeaseMetadata;
  }): { task: Task; lease: Lease } | null {
    if (!Number.isFinite(input.ttlMs) || input.ttlMs <= 0) {
      throw new FailClosedError("SCHEMA_INVALID", "claimNextQueuedTask ttlMs must be > 0");
    }
    const metadata =
      input.metadata !== undefined ? LeaseMetadataSchema.parse(input.metadata) : undefined;

    return this.runImmediateTransaction(() => {
      const nowMs = this.clock.nowMs();
      const nowIso = new Date(nowMs).toISOString();
      const expiresAtMs = nowMs + Math.trunc(input.ttlMs);
      const expiresAtIso = new Date(expiresAtMs).toISOString();

      const candidate = this.db
        .prepare(
          `SELECT t.*
           FROM tasks t
           LEFT JOIN leases l ON l.resource_key = ('task:' || t.id)
           WHERE t.state = 'QUEUED'
             AND (l.resource_key IS NULL OR l.expires_at_ms <= ?)
           ORDER BY t.priority ASC, t.created_at ASC, t.id ASC
           LIMIT 1`,
        )
        .get(nowMs) as Parameters<FoundryStateStore["hydrateTaskRow"]>[0] | undefined;

      if (!candidate) {
        return null;
      }

      const task = this.hydrateTaskRow(candidate);
      assertValidTaskTransition(task.state, "TRIAGING");

      const resourceKey: ResourceKey = `task:${task.id}`;
      const fencingToken = this.nextFencingTokenInTx(resourceKey);
      const leaseMeta: LeaseMetadata = {
        ...metadata,
        state_at_acquire: "TRIAGING",
      };

      this.db
        .prepare(
          `INSERT INTO leases (
             resource_key, owner_worker_id, fencing_token, acquired_at, heartbeat_at, expires_at, expires_at_ms, metadata_json
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(resource_key) DO UPDATE SET
             owner_worker_id = excluded.owner_worker_id,
             fencing_token = excluded.fencing_token,
             acquired_at = excluded.acquired_at,
             heartbeat_at = excluded.heartbeat_at,
             expires_at = excluded.expires_at,
             expires_at_ms = excluded.expires_at_ms,
             metadata_json = excluded.metadata_json`,
        )
        .run(
          resourceKey,
          input.ownerWorkerId,
          fencingToken,
          nowIso,
          nowIso,
          expiresAtIso,
          expiresAtMs,
          JSON.stringify(leaseMeta),
        );

      this.db
        .prepare(
          `UPDATE tasks
           SET state = 'TRIAGING', previous_state = 'QUEUED', attempt_count = attempt_count + 1, updated_at = ?
           WHERE id = ?`,
        )
        .run(nowIso, task.id);

      this.appendAuditEventInTx({
        eventType: "TASK_CLAIMED",
        entityType: "task",
        entityId: task.id,
        actorId: input.ownerWorkerId,
        fencingToken,
        payload: { fromState: "QUEUED", toState: "TRIAGING", expiresAt: expiresAtIso },
      });

      const updatedRow = this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(task.id) as Parameters<
        FoundryStateStore["hydrateTaskRow"]
      >[0];

      return {
        task: this.hydrateTaskRow(updatedRow),
        lease: LeaseSchema.parse({
          resource_key: resourceKey,
          owner_worker_id: input.ownerWorkerId,
          fencing_token: fencingToken,
          acquired_at: nowIso,
          heartbeat_at: nowIso,
          expires_at: expiresAtIso,
          metadata: leaseMeta,
        }),
      };
    });
  }

  public claimNextResumableTask(input: {
    ownerWorkerId: string;
    ttlMs: number;
    states?: readonly TaskState[];
    metadata?: LeaseMetadata;
  }): { task: Task; lease: Lease } | null {
    if (!Number.isFinite(input.ttlMs) || input.ttlMs <= 0) {
      throw new FailClosedError("SCHEMA_INVALID", "claimNextResumableTask ttlMs must be > 0");
    }
    const targetStates = input.states ?? [
      "READY_TO_MERGE",
      "REVIEWING",
      "VISUAL_QA",
      "ANVIL_GATING",
      "IMPLEMENTING",
      "TRIAGING",
    ];
    if (targetStates.length === 0) {
      return null;
    }
    const metadata =
      input.metadata !== undefined ? LeaseMetadataSchema.parse(input.metadata) : undefined;

    return this.runImmediateTransaction(() => {
      const nowMs = this.clock.nowMs();
      const nowIso = new Date(nowMs).toISOString();
      const expiresAtMs = nowMs + Math.trunc(input.ttlMs);
      const expiresAtIso = new Date(expiresAtMs).toISOString();

      const placeholders = targetStates.map(() => "?").join(", ");
      const candidate = this.db
        .prepare(
          `SELECT t.*
           FROM tasks t
           LEFT JOIN leases l ON l.resource_key = ('task:' || t.id)
           WHERE t.state IN (${placeholders})
             AND (l.resource_key IS NULL OR l.expires_at_ms <= ?)
           ORDER BY t.priority ASC, t.updated_at ASC, t.id ASC
           LIMIT 1`,
        )
        .get(...targetStates, nowMs) as
        | Parameters<FoundryStateStore["hydrateTaskRow"]>[0]
        | undefined;

      if (!candidate) {
        return null;
      }

      const task = this.hydrateTaskRow(candidate);
      const resourceKey: ResourceKey = `task:${task.id}`;
      const fencingToken = this.nextFencingTokenInTx(resourceKey);
      const leaseMeta: LeaseMetadata = {
        ...metadata,
        state_at_acquire: task.state,
      };

      this.db
        .prepare(
          `INSERT INTO leases (
             resource_key, owner_worker_id, fencing_token, acquired_at, heartbeat_at, expires_at, expires_at_ms, metadata_json
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(resource_key) DO UPDATE SET
             owner_worker_id = excluded.owner_worker_id,
             fencing_token = excluded.fencing_token,
             acquired_at = excluded.acquired_at,
             heartbeat_at = excluded.heartbeat_at,
             expires_at = excluded.expires_at,
             expires_at_ms = excluded.expires_at_ms,
             metadata_json = excluded.metadata_json`,
        )
        .run(
          resourceKey,
          input.ownerWorkerId,
          fencingToken,
          nowIso,
          nowIso,
          expiresAtIso,
          expiresAtMs,
          JSON.stringify(leaseMeta),
        );

      this.appendAuditEventInTx({
        eventType: "TASK_RESUMED_CLAIMED",
        entityType: "task",
        entityId: task.id,
        actorId: input.ownerWorkerId,
        fencingToken,
        payload: { state: task.state, expiresAt: expiresAtIso },
      });

      return {
        task,
        lease: LeaseSchema.parse({
          resource_key: resourceKey,
          owner_worker_id: input.ownerWorkerId,
          fencing_token: fencingToken,
          acquired_at: nowIso,
          heartbeat_at: nowIso,
          expires_at: expiresAtIso,
          metadata: leaseMeta,
        }),
      };
    });
  }

  public transitionTaskState(input: TransitionTaskInput): Task {
    return this.runImmediateTransaction(() => {
      const leaseOwner = this.assertValidTaskLeaseInTx(input.taskId, input.fencingToken);
      const existingRow = this.db
        .prepare("SELECT * FROM tasks WHERE id = ?")
        .get(input.taskId) as Parameters<FoundryStateStore["hydrateTaskRow"]>[0] | undefined;

      if (!existingRow) {
        throw new FailClosedError(
          "SUBSYSTEM_INVARIANT_VIOLATION",
          `Task "${input.taskId}" does not exist`,
        );
      }

      const currentTask = this.hydrateTaskRow(existingRow);
      assertValidTaskTransition(currentTask.state, input.toState);

      const nowIso = this.clock.nowIso();
      const patch = input.patch ?? {};

      const nextWorktreePath =
        patch.worktreePath !== undefined ? patch.worktreePath : currentTask.worktree_path;
      const nextBranchName =
        patch.branchName !== undefined ? patch.branchName : currentTask.branch_name;
      const nextBaseSha = patch.baseSha !== undefined ? patch.baseSha : currentTask.base_sha;
      const nextCandidateSha =
        patch.candidateSha !== undefined ? patch.candidateSha : currentTask.candidate_sha;
      const nextReviewedSha =
        patch.reviewedSha !== undefined ? patch.reviewedSha : currentTask.reviewed_sha;
      const nextMergedSha =
        patch.mergedSha !== undefined ? patch.mergedSha : currentTask.merged_sha;
      const nextAttemptCount =
        currentTask.attempt_count + (patch.incrementAttemptCount ? 1 : 0);
      const nextRejectionCount =
        currentTask.review_rejection_count + (patch.incrementReviewRejectionCount ? 1 : 0);

      // Validate target candidate through TaskSchema BEFORE committing SQLite write.
      const validatedNext = TaskSchema.parse({
        ...currentTask,
        state: input.toState,
        previous_state: currentTask.state,
        worktree_path: nextWorktreePath,
        branch_name: nextBranchName,
        base_sha: nextBaseSha,
        candidate_sha: nextCandidateSha,
        reviewed_sha: nextReviewedSha,
        merged_sha: nextMergedSha,
        attempt_count: nextAttemptCount,
        review_rejection_count: nextRejectionCount,
        updated_at: nowIso,
      });

      this.db
        .prepare(
          `UPDATE tasks
           SET state = ?,
               previous_state = ?,
               worktree_path = ?,
               branch_name = ?,
               base_sha = ?,
               candidate_sha = ?,
               reviewed_sha = ?,
               merged_sha = ?,
               attempt_count = ?,
               review_rejection_count = ?,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(
          validatedNext.state,
          validatedNext.previous_state,
          validatedNext.worktree_path,
          validatedNext.branch_name,
          validatedNext.base_sha,
          validatedNext.candidate_sha,
          validatedNext.reviewed_sha,
          validatedNext.merged_sha,
          validatedNext.attempt_count,
          validatedNext.review_rejection_count,
          validatedNext.updated_at,
          validatedNext.id,
        );

      this.appendAuditEventInTx({
        eventType: "TASK_STATE_TRANSITIONED",
        entityType: "task",
        entityId: validatedNext.id,
        actorId: input.actorId ?? leaseOwner.owner_worker_id,
        fencingToken: input.fencingToken,
        payload: {
          fromState: currentTask.state,
          toState: validatedNext.state,
          candidateSha: validatedNext.candidate_sha,
          reviewedSha: validatedNext.reviewed_sha,
          mergedSha: validatedNext.merged_sha,
        },
      });

      return validatedNext;
    });
  }

  // ---------------------------------------------------------------------------
  // Non-Blocking Human Decision Parking & Cryptographic Resumption
  // ---------------------------------------------------------------------------

  public parkTaskForDecision(input: ParkTaskForDecisionInput): {
    task: Task;
    ticket: DecisionTicket;
  } {
    const validatedTicket = DecisionTicketSchema.parse(input.ticket);
    if (validatedTicket.task_id !== input.taskId) {
      throw new FailClosedError(
        "SUBSYSTEM_INVARIANT_VIOLATION",
        `DecisionTicket task_id "${validatedTicket.task_id}" does not match target task "${input.taskId}"`,
      );
    }

    return this.runImmediateTransaction(() => {
      const leaseOwner = this.assertValidTaskLeaseInTx(input.taskId, input.fencingToken);
      const taskRow = this.db
        .prepare("SELECT * FROM tasks WHERE id = ?")
        .get(input.taskId) as Parameters<FoundryStateStore["hydrateTaskRow"]>[0] | undefined;

      if (!taskRow) {
        throw new FailClosedError(
          "SUBSYSTEM_INVARIANT_VIOLATION",
          `Task "${input.taskId}" does not exist`,
        );
      }

      const currentTask = this.hydrateTaskRow(taskRow);
      assertValidTaskTransition(currentTask.state, "AWAITING_HUMAN");

      const nowIso = this.clock.nowIso();
      const expiresAtMs = Date.parse(validatedTicket.expires_at);

      this.db
        .prepare(
          `INSERT INTO decision_tickets (
             id, task_id, project_id, reason, status, tldr, base_head_sha, parked_from_state,
             evidence_links_json, options_json, notify_channels_json, hmac_signature,
             created_at, expires_at, expires_at_ms, resolved_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
        )
        .run(
          validatedTicket.id,
          validatedTicket.task_id,
          validatedTicket.project_id,
          validatedTicket.reason,
          "OPEN",
          validatedTicket.tldr,
          validatedTicket.base_head_sha,
          currentTask.state,
          JSON.stringify(validatedTicket.evidence_links),
          JSON.stringify(validatedTicket.options),
          JSON.stringify(validatedTicket.notify_channels),
          validatedTicket.hmac_signature,
          validatedTicket.created_at,
          validatedTicket.expires_at,
          expiresAtMs,
        );

      this.db
        .prepare(
          `UPDATE tasks
           SET state = 'AWAITING_HUMAN',
               previous_state = ?,
               active_ticket_id = ?,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(currentTask.state, validatedTicket.id, nowIso, currentTask.id);

      // Immediately free the task lease and any compute slot leases in the same atomic transaction.
      const keysToRelease = new Set<ResourceKey>([
        `task:${input.taskId}`,
        ...(input.releaseResourceKeys ?? []),
      ]);
      for (const key of keysToRelease) {
        ResourceKeySchema.parse(key);
        this.db.prepare("DELETE FROM leases WHERE resource_key = ?").run(key);
      }

      this.appendAuditEventInTx({
        eventType: "TASK_PARKED_AWAITING_HUMAN",
        entityType: "task",
        entityId: currentTask.id,
        actorId: input.actorId ?? leaseOwner.owner_worker_id,
        fencingToken: input.fencingToken,
        payload: {
          ticketId: validatedTicket.id,
          reason: validatedTicket.reason,
          parkedFromState: currentTask.state,
          baseHeadSha: validatedTicket.base_head_sha,
          releasedResources: [...keysToRelease],
        },
      });

      const updatedTaskRow = this.db
        .prepare("SELECT * FROM tasks WHERE id = ?")
        .get(currentTask.id) as Parameters<FoundryStateStore["hydrateTaskRow"]>[0];

      return {
        task: this.hydrateTaskRow(updatedTaskRow),
        ticket: this.getDecisionTicket(validatedTicket.id)!,
      };
    });
  }

  public getDecisionTicket(ticketId: string): DecisionTicket | null {
    this.assertOpen();
    const row = this.db
      .prepare("SELECT * FROM decision_tickets WHERE id = ?")
      .get(ticketId) as
      | {
          id: string;
          task_id: string;
          project_id: string;
          reason: string;
          status: string;
          tldr: string;
          base_head_sha: string;
          parked_from_state: string;
          evidence_links_json: string;
          options_json: string;
          notify_channels_json: string;
          hmac_signature: string;
          created_at: string;
          expires_at: string;
          resolved_at: string | null;
        }
      | undefined;

    if (!row) {
      return null;
    }

    return DecisionTicketSchema.parse({
      id: row.id,
      task_id: row.task_id,
      project_id: row.project_id,
      reason: row.reason,
      status: row.status,
      tldr: row.tldr,
      base_head_sha: row.base_head_sha,
      parked_from_state: row.parked_from_state,
      evidence_links: parseJsonFailClosed<unknown>(
        row.evidence_links_json,
        `decision_tickets.evidence_links.${row.id}`,
      ),
      options: parseJsonFailClosed<unknown>(
        row.options_json,
        `decision_tickets.options.${row.id}`,
      ),
      notify_channels: parseJsonFailClosed<unknown>(
        row.notify_channels_json,
        `decision_tickets.notify_channels.${row.id}`,
      ),
      hmac_signature: row.hmac_signature,
      created_at: row.created_at,
      expires_at: row.expires_at,
      resolved_at: row.resolved_at,
    });
  }

  public getDecisionResolutionForTicket(ticketId: string): DecisionResolution | null {
    this.assertOpen();
    const row = this.db
      .prepare("SELECT * FROM decision_resolutions WHERE ticket_id = ?")
      .get(ticketId) as
      | {
          id: string;
          ticket_id: string;
          task_id: string;
          selected_option_id: string;
          actor_id: string;
          channel: string;
          delivery_id: string;
          reviewed_head_sha: string;
          guidance_note: string | null;
          granted_redline_globs_json: string;
          hmac_verified: number;
          raw_payload_sha256: string;
          resolved_at: string;
        }
      | undefined;

    if (!row) {
      return null;
    }

    return DecisionResolutionSchema.parse({
      id: row.id,
      ticket_id: row.ticket_id,
      task_id: row.task_id,
      selected_option_id: row.selected_option_id,
      actor_id: row.actor_id,
      channel: row.channel,
      delivery_id: row.delivery_id,
      reviewed_head_sha: row.reviewed_head_sha,
      ...(row.guidance_note !== null ? { guidance_note: row.guidance_note } : {}),
      granted_redline_globs: parseJsonFailClosed<unknown>(
        row.granted_redline_globs_json,
        `decision_resolutions.granted_redline_globs.${row.id}`,
      ),
      hmac_verified: row.hmac_verified === 1,
      raw_payload_sha256: row.raw_payload_sha256,
      resolved_at: row.resolved_at,
    });
  }

  public resolveDecisionTicket(input: ResolveDecisionTicketInput): {
    resolution: DecisionResolution;
    ticket: DecisionTicket;
    task: Task;
  } {
    // Check expiry first so an expired ticket persists status='EXPIRED' even though resolution throws.
    let expiredDetected = false;

    const outcome = this.runImmediateTransaction(() => {
      const nowMs = this.clock.nowMs();
      const nowIso = new Date(nowMs).toISOString();

      const replayRow = this.db
        .prepare("SELECT delivery_id FROM webhook_deliveries WHERE delivery_id = ?")
        .get(input.deliveryId) as { delivery_id: string } | undefined;

      if (replayRow) {
        throw new FailClosedError(
          "REPLAY_DETECTED",
          `Duplicate webhook delivery_id "${input.deliveryId}" rejected`,
          { details: { deliveryId: input.deliveryId, ticketId: input.ticketId } },
        );
      }

      const ticket = this.getDecisionTicket(input.ticketId);
      if (!ticket) {
        throw new FailClosedError(
          "TICKET_NOT_OPEN",
          `DecisionTicket "${input.ticketId}" does not exist`,
        );
      }

      if (ticket.status !== "OPEN") {
        throw new FailClosedError(
          "TICKET_NOT_OPEN",
          `DecisionTicket "${ticket.id}" is "${ticket.status}", expected "OPEN"`,
          { details: { ticketId: ticket.id, status: ticket.status } },
        );
      }

      if (nowMs >= Date.parse(ticket.expires_at)) {
        this.db
          .prepare("UPDATE decision_tickets SET status = 'EXPIRED' WHERE id = ?")
          .run(ticket.id);
        this.appendAuditEventInTx({
          eventType: "DECISION_TICKET_EXPIRED",
          entityType: "decision_ticket",
          entityId: ticket.id,
          actorId: "control-plane",
          payload: { expiresAt: ticket.expires_at, attemptedBy: input.actorId },
        });
        expiredDetected = true;
        return null;
      }

      const task = this.getTask(ticket.task_id);
      if (!task || task.state !== "AWAITING_HUMAN") {
        throw new FailClosedError(
          "SUBSYSTEM_INVARIANT_VIOLATION",
          `Task "${ticket.task_id}" is in state "${String(task?.state)}", expected "AWAITING_HUMAN"`,
        );
      }

      const expectedSha = (task.candidate_sha ?? task.base_sha ?? ticket.base_head_sha).toLowerCase();
      if (
        input.reviewedHeadSha.toLowerCase() !== ticket.base_head_sha.toLowerCase() ||
        expectedSha !== ticket.base_head_sha.toLowerCase()
      ) {
        throw new FailClosedError(
          "STALE_HEAD_SHA",
          `Decision resolution SHA "${input.reviewedHeadSha}" does not match ticket/task head SHA "${expectedSha}"`,
          {
            details: {
              ticketId: ticket.id,
              reviewedHeadSha: input.reviewedHeadSha,
              ticketBaseHeadSha: ticket.base_head_sha,
              currentTaskSha: expectedSha,
            },
          },
        );
      }

      const option = ticket.options.find((o) => o.id === input.selectedOptionId);
      if (!option) {
        throw new FailClosedError(
          "INVALID_DECISION_OPTION",
          `Option "${input.selectedOptionId}" is not valid for ticket "${ticket.id}"`,
          { details: { ticketId: ticket.id, selectedOptionId: input.selectedOptionId } },
        );
      }

      const nextState: TaskState =
        option.effect === "ABORT_TASK" ? "FAILED" : (option.resume_state as TaskState);
      assertValidTaskTransition("AWAITING_HUMAN", nextState);

      const resolution = DecisionResolutionSchema.parse({
        id: input.resolutionId,
        ticket_id: ticket.id,
        task_id: task.id,
        selected_option_id: option.id,
        actor_id: input.actorId,
        channel: input.channel,
        delivery_id: input.deliveryId,
        reviewed_head_sha: input.reviewedHeadSha,
        ...(input.guidanceNote !== undefined ? { guidance_note: input.guidanceNote } : {}),
        granted_redline_globs: option.granted_redline_globs,
        hmac_verified: true,
        raw_payload_sha256: input.rawPayloadSha256,
        resolved_at: nowIso,
      });

      this.db
        .prepare(
          `INSERT INTO webhook_deliveries (delivery_id, channel, ticket_id, payload_sha256, received_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(
          resolution.delivery_id,
          resolution.channel,
          ticket.id,
          resolution.raw_payload_sha256,
          nowIso,
        );

      this.db
        .prepare(
          `INSERT INTO decision_resolutions (
             id, ticket_id, task_id, selected_option_id, actor_id, channel, delivery_id,
             reviewed_head_sha, guidance_note, granted_redline_globs_json,
             hmac_verified, raw_payload_sha256, resolved_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        )
        .run(
          resolution.id,
          resolution.ticket_id,
          resolution.task_id,
          resolution.selected_option_id,
          resolution.actor_id,
          resolution.channel,
          resolution.delivery_id,
          resolution.reviewed_head_sha,
          resolution.guidance_note ?? null,
          JSON.stringify(resolution.granted_redline_globs),
          resolution.raw_payload_sha256,
          resolution.resolved_at,
        );

      this.db
        .prepare("UPDATE decision_tickets SET status = 'RESOLVED', resolved_at = ? WHERE id = ?")
        .run(nowIso, ticket.id);

      const mergedGlobs = [
        ...new Set([...this.getGrantedRedlineGlobs(task.id), ...resolution.granted_redline_globs]),
      ];

      this.db
        .prepare(
          `UPDATE tasks
           SET state = ?,
               previous_state = 'AWAITING_HUMAN',
               active_ticket_id = NULL,
               granted_redline_globs_json = ?,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(nextState, JSON.stringify(mergedGlobs), nowIso, task.id);

      this.appendAuditEventInTx({
        eventType: "DECISION_TICKET_RESOLVED",
        entityType: "decision_ticket",
        entityId: ticket.id,
        actorId: resolution.actor_id,
        payload: {
          resolutionId: resolution.id,
          selectedOptionId: resolution.selected_option_id,
          channel: resolution.channel,
          deliveryId: resolution.delivery_id,
          reviewedHeadSha: resolution.reviewed_head_sha,
          resumedState: nextState,
        },
      });

      return {
        resolution,
        ticket: this.getDecisionTicket(ticket.id)!,
        task: this.getTask(task.id)!,
      };
    });

    if (expiredDetected || outcome === null) {
      throw new FailClosedError(
        "TICKET_EXPIRED",
        `DecisionTicket "${input.ticketId}" expired prior to resolution`,
        { details: { ticketId: input.ticketId } },
      );
    }

    return outcome;
  }

  // ---------------------------------------------------------------------------
  // Crash Recovery of Expired Leases
  // ---------------------------------------------------------------------------

  public async recoverExpiredLeases(
    options: RecoverExpiredLeasesOptions = {},
  ): Promise<ReclaimedLeaseReport[]> {
    this.assertOpen();
    const nowMs = this.clock.nowMs();
    const expiredRows = this.db
      .prepare("SELECT * FROM leases WHERE expires_at_ms <= ? ORDER BY resource_key ASC")
      .all(nowMs) as Array<{
      resource_key: string;
      owner_worker_id: string;
      fencing_token: number;
      acquired_at: string;
      heartbeat_at: string;
      expires_at: string;
      expires_at_ms: number;
      metadata_json: string | null;
    }>;

    const reports: ReclaimedLeaseReport[] = [];

    for (const row of expiredRows) {
      const lease = this.hydrateLeaseRow(row);
      const pgid = lease.metadata?.pgid;

      // Step 1: Advance monotonic fencing barrier in SQLite first so zombie writes fail immediately.
      const barrierResult = this.runImmediateTransaction(() => {
        const currentCheck = this.db
          .prepare("SELECT fencing_token, expires_at_ms FROM leases WHERE resource_key = ?")
          .get(lease.resource_key) as
          | { fencing_token: number; expires_at_ms: number }
          | undefined;

        if (
          !currentCheck ||
          currentCheck.fencing_token !== lease.fencing_token ||
          currentCheck.expires_at_ms > this.clock.nowMs()
        ) {
          return null;
        }

        const nextBarrier = this.nextFencingTokenInTx(lease.resource_key);
        this.db
          .prepare("DELETE FROM leases WHERE resource_key = ? AND fencing_token = ?")
          .run(lease.resource_key, lease.fencing_token);

        const taskId = lease.resource_key.startsWith("task:")
          ? lease.resource_key.slice("task:".length)
          : undefined;
        const task = taskId ? this.getTask(taskId) : null;

        this.appendAuditEventInTx({
          eventType: "CRASH_RECOVERY_LEASE_RECLAIMED",
          entityType: "lease",
          entityId: lease.resource_key,
          actorId: "crash-recovery",
          fencingToken: nextBarrier,
          payload: {
            previousOwner: lease.owner_worker_id,
            expiredFencingToken: lease.fencing_token,
            pgid: pgid ?? null,
            committedTaskState: task?.state ?? null,
          },
        });

        return { nextBarrier, taskId, task };
      });

      if (!barrierResult) {
        continue;
      }

      // Step 2: Reap orphaned process group if recorded on lease metadata.
      if (pgid !== undefined && options.reapProcessGroup) {
        await options.reapProcessGroup(pgid);
      }

      // Step 3: Inspect worktree state if task had an assigned worktree_path.
      let worktreeInspection: WorktreeInspectionSummary | undefined;
      if (barrierResult.task?.worktree_path && options.inspectWorktree) {
        worktreeInspection = await options.inspectWorktree(barrierResult.task.worktree_path);
      }

      reports.push({
        resourceKey: lease.resource_key,
        previousOwnerWorkerId: lease.owner_worker_id,
        expiredFencingToken: lease.fencing_token,
        nextFencingTokenBarrier: barrierResult.nextBarrier,
        ...(pgid !== undefined ? { reapedPgid: pgid } : {}),
        ...(barrierResult.taskId !== undefined ? { taskId: barrierResult.taskId } : {}),
        ...(barrierResult.task ? { committedTaskState: barrierResult.task.state } : {}),
        ...(worktreeInspection !== undefined ? { worktreeInspection } : {}),
      });
    }

    return reports;
  }

  // ---------------------------------------------------------------------------
  // Release Soak Ledger
  // ---------------------------------------------------------------------------

  public recordReleaseArtifact(entry: ReleaseLedgerEntry, actorId = "release-promoter"): void {
    this.runImmediateTransaction(() => {
      this.db
        .prepare(
          `INSERT INTO release_ledger (
             id, project_id, task_id, channel, version, commit_sha, artifact_sha256,
             status, soak_started_at, soak_expires_at, promoted_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          entry.id,
          entry.projectId,
          entry.taskId,
          entry.channel,
          entry.version,
          entry.commitSha,
          entry.artifactSha256,
          entry.status,
          entry.soakStartedAt,
          entry.soakExpiresAt,
          entry.promotedAt,
        );

      this.appendAuditEventInTx({
        eventType: "RELEASE_ARTIFACT_RECORDED",
        entityType: "release",
        entityId: entry.id,
        actorId,
        payload: {
          taskId: entry.taskId,
          channel: entry.channel,
          version: entry.version,
          commitSha: entry.commitSha,
          status: entry.status,
        },
      });
    });
  }

  public listReleasesForTask(taskId: string): ReleaseLedgerEntry[] {
    this.assertOpen();
    const rows = this.db
      .prepare("SELECT * FROM release_ledger WHERE task_id = ? ORDER BY soak_started_at ASC")
      .all(taskId) as Array<{
      id: string;
      project_id: string;
      task_id: string;
      channel: string;
      version: string;
      commit_sha: string;
      artifact_sha256: string;
      status: ReleaseLedgerEntry["status"];
      soak_started_at: string;
      soak_expires_at: string;
      promoted_at: string | null;
    }>;

    return rows.map((r) => ({
      id: r.id,
      projectId: r.project_id,
      taskId: r.task_id,
      channel: r.channel,
      version: r.version,
      commitSha: r.commit_sha,
      artifactSha256: r.artifact_sha256,
      status: r.status,
      soakStartedAt: r.soak_started_at,
      soakExpiresAt: r.soak_expires_at,
      promotedAt: r.promoted_at,
    }));
  }
}
