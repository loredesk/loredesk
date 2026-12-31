import { AclService } from "./acl/index.js";
import { ActorService } from "./actors.js";
import { type Clock, systemClock } from "./clock.js";
import { type AgentWriteMode, ChangeService } from "./concepts/change-service.js";
import { GitSyncService, type GitSyncServiceOptions } from "./git-sync/index.js";
import { GraphService } from "./graph/graph-service.js";
import type { RandomBytes } from "./ids.js";
import { PublicReadService } from "./public-read.js";
import { RetentionService } from "./retention/index.js";
import { Scheduler, type SleepConfig } from "./scheduler/index.js";
import { ScratchService, type ScratchServiceOptions } from "./scratch/scratch-service.js";
import type { EmbeddingProvider } from "./search/embeddings.js";
import type { PartialRankingWeights } from "./search/ranking.js";
import { SearchService } from "./search/search-service.js";
import {
  VectorEmbeddingService,
  type VectorEmbeddingServiceOptions,
} from "./search/vector-search.js";
import { SleepService } from "./sleep/sleep-service.js";
import { ensureDeskId } from "./storage/desk-id.js";
import { openDatabase } from "./storage/open.js";
import type { Storage } from "./storage/types.js";
import { CoordinationService } from "./tasks/coordination-service.js";
import { InboxService } from "./tasks/inbox-service.js";
import { ProjectService } from "./tasks/project-service.js";
import { TaskService } from "./tasks/task-service.js";
import { loadDeskTimezone, setDeskTimezone, unsetDeskTimezone } from "./tasks/timezone.js";
import { WebhookService, type WebhookServiceOptions } from "./webhooks/index.js";

export type WebhookDeskOptions = Pick<
  WebhookServiceOptions,
  "allowPrivate" | "lookup" | "backoffMs" | "maxAttempts" | "maxConsecutiveFailures"
>;

export type GitSyncDeskOptions = Pick<
  GitSyncServiceOptions,
  "allowPrivate" | "allowLocalRemote" | "gitRunner" | "timeoutMs"
>;

export type EmbeddingsDeskOptions = Pick<
  VectorEmbeddingServiceOptions,
  "provider" | "autoSync" | "minSimilarity" | "onError"
>;

export interface DeskOptions {
  storage: Storage;
  clock?: Clock;
  agentWrites?: AgentWriteMode;
  random?: RandomBytes;
  scratch?: Pick<ScratchServiceOptions, "maxBytes" | "maxKeys" | "defaultTtlMs">;
  /** Optional sleep trigger and guardrail configuration. */
  sleep?: SleepConfig;
  /** Optional scheduler tick interval override in milliseconds (default 30_000). */
  schedulerTickMs?: number;
  /** Optional webhook SSRF / retry configuration. */
  webhooks?: WebhookDeskOptions;
  /** Optional Git sync OKF mirror configuration. */
  gitSync?: GitSyncDeskOptions;
  /** Optional hybrid vector embeddings configuration (off by default). */
  embeddings?: EmbeddingsDeskOptions;
  /** Shorthand for `embeddings: { provider }` (off by default). */
  embeddingProvider?: EmbeddingProvider;
  /** Optional ranking weight overrides for search and orient key concepts. */
  ranking?: PartialRankingWeights;
}

export interface OpenDeskOptions extends Omit<DeskOptions, "storage"> {
  /** SQLite file path or ':memory:'. */
  path?: string;
}

export interface DeskHealthCounts {
  okf_pages: number;
  tasks: number;
}

export interface Desk {
  readonly storage: Storage;
  readonly clock: Clock;
  readonly agentWrites: AgentWriteMode;
  readonly actors: ActorService;
  readonly acl: AclService;
  readonly changes: ChangeService;
  readonly search: SearchService;
  readonly embeddings: VectorEmbeddingService;
  readonly projects: ProjectService;
  readonly tasks: TaskService;
  readonly coordination: CoordinationService;
  readonly inbox: InboxService;
  readonly scratch: ScratchService;
  readonly sleep: SleepService;
  readonly scheduler: Scheduler;
  readonly graph: GraphService;
  readonly publicRead: PublicReadService;
  readonly retention: RetentionService;
  readonly webhooks: WebhookService;
  readonly gitSync: GitSyncService;
  getDeskId(): Promise<string>;
  getHealthCounts(): Promise<DeskHealthCounts>;
  getTimezone(): Promise<string | undefined>;
  setTimezone(timeZone: string): Promise<string>;
  unsetTimezone(): Promise<boolean>;
  flushReadStats(): Promise<void>;
  close(): Promise<void>;
}

async function readHealthCounts(storage: Storage): Promise<DeskHealthCounts> {
  const [conceptsRow, tasksRow] = await Promise.all([
    storage.get<{ count: number }>(
      "SELECT COUNT(*) AS count FROM concepts WHERE status IN ('published', 'draft') AND LOWER(type) <> 'task'",
    ),
    storage.get<{ count: number }>("SELECT COUNT(*) AS count FROM tasks"),
  ]);
  return {
    okf_pages: Number(conceptsRow?.count ?? 0),
    tasks: Number(tasksRow?.count ?? 0),
  };
}

