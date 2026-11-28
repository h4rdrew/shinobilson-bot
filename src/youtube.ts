import {
  constants,
  chmodSync,
  copyFileSync,
  mkdtempSync,
  rmSync,
  unlinkSync,
} from "node:fs";
import { setPriority, tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { youtubeDl as youtubedl } from "youtube-dl-exec";
import { config } from "./config.js";
import { logger } from "./logger.js";
import { SearchQueueError, SearchScheduler } from "./search-scheduler.js";

const searchScheduler = new SearchScheduler();
const searchTimeoutMs = 45_000;
const activeSearchCancellations = new Set<() => void>();

export function shutdownYouTubeSearches(): void {
  searchScheduler.stop();
  for (const cancel of activeSearchCancellations) cancel();
}

export function searchErrorMessage(error: unknown): string {
  return error instanceof SearchQueueError
    ? error.message
    : "O YouTube não respondeu à pesquisa. Tente novamente em instantes.";
}

export interface Track {
  id: string;
  title: string;
  url: string;
  durationSeconds: number;
  thumbnail?: string;
  requestedBy: string;
  isLive?: boolean;
}

interface YtDlpEntry {
  id?: string;
  title?: string;
  webpage_url?: string;
  url?: string;
  duration?: number;
  thumbnail?: string;
  is_live?: boolean;
  live_status?: string;
}

interface YtDlpResult extends YtDlpEntry {
  entries?: YtDlpEntry[];
}

const youtubeHosts = new Set([
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "music.youtube.com",
  "youtu.be",
]);

export function isYouTubeUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && youtubeHosts.has(url.hostname.toLowerCase());
  } catch {
    return false;
  }
}

interface RuntimeCookies {
  file?: string;
  cleanup: () => void;
}

interface RuntimeDirectory {
  path: string;
  cleanup: () => void;
}

function prepareRuntimeCookies(): RuntimeCookies {
  if (!config.cookiesFile) return { cleanup: () => undefined };

  const file = join(
    tmpdir(),
    `shinobilson-youtube-cookies-${process.pid}-${randomUUID()}.txt`,
  );
  copyFileSync(config.cookiesFile, file, constants.COPYFILE_EXCL);
  chmodSync(file, 0o600);

  let removed = false;
  return {
    file,
    cleanup: () => {
      if (removed) return;
      removed = true;
      try {
        unlinkSync(file);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ENOENT") {
          logger.warn("youtube.cookies.cleanup_failed", { code });
        }
      }
    },
  };
}

function prepareRuntimeDirectory(): RuntimeDirectory {
  const path = mkdtempSync(join(tmpdir(), "shinobilson-youtube-stream-"));
  chmodSync(path, 0o700);

  let removed = false;
  return {
    path,
    cleanup: () => {
      if (removed) return;
      removed = true;
      try {
        rmSync(path, { recursive: true, force: true });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        logger.warn("youtube.stream.workspace_cleanup_failed", { code });
      }
    },
  };
}

function commonFlags(cookiesFile?: string) {
  return {
    noWarnings: true,
    jsRuntimes: "node" as const,
    // mweb can expose playable formats when age-restricted web_creator
    // responses only contain SABR formats. Keep the default clients as well.
    ...(cookiesFile ? { extractorArgs: "youtube:player_client=mweb,default" } : {}),
    ...(cookiesFile ? { cookies: cookiesFile } : {}),
  };
}

function toTrack(entry: YtDlpEntry, requestedBy: string): Track | null {
  if (!entry.id || !entry.title) return null;
  const url = entry.webpage_url ??
    (entry.url?.startsWith("http") ? entry.url : `https://www.youtube.com/watch?v=${entry.id}`);
  return {
    id: entry.id,
    title: entry.title,
    url,
    durationSeconds: Math.max(0, Math.floor(entry.duration ?? 0)),
    thumbnail: entry.thumbnail,
    requestedBy,
    isLive: entry.is_live === true ||
      entry.live_status === "is_live" ||
      entry.live_status === "is_upcoming",
  };
}

export async function searchYouTube(
  query: string,
  requestedBy: string,
  limit = 5,
): Promise<Track[]> {
  const trimmed = query.trim();
  if (!trimmed) return [];

  logger.debug("youtube.search.queued", { pending: searchScheduler.pending });
  return searchScheduler.run(() => executeSearch(trimmed, requestedBy, limit));
}

