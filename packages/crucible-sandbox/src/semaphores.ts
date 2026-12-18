import { FailClosedError, type ResourceKey, type TaskPriority } from "@foundry/contracts";

export type SlotTier = "light" | "heavy";

export interface HostSlotGovernorOptions {
  lightSlots?: number;
  heavySlots?: number;
}

export interface AcquireSlotOptions {
  tier: SlotTier;
  taskId: string;
  priority?: TaskPriority;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface SlotPermit {
  readonly tier: SlotTier;
  readonly slotIndex: number;
  readonly resourceKey: ResourceKey;
  readonly ownerTaskId: string;
  release(): void;
}

export interface SlotTierSnapshot {
  capacity: number;
  inUse: number;
  queued: number;
  activeOwners: ReadonlyArray<{ slotIndex: number; taskId: string }>;
}

interface QueuedWaiter {
  seq: number;
  taskId: string;
  priority: TaskPriority;
  resolve: (permit: SlotPermit) => void;
  reject: (err: Error) => void;
  cleanup: () => void;
}

class PrioritySlotPool {
  public readonly tier: SlotTier;
  public readonly capacity: number;
  private readonly freeIndices: number[] = [];
  private readonly activeByIndex = new Map<number, string>();
  private readonly queue: QueuedWaiter[] = [];
  private nextSeq = 1;

  public constructor(tier: SlotTier, capacity: number) {
    if (!Number.isInteger(capacity) || capacity < 1) {
      throw new FailClosedError(
        "SCHEMA_INVALID",
        `HostSlotGovernor ${tier} capacity must be an integer >= 1, got ${String(capacity)}`,
      );
    }
    this.tier = tier;
    this.capacity = capacity;
    for (let i = 0; i < capacity; i += 1) {
      this.freeIndices.push(i);
    }
  }

  public snapshot(): SlotTierSnapshot {
    const activeOwners = [...this.activeByIndex.entries()]
      .sort(([a], [b]) => a - b)
      .map(([slotIndex, taskId]) => ({ slotIndex, taskId }));
    return {
      capacity: this.capacity,
      inUse: this.activeByIndex.size,
      queued: this.queue.length,
      activeOwners,
    };
  }

  private createPermit(slotIndex: number, taskId: string): SlotPermit {
    this.activeByIndex.set(slotIndex, taskId);
    const resourceKey: ResourceKey = `slot:${this.tier}:${String(slotIndex)}`;
    let released = false;

    return {
      tier: this.tier,
      slotIndex,
      resourceKey,
      ownerTaskId: taskId,
      release: (): void => {
        if (released) {
          return;
        }
        released = true;
        this.activeByIndex.delete(slotIndex);
        this.dispatchNextOrReturnIndex(slotIndex);
      },
    };
  }

  private dispatchNextOrReturnIndex(slotIndex: number): void {
    const nextWaiter = this.queue.shift();
    if (nextWaiter) {
      nextWaiter.cleanup();
      nextWaiter.resolve(this.createPermit(slotIndex, nextWaiter.taskId));
      return;
    }
    this.freeIndices.push(slotIndex);
    this.freeIndices.sort((a, b) => a - b);
  }

  public acquire(options: AcquireSlotOptions): Promise<SlotPermit> {
    if (options.signal?.aborted) {
      return Promise.reject(
        new FailClosedError("LEASE_CONFLICT", `Aborted while acquiring ${this.tier} slot`),
      );
    }

    const immediateIdx = this.freeIndices.shift();
    if (immediateIdx !== undefined) {
      return Promise.resolve(this.createPermit(immediateIdx, options.taskId));
    }

    return new Promise<SlotPermit>((resolve, reject) => {
      const priority: TaskPriority = options.priority ?? 2;
      const seq = this.nextSeq++;
      let timer: NodeJS.Timeout | undefined;

      const removeFromQueue = (): void => {
        const idx = this.queue.findIndex((w) => w.seq === seq);
        if (idx !== -1) {
          this.queue.splice(idx, 1);
        }
      };

      const onAbort = (): void => {
        removeFromQueue();
        cleanup();
        reject(
          new FailClosedError(
            "LEASE_CONFLICT",
            `Aborted waiting for ${this.tier} slot (task=${options.taskId})`,
          ),
        );
      };

      const cleanup = (): void => {
        if (timer) clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
      };

      if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
        timer = setTimeout(() => {
          removeFromQueue();
          cleanup();
          reject(
            new FailClosedError(
              "LEASE_CONFLICT",
              `Timed out after ${String(options.timeoutMs)}ms waiting for ${this.tier} slot`,
            ),
          );
        }, options.timeoutMs);
      }

      options.signal?.addEventListener("abort", onAbort, { once: true });

      this.queue.push({
        seq,
        taskId: options.taskId,
        priority,
        resolve,
        reject,
        cleanup,
      });

      this.queue.sort((a, b) => {
        if (a.priority !== b.priority) {
          return a.priority - b.priority;
        }
        return a.seq - b.seq;
      });
    });
  }
}

/**
 * Two-tier host resource governor:
 * - Light Slots (default 4): parallel triage, implementation, targeted single-file gates.
 * - Heavy Slot (default 1): exclusive full workspace typecheck, test/bench runs, and 2x Playwright recordings.
 */
export class HostSlotGovernor {
  private readonly lightPool: PrioritySlotPool;
  private readonly heavyPool: PrioritySlotPool;

  public constructor(options: HostSlotGovernorOptions = {}) {
    const lightCapacity =
      options.lightSlots ??
      (process.env.FOUNDRY_LIGHT_SLOTS ? Number(process.env.FOUNDRY_LIGHT_SLOTS) : 4);
    const heavyCapacity =
      options.heavySlots ??
      (process.env.FOUNDRY_HEAVY_VERIFY_SLOTS
        ? Number(process.env.FOUNDRY_HEAVY_VERIFY_SLOTS)
        : 1);

    this.lightPool = new PrioritySlotPool("light", lightCapacity);
    this.heavyPool = new PrioritySlotPool("heavy", heavyCapacity);
  }

  public acquireLight(
    taskId: string,
    options?: Omit<AcquireSlotOptions, "tier" | "taskId">,
  ): Promise<SlotPermit> {
    return this.lightPool.acquire({ ...options, tier: "light", taskId });
  }

  public acquireHeavy(
    taskId: string,
    options?: Omit<AcquireSlotOptions, "tier" | "taskId">,
  ): Promise<SlotPermit> {
    return this.heavyPool.acquire({ ...options, tier: "heavy", taskId });
  }

  public async withHeavySlot<T>(
    taskId: string,
    fn: (permit: SlotPermit) => Promise<T>,
    options?: Omit<AcquireSlotOptions, "tier" | "taskId">,
  ): Promise<T> {
    const permit = await this.acquireHeavy(taskId, options);
    try {
      return await fn(permit);
    } finally {
      permit.release();
    }
  }

  public snapshot(): { light: SlotTierSnapshot; heavy: SlotTierSnapshot } {
    return {
      light: this.lightPool.snapshot(),
      heavy: this.heavyPool.snapshot(),
    };
  }
}