/** Wires all core services around an open Storage handle. */
export function createDesk(options: DeskOptions): Desk {
  const clock = options.clock ?? systemClock;
  const agentWrites: AgentWriteMode = options.agentWrites ?? "published";
  const actors = new ActorService({ storage: options.storage, clock });
  const acl = new AclService({ storage: options.storage, clock });
  const embeddingProvider = options.embeddings?.provider ?? options.embeddingProvider;
  const embeddings = new VectorEmbeddingService({
    storage: options.storage,
    clock,
    ...(embeddingProvider !== undefined ? { provider: embeddingProvider } : {}),
    ...(options.embeddings?.autoSync !== undefined
      ? { autoSync: options.embeddings.autoSync }
      : {}),
    ...(options.embeddings?.minSimilarity !== undefined
      ? { minSimilarity: options.embeddings.minSimilarity }
      : {}),
    ...(options.embeddings?.onError !== undefined ? { onError: options.embeddings.onError } : {}),
  });
  const changes = new ChangeService({
    storage: options.storage,
    clock,
    agentWrites,
    ...(embeddings.enabled && embeddings.autoSync
      ? { onConceptsChanged: (ids) => embeddings.enqueue(ids) }
      : {}),
  });
  const search = new SearchService({
    storage: options.storage,
    clock,
    ...(embeddings.enabled ? { extraRetrievers: [embeddings.createRetriever()] } : {}),
    ...(options.ranking !== undefined ? { rankingWeights: options.ranking } : {}),
  });
  const projects = new ProjectService({ changes });
  const tasks = new TaskService(
    options.random === undefined
      ? { changes, storage: options.storage }
      : { changes, random: options.random, storage: options.storage },
  );
  const coordination = new CoordinationService({
    storage: options.storage,
    clock,
  });
  const inbox = new InboxService({
    storage: options.storage,
    clock,
    changes,
    ...(options.ranking !== undefined ? { rankingWeights: options.ranking } : {}),
  });
  const scratch = new ScratchService({
    storage: options.storage,
    clock,
    ...options.scratch,
  });
  const sleep = new SleepService({
    storage: options.storage,
    clock,
    changes,
    agentWrites,
    flushReadStats: () => changes.flushReadStats(),
    ...(options.sleep?.maxOps !== undefined ? { maxOps: options.sleep.maxOps } : {}),
    ...(options.sleep?.protect !== undefined ? { protect: options.sleep.protect } : {}),
    ...(options.sleep?.readsScratch !== undefined
      ? { readsScratch: options.sleep.readsScratch }
      : {}),
  });
  const sleepTriggers: { every?: string; after?: number } = {};
  if (options.sleep?.every !== undefined) sleepTriggers.every = options.sleep.every;
  if (options.sleep?.after !== undefined) sleepTriggers.after = options.sleep.after;
  const sleepLimits: { max_ops?: number; protect?: "human" | "none" } = {};
  if (options.sleep?.maxOps !== undefined) sleepLimits.max_ops = options.sleep.maxOps;
  if (options.sleep?.protect !== undefined) sleepLimits.protect = options.sleep.protect;
  const scheduler = new Scheduler({
    storage: options.storage,
    clock,
    changes,
    sleep: sleepTriggers,
    sleepLimits,
    ...(options.sleep?.readsScratch !== undefined
      ? { sleepReadsScratch: options.sleep.readsScratch }
      : {}),
    ...(options.schedulerTickMs !== undefined ? { tickIntervalMs: options.schedulerTickMs } : {}),
  });
  const graph = new GraphService({ storage: options.storage, clock, changes });
  const publicRead = new PublicReadService({
    storage: options.storage,
    clock,
    changes,
    search,
    graph,
    ...(options.ranking !== undefined ? { rankingWeights: options.ranking } : {}),
  });
  const retention = new RetentionService({
    storage: options.storage,
    clock,
  });
  const webhooks = new WebhookService({
    storage: options.storage,
    clock,
    ...(options.random !== undefined ? { random: options.random } : {}),
    ...options.webhooks,
  });
  const gitSync = new GitSyncService({
    storage: options.storage,
    clock,
    ...options.gitSync,
  });

  return {
    storage: options.storage,
    clock,
    agentWrites,
    actors,
    acl,
    changes,
    search,
    embeddings,
    projects,
    tasks,
    coordination,
    inbox,
    scratch,
    sleep,
    scheduler,
    graph,
    publicRead,
    retention,
    webhooks,
    gitSync,
    getDeskId: () => ensureDeskId(options.storage, clock, options.random),
    getHealthCounts: () => readHealthCounts(options.storage),
    getTimezone: () => loadDeskTimezone(options.storage),
    setTimezone: (timeZone: string) => setDeskTimezone(options.storage, timeZone, clock.now()),
    unsetTimezone: () => unsetDeskTimezone(options.storage),
    flushReadStats: () => changes.flushReadStats(),
    close: async () => {
      scheduler.stop();
      await embeddings.close();
      await changes.close();
      await options.storage.close();
    },
  };
}

/** Opens and migrates a SQLite database and returns a wired Desk. */
export async function openDesk(options: OpenDeskOptions = {}): Promise<Desk> {
  const clock = options.clock ?? systemClock;
  const storage = await openDatabase(
    options.path === undefined ? { clock } : { path: options.path, clock },
  );
  const deskOptions: DeskOptions = { storage, clock };
  if (options.agentWrites !== undefined) deskOptions.agentWrites = options.agentWrites;
  if (options.random !== undefined) deskOptions.random = options.random;
  if (options.scratch !== undefined) deskOptions.scratch = options.scratch;
  if (options.sleep !== undefined) deskOptions.sleep = options.sleep;
  if (options.schedulerTickMs !== undefined) deskOptions.schedulerTickMs = options.schedulerTickMs;
  if (options.webhooks !== undefined) deskOptions.webhooks = options.webhooks;
  if (options.gitSync !== undefined) deskOptions.gitSync = options.gitSync;
  if (options.embeddings !== undefined) deskOptions.embeddings = options.embeddings;
  if (options.embeddingProvider !== undefined) {
    deskOptions.embeddingProvider = options.embeddingProvider;
  }
  if (options.ranking !== undefined) deskOptions.ranking = options.ranking;
  return createDesk(deskOptions);
}