async function executeSearch(
  trimmed: string,
  requestedBy: string,
  limit: number,
): Promise<Track[]> {
  const directUrl = isYouTubeUrl(trimmed);
  const target = directUrl ? trimmed : `ytsearch${limit}:${trimmed}`;
  const startedAt = Date.now();
  logger.info("youtube.search.started", {
    queryType: directUrl ? "url" : "text",
    query: trimmed.slice(0, 200),
    limit,
    cookiesEnabled: Boolean(config.cookiesFile),
  });

  const runtimeCookies = prepareRuntimeCookies();
  try {
    const subprocess = youtubedl.exec(target, {
      ...commonFlags(runtimeCookies.file),
      dumpSingleJson: true,
      skipDownload: true,
      flatPlaylist: true,
      socketTimeout: 15,
      retries: 1,
      extractorRetries: 1,
      ...(directUrl ? { noPlaylist: true } : {}),
    }, { detached: process.platform === "linux" });

    if (process.platform === "linux" && subprocess.pid) {
      try {
        // Descendant JS runtimes inherit this lower scheduling priority.
        setPriority(subprocess.pid, 10);
      } catch (error) {
        logger.warn("youtube.search.priority_failed", {
          code: (error as NodeJS.ErrnoException).code,
        });
      }
    }

    let timedOut = false;
    const cancel = () => {
      try {
        // Kill the entire Linux process group, including challenge solvers.
        if (process.platform === "linux" && subprocess.pid) {
          process.kill(-subprocess.pid, "SIGKILL");
        } else {
          subprocess.kill("SIGKILL");
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
          logger.warn("youtube.search.kill_failed", {
            code: (error as NodeJS.ErrnoException).code,
          });
          subprocess.kill("SIGKILL");
        }
      }
    };
    activeSearchCancellations.add(cancel);
    const timer = setTimeout(() => {
      timedOut = true;
      cancel();
    }, searchTimeoutMs);

    let output: YtDlpResult;
    try {
      const result = await subprocess;
      output = JSON.parse(result.stdout) as YtDlpResult;
    } catch (error) {
      if (timedOut) {
        throw new SearchQueueError("O YouTube demorou demais para responder. Tente novamente em instantes.");
      }
      throw error;
    } finally {
      clearTimeout(timer);
      activeSearchCancellations.delete(cancel);
    }

    const entries = output.entries ?? [output];
    const tracks = entries
      .map((entry) => toTrack(entry, requestedBy))
      .filter((track): track is Track => track !== null)
      .slice(0, limit);
    logger.info("youtube.search.completed", {
      elapsedMs: Date.now() - startedAt,
      resultCount: tracks.length,
      results: tracks.map(({ id, title, durationSeconds }) => ({ id, title, durationSeconds })),
    });
    return tracks;
  } catch (error) {
    logger.error("youtube.search.failed", error, {
      elapsedMs: Date.now() - startedAt,
      queryType: directUrl ? "url" : "text",
    });
    throw error;
  } finally {
    runtimeCookies.cleanup();
  }
}

export function createYouTubeProcess(url: string) {
  if (!isYouTubeUrl(url)) {
    throw new Error("Apenas links do YouTube são permitidos.");
  }

  const runtimeCookies = prepareRuntimeCookies();
  let runtimeDirectory: RuntimeDirectory | undefined;
  let subprocess;
  try {
    runtimeDirectory = prepareRuntimeDirectory();
    subprocess = youtubedl.exec(url, {
      ...commonFlags(runtimeCookies.file),
      output: "-",
      format: "bestaudio/best",
      noPlaylist: true,
      quiet: true,
    }, { cwd: runtimeDirectory.path });
  } catch (error) {
    runtimeCookies.cleanup();
    runtimeDirectory?.cleanup();
    throw error;
  }
  const cleanup = () => {
    runtimeCookies.cleanup();
    runtimeDirectory?.cleanup();
  };
  subprocess.once("close", cleanup);
  subprocess.once("error", cleanup);
  logger.info("youtube.stream.spawned", {
    videoId: new URL(url).searchParams.get("v") ?? new URL(url).pathname.slice(1),
    pid: subprocess.pid,
  });
  return subprocess;
}
