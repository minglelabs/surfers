// Minimal client for the official Threads API (https://developers.facebook.com/docs/threads).
// Access tokens are sent as the `access_token` parameter and are never included in errors or logs.

export const DEFAULT_THREADS_API_BASE = "https://graph.threads.com/v1.0";

export const POST_FIELDS = [
  "id",
  "media_product_type",
  "media_type",
  "media_url",
  "permalink",
  "text",
  "timestamp",
  "shortcode",
  "thumbnail_url",
  "children",
  "is_quote_post",
  "quoted_post",
  "reposted_post",
  "link_attachment_url"
].join(",");

export type ThreadsPost = {
  id: string;
  media_product_type?: string;
  media_type: string;
  media_url?: string;
  permalink?: string;
  text?: string;
  timestamp: string;
  shortcode?: string;
  thumbnail_url?: string;
  children?: { data: Array<{ id: string }> };
  is_quote_post?: boolean;
  quoted_post?: { id: string };
  reposted_post?: { id: string };
  link_attachment_url?: string;
};

export type ContainerParams = {
  media_type: "TEXT" | "IMAGE" | "VIDEO" | "CAROUSEL";
  text?: string;
  image_url?: string;
  video_url?: string;
  is_carousel_item?: boolean;
  children?: string[];
  link_attachment?: string;
  quote_post_id?: string;
  topic_tag?: string;
};

export type ContainerStatus = {
  id: string;
  status: "IN_PROGRESS" | "FINISHED" | "PUBLISHED" | "ERROR" | "EXPIRED" | string;
  error_message?: string;
};

export class ThreadsApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: number,
    readonly subcode?: number
  ) {
    super(message);
    this.name = "ThreadsApiError";
  }
}

type FetchLike = typeof fetch;
type Sleep = (ms: number) => Promise<void>;

const defaultSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class ThreadsClient {
  private username: string | undefined;

  constructor(
    private readonly accessToken: string,
    private readonly baseUrl: string = DEFAULT_THREADS_API_BASE,
    private readonly fetchImpl: FetchLike = fetch,
    private readonly sleep: Sleep = defaultSleep
  ) {}

  async me(): Promise<{ id: string; username?: string }> {
    return this.get("/me", { fields: "id,username" });
  }

  async publishingLimit(): Promise<{ quota_usage?: number; config?: { quota_total?: number } }> {
    const result = await this.get<{ data: Array<{ quota_usage?: number; config?: { quota_total?: number } }> }>(
      "/me/threads_publishing_limit",
      { fields: "quota_usage,config" }
    );
    return result.data[0] ?? {};
  }

  /** Top-level posts (no replies) published at or after `since`, newest first. */
  async listOwnPosts(options: { since: Date; maxPages?: number }): Promise<ThreadsPost[]> {
    const posts: ThreadsPost[] = [];
    let page = await this.get<{ data: ThreadsPost[]; paging?: { next?: string } }>("/me/threads", {
      fields: POST_FIELDS,
      since: String(Math.floor(options.since.getTime() / 1000)),
      limit: "50"
    });
    posts.push(...page.data);
    for (let i = 1; i < (options.maxPages ?? 4) && page.paging?.next; i++) {
      page = await this.requestUrl<{ data: ThreadsPost[]; paging?: { next?: string } }>(
        new URL(page.paging.next),
        { method: "GET" }
      );
      posts.push(...page.data);
    }
    return posts;
  }

  async getMedia<T extends object = ThreadsPost>(id: string, fields: string): Promise<T> {
    return this.get<T>(`/${encodeURIComponent(id)}`, { fields });
  }

  /** Texts of this account's own replies under one of its posts (the rest of a thread), oldest first. */
  async ownThreadReplies(id: string): Promise<string[]> {
    this.username ??= (await this.me()).username;
    const result = await this.get<{
      data: Array<{ id: string; text?: string; username?: string; timestamp?: string; replied_to?: { id: string } }>;
    }>(`/${encodeURIComponent(id)}/conversation`, { fields: "id,text,username,timestamp,replied_to", reverse: "false" });
    // Only the owner's own chain: replies to the post, or to an earlier reply of the chain.
    const chain = new Set([id]);
    const own = result.data
      .filter((reply) => reply.username && reply.username === this.username)
      .sort((a, b) => Date.parse(a.timestamp ?? "") - Date.parse(b.timestamp ?? ""));
    const texts: string[] = [];
    for (const reply of own) {
      if (!reply.replied_to || !chain.has(reply.replied_to.id)) continue;
      chain.add(reply.id);
      if (reply.text?.trim()) texts.push(reply.text);
    }
    return texts;
  }

  async likeCount(id: string): Promise<number> {
    const result = await this.get<{ data: Array<{ name: string; values?: Array<{ value: number }>; total_value?: { value: number } }> }>(
      `/${encodeURIComponent(id)}/insights`,
      { metric: "likes" }
    );
    const likes = result.data.find((metric) => metric.name === "likes");
    return likes?.total_value?.value ?? likes?.values?.[0]?.value ?? 0;
  }

  async createContainer(params: ContainerParams): Promise<string> {
    const body: Record<string, string> = { media_type: params.media_type };
    if (params.text) body.text = params.text;
    if (params.image_url) body.image_url = params.image_url;
    if (params.video_url) body.video_url = params.video_url;
    if (params.is_carousel_item) body.is_carousel_item = "true";
    if (params.children?.length) body.children = params.children.join(",");
    if (params.link_attachment) body.link_attachment = params.link_attachment;
    if (params.quote_post_id) body.quote_post_id = params.quote_post_id;
    if (params.topic_tag) body.topic_tag = params.topic_tag;
    const result = await this.post<{ id: string }>("/me/threads", body);
    return result.id;
  }

  async containerStatus(containerId: string): Promise<ContainerStatus> {
    return this.get(`/${encodeURIComponent(containerId)}`, { fields: "id,status,error_message" });
  }

  /** Polls until the container can be published. Throws on ERROR / EXPIRED / timeout. */
  async waitForContainer(
    containerId: string,
    options: { initialDelayMs?: number; intervalMs?: number; timeoutMs?: number } = {}
  ): Promise<void> {
    const intervalMs = options.intervalMs ?? 10_000;
    const deadline = Date.now() + (options.timeoutMs ?? 5 * 60_000);
    await this.sleep(options.initialDelayMs ?? 3_000);
    for (;;) {
      const { status, error_message } = await this.containerStatus(containerId);
      if (status === "FINISHED" || status === "PUBLISHED") {
        return;
      }
      if (status === "ERROR" || status === "EXPIRED") {
        throw new ThreadsApiError(
          `Container ${containerId} is ${status}${error_message ? `: ${error_message}` : ""}`,
          0
        );
      }
      if (Date.now() >= deadline) {
        throw new ThreadsApiError(`Container ${containerId} still ${status} after waiting`, 0);
      }
      await this.sleep(intervalMs);
    }
  }

  /** Publishing an already-published container returns the existing post, so retries are safe. */
  async publish(containerId: string): Promise<string> {
    const result = await this.post<{ id: string }>("/me/threads_publish", { creation_id: containerId });
    return result.id;
  }

  private async get<T>(pathname: string, params: Record<string, string>): Promise<T> {
    const url = new URL(this.baseUrl + pathname);
    for (const [key, value] of Object.entries(params)) {
      url.searchParams.set(key, value);
    }
    return this.requestUrl<T>(url, { method: "GET" });
  }

  private async post<T>(pathname: string, params: Record<string, string>): Promise<T> {
    const body = new URLSearchParams(params);
    return this.requestUrl<T>(new URL(this.baseUrl + pathname), { method: "POST", body });
  }

  private async requestUrl<T>(url: URL, init: { method: "GET" | "POST"; body?: URLSearchParams }): Promise<T> {
    // Paging URLs from the API already carry the token; set it either way so it is never missing.
    let body: URLSearchParams | undefined;
    if (init.method === "POST") {
      body = init.body ?? new URLSearchParams();
      body.set("access_token", this.accessToken);
    } else {
      url.searchParams.set("access_token", this.accessToken);
    }
    const response = await this.fetchImpl(url, {
      method: init.method,
      ...(body ? { body, headers: { "content-type": "application/x-www-form-urlencoded" } } : {})
    });
    const text = await response.text();
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      throw new ThreadsApiError(`Threads API returned non-JSON (HTTP ${response.status})`, response.status);
    }
    if (!response.ok || (json as { error?: unknown }).error) {
      const error = (json as { error?: { message?: string; code?: number; error_subcode?: number } }).error;
      throw new ThreadsApiError(
        `Threads API ${init.method} ${url.pathname} failed (HTTP ${response.status}): ${error?.message ?? "unknown error"}`,
        response.status,
        error?.code,
        error?.error_subcode
      );
    }
    return json as T;
  }
}

type TokenResponse = { access_token: string; token_type?: string; expires_in?: number };

/** Exchanges a 1-hour token for a 60-day token. Needs the app secret, so run it locally. */
export async function exchangeForLongLivedToken(
  shortLivedToken: string,
  appSecret: string,
  baseUrl: string = DEFAULT_THREADS_API_BASE,
  fetchImpl: FetchLike = fetch
): Promise<TokenResponse> {
  const url = new URL("/access_token", new URL(baseUrl).origin);
  url.searchParams.set("grant_type", "th_exchange_token");
  url.searchParams.set("client_secret", appSecret);
  url.searchParams.set("access_token", shortLivedToken);
  return tokenRequest(url, fetchImpl);
}

/** Extends a long-lived token by 60 days. The token must be at least 24 hours old and not expired. */
export async function refreshLongLivedToken(
  longLivedToken: string,
  baseUrl: string = DEFAULT_THREADS_API_BASE,
  fetchImpl: FetchLike = fetch
): Promise<TokenResponse> {
  const url = new URL("/refresh_access_token", new URL(baseUrl).origin);
  url.searchParams.set("grant_type", "th_refresh_token");
  url.searchParams.set("access_token", longLivedToken);
  return tokenRequest(url, fetchImpl);
}

async function tokenRequest(url: URL, fetchImpl: FetchLike): Promise<TokenResponse> {
  const response = await fetchImpl(url, { method: "GET" });
  const json = (await response.json().catch(() => ({}))) as TokenResponse & { error?: { message?: string } };
  if (!response.ok || !json.access_token) {
    throw new ThreadsApiError(
      `Token request to ${url.pathname} failed (HTTP ${response.status}): ${json.error?.message ?? "no access_token in response"}`,
      response.status
    );
  }
  return json;
}
