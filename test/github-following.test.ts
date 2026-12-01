import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  githubRequest: vi.fn(),
  redisGet: vi.fn(),
  redisSet: vi.fn(),
}));

vi.mock("@/lib/github-request", () => ({
  githubRequest: mocks.githubRequest,
}));

vi.mock("@upstash/redis", () => ({
  Redis: vi.fn(function () {
    return {
      get: mocks.redisGet,
      set: mocks.redisSet,
    };
  }),
}));

import { GITHUB_API } from "@/lib/github";
import { getFollowing } from "@/lib/github-following";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeUsers(prefix: string, count: number) {
  return Array.from({ length: count }, (_, i) => ({
    login: `${prefix}-${i}`,
  }));
}

function clearMemoryCache() {
  const g = globalThis as { metricsMemoryCache?: Map<string, unknown> };
  g.metricsMemoryCache?.clear();
}

describe("getFollowing", () => {
  const originalEnv = { ...process.env };
  let redisStore: Map<string, unknown>;

  beforeEach(() => {
    vi.clearAllMocks();
    clearMemoryCache();
    delete process.env.PLAYWRIGHT_TEST;
    process.env.UPSTASH_REDIS_REST_URL = "https://redis.example.test";
    process.env.UPSTASH_REDIS_REST_TOKEN = "redis-test-token";

    redisStore = new Map();
    mocks.redisGet.mockImplementation(async (key: string) => {
      return redisStore.has(key) ? redisStore.get(key) : null;
    });
    mocks.redisSet.mockImplementation(async (key: string, value: unknown) => {
      redisStore.set(key, value);
      return "OK";
    });
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    clearMemoryCache();
    vi.restoreAllMocks();
  });

  it("pages through /users/{login}/following (100 per page) and stops on the first short page", async () => {
    const page1 = makeUsers("PageOneUser", 100);
    const page2 = [{ login: "Alpha" }, { login: "Beta" }];

    mocks.githubRequest
      .mockResolvedValueOnce(jsonResponse(page1))
      .mockResolvedValueOnce(jsonResponse(page2));

    const result = await getFollowing("alice-paginated", "oauth-token-123");

    expect(mocks.githubRequest).toHaveBeenCalledTimes(2);
    expect(mocks.githubRequest).toHaveBeenNthCalledWith(
      1,
      `${GITHUB_API}/users/alice-paginated/following?per_page=100&page=1`,
      {
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: "Bearer oauth-token-123",
        },
        cache: "no-store",
      }
    );
    expect(mocks.githubRequest).toHaveBeenNthCalledWith(
      2,
      `${GITHUB_API}/users/alice-paginated/following?per_page=100&page=2`,
      {
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: "Bearer oauth-token-123",
        },
        cache: "no-store",
      }
    );

    expect(result).toBeInstanceOf(Set);
    expect(result.size).toBe(102);
    expect(result.has("pageoneuser-0")).toBe(true);
    expect(result.has("pageoneuser-99")).toBe(true);
    expect(result.has("alpha")).toBe(true);
    expect(result.has("beta")).toBe(true);
  });

  it("caps pagination at 10 pages (1,000 accounts) and never requests page 11", async () => {
    mocks.githubRequest.mockImplementation(async (url: string) => {
      const parsed = new URL(url);
      expect(parsed.searchParams.get("per_page")).toBe("100");
      const pageNum = Number(parsed.searchParams.get("page") ?? "1");
      return jsonResponse(makeUsers(`UserP${pageNum}`, 100));
    });

    const result = await getFollowing("heavy-follower");

    expect(mocks.githubRequest).toHaveBeenCalledTimes(10);
    expect(mocks.githubRequest).toHaveBeenLastCalledWith(
      `${GITHUB_API}/users/heavy-follower/following?per_page=100&page=10`,
      {
        headers: { Accept: "application/vnd.github+json" },
        cache: "no-store",
      }
    );

    expect(result).toBeInstanceOf(Set);
    expect(result.size).toBe(1000);
    expect(result.has("userp1-0")).toBe(true);
    expect(result.has("userp10-99")).toBe(true);
  });

  it("stores following logins in Redis under github:following:v1:<login> with a 6h TTL (21600s)", async () => {
    mocks.githubRequest.mockResolvedValueOnce(
      jsonResponse([{ login: "Octocat" }, { login: "Hubot" }])
    );

    const result = await getFollowing("StoreUser");

    expect(result).toEqual(new Set(["octocat", "hubot"]));
    expect(mocks.redisSet).toHaveBeenCalledTimes(1);
    expect(mocks.redisSet).toHaveBeenCalledWith(
      "github:following:v1:storeuser",
      ["octocat", "hubot"],
      { ex: 21600 }
    );
  });

  it("returns cached Set on subsequent calls without repeating GitHub requests", async () => {
    mocks.githubRequest.mockResolvedValueOnce(
      jsonResponse([{ login: "CachedFriend" }])
    );

    const first = await getFollowing("CachedUser");
    expect(first).toEqual(new Set(["cachedfriend"]));
    expect(mocks.githubRequest).toHaveBeenCalledTimes(1);

    // Hit in-memory cache
    const second = await getFollowing("CachedUser");
    expect(second).toBeInstanceOf(Set);
    expect(second).toEqual(new Set(["cachedfriend"]));
    expect(mocks.githubRequest).toHaveBeenCalledTimes(1);

    // Clear memory cache to confirm Redis retrieval also avoids GitHub
    clearMemoryCache();
    const third = await getFollowing("CachedUser");
    expect(mocks.redisGet).toHaveBeenCalledWith(
      "github:following:v1:cacheduser"
    );
    expect(third).toBeInstanceOf(Set);
    expect(third).toEqual(new Set(["cachedfriend"]));
    expect(mocks.githubRequest).toHaveBeenCalledTimes(1);
  });

  it("does not cache when GitHub returns an error status and allows a subsequent retry", async () => {
    mocks.githubRequest
      .mockResolvedValueOnce(jsonResponse({ message: "Forbidden" }, 403))
      .mockResolvedValueOnce(jsonResponse([{ login: "RecoveredFriend" }]));

    const failedResult = await getFollowing("ErrorRetryUser");

    expect(failedResult).toBeInstanceOf(Set);
    expect(failedResult.size).toBe(0);
    expect(mocks.redisSet).not.toHaveBeenCalled();

    const retriedResult = await getFollowing("ErrorRetryUser");
    expect(mocks.githubRequest).toHaveBeenCalledTimes(2);
    expect(retriedResult).toEqual(new Set(["recoveredfriend"]));
    expect(mocks.redisSet).toHaveBeenCalledWith(
      "github:following:v1:errorretryuser",
      ["recoveredfriend"],
      { ex: 21600 }
    );
  });

  it("returns empty Set and does not cache when a later page fails or network throws", async () => {
    mocks.githubRequest
      .mockResolvedValueOnce(jsonResponse(makeUsers("p1", 100)))
      .mockResolvedValueOnce(jsonResponse({ message: "Server Error" }, 500));

    const midFailResult = await getFollowing("MidPageErrorUser");
    expect(midFailResult.size).toBe(0);
    expect(mocks.redisSet).not.toHaveBeenCalled();

    mocks.githubRequest.mockRejectedValueOnce(new Error("Network down"));
    const networkFailResult = await getFollowing("NetworkErrorUser");
    expect(networkFailResult.size).toBe(0);
    expect(mocks.redisSet).not.toHaveBeenCalled();
  });

  it("normalizes mixed-case viewer login in cache key and lowercases returned logins while encoding URL segment", async () => {
    mocks.githubRequest.mockResolvedValueOnce(
      jsonResponse([{ login: "MixEdCase" }, { login: "UPPER" }])
    );

    const result = await getFollowing("Mixed.User+Name");

    expect(mocks.githubRequest).toHaveBeenCalledWith(
      `${GITHUB_API}/users/${encodeURIComponent("Mixed.User+Name")}/following?per_page=100&page=1`,
      expect.any(Object)
    );
    expect(mocks.redisSet).toHaveBeenCalledWith(
      "github:following:v1:mixed.user+name",
      ["mixedcase", "upper"],
      { ex: 21600 }
    );
    expect(result).toEqual(new Set(["mixedcase", "upper"]));
  });
});
