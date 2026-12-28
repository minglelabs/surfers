// Minimal client for the Instagram API with Instagram Login (graph.instagram.com), content publishing:
// POST /{ig-user-id}/media -> poll ?fields=status_code -> POST /{ig-user-id}/media_publish.
// The token is sent in the Authorization header and never included in errors or logs.

export const DEFAULT_INSTAGRAM_API_BASE = "https://graph.instagram.com/v27.0";
/** Instagram accounts linked to a Facebook Page publish through the Facebook Graph API instead. */
export const FACEBOOK_GRAPH_API_BASE = "https://graph.facebook.com/v27.0";

/** Facebook-login tokens (from Graph API Explorer: a Page or user token) start with "EAA". */
export function isFacebookToken(token: string): boolean {
  return token.startsWith("EAA");
}

/** The API base a token works with: Facebook-login tokens go to graph.facebook.com. */
export function instagramApiBaseFor(token: string, configured: string): string {
  if (isFacebookToken(token) && configured === DEFAULT_INSTAGRAM_API_BASE) return FACEBOOK_GRAPH_API_BASE;
  return configured;
}

export type InstagramContainerParams = {
  /** Omit for a single image. */
  media_type?: "REELS" | "VIDEO" | "CAROUSEL";
  image_url?: string;
  video_url?: string;
  /** Reels only: the picture shown before the video plays. Left out, Instagram takes the first frame. */
  cover_url?: string;
  caption?: string;
  is_carousel_item?: boolean;
  children?: string[];
};

export type InstagramContainerStatus = "IN_PROGRESS" | "FINISHED" | "PUBLISHED" | "ERROR" | "EXPIRED" | string;

export class InstagramApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: number
  ) {
    super(message);
    this.name = "InstagramApiError";
  }
}

type FetchLike = typeof fetch;
type Sleep = (ms: number) => Promise<void>;
const defaultSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class InstagramClient {
  private userId: string | undefined;

  constructor(
    private readonly accessToken: string,
    private readonly baseUrl: string = DEFAULT_INSTAGRAM_API_BASE,
    private readonly fetchImpl: FetchLike = fetch,
    private readonly sleep: Sleep = defaultSleep
  ) {}

  /** The professional account the token belongs to. `user_id` is the id the publishing endpoints take. */
  async me(): Promise<{ user_id: string; username?: string | undefined }> {
    if (this.baseUrl.includes("graph.facebook.com")) return this.meThroughFacebookPage();
    const me = await this.request<{ id?: string; user_id?: string; username?: string }>("GET", "/me", {
      fields: "user_id,username"
    });
    const userId = me.user_id ?? me.id;
    if (!userId) throw new InstagramApiError("Instagram API /me returned no user id", 0);
    this.userId = userId;
    return { user_id: userId, username: me.username };
  }

  /**
   * With a Facebook-login token, the Instagram account is the one linked to a Facebook Page:
   * the token's own Page (a Page token) or one of the Pages the user manages (a user token).
   */
  private async meThroughFacebookPage(): Promise<{ user_id: string; username?: string | undefined }> {
    type Linked = { instagram_business_account?: { id: string; username?: string } };
    const fields = "instagram_business_account{id,username}";
    const self = await this.request<Linked>("GET", "/me", { fields }).catch(() => ({}) as Linked);
    let account = self.instagram_business_account;
    if (!account) {
      const pages = await this.request<{ data?: Linked[] }>("GET", "/me/accounts", { fields });
      account = pages.data?.find((page) => page.instagram_business_account)?.instagram_business_account;
    }
    if (!account) {
      throw new InstagramApiError("No Instagram account is linked to the Facebook Page this token can use", 0);
    }
    this.userId = account.id;
    return { user_id: account.id, username: account.username };
  }

  async publishingLimit(): Promise<{ quota_usage?: number; config?: { quota_total?: number } }> {
    const result = await this.request<{ data: Array<{ quota_usage?: number; config?: { quota_total?: number } }> }>(
      "GET",
      `/${await this.ownId()}/content_publishing_limit`,
      { fields: "quota_usage,config" }
    );
    return result.data?.[0] ?? {};
  }

  async createContainer(params: InstagramContainerParams): Promise<string> {
    const body: Record<string, string> = {};
    if (params.media_type) body.media_type = params.media_type;
    if (params.image_url) body.image_url = params.image_url;
    if (params.video_url) body.video_url = params.video_url;
    if (params.cover_url) body.cover_url = params.cover_url;
    if (params.caption) body.caption = params.caption;
    if (params.is_carousel_item) body.is_carousel_item = "true";
    if (params.children?.length) body.children = params.children.join(",");
    const result = await this.request<{ id: string }>("POST", `/${await this.ownId()}/media`, body);
    return result.id;
  }

  async containerStatus(containerId: string): Promise<{ status_code: InstagramContainerStatus; status?: string }> {
    return this.request("GET", `/${encodeURIComponent(containerId)}`, { fields: "status_code,status" });
  }

  /** Polls until the container can be published. Throws on ERROR / EXPIRED / timeout. */
  async waitForContainer(
    containerId: string,
    options: { initialDelayMs?: number; intervalMs?: number; timeoutMs?: number } = {}
  ): Promise<void> {
    const intervalMs = options.intervalMs ?? 15_000;
    const deadline = Date.now() + (options.timeoutMs ?? 8 * 60_000);
    await this.sleep(options.initialDelayMs ?? 5_000);
    for (;;) {
      const { status_code, status } = await this.containerStatus(containerId);
      if (status_code === "FINISHED") return;
      if (status_code === "PUBLISHED") {
        throw new InstagramApiError(`Container ${containerId} was already published`, 0);
      }
      if (status_code === "ERROR" || status_code === "EXPIRED") {
        throw new InstagramApiError(`Container ${containerId} is ${status_code}${status ? `: ${status}` : ""}`, 0);
      }
      if (Date.now() >= deadline) {
        throw new InstagramApiError(`Container ${containerId} still ${status_code} after waiting`, 0);
      }
      await this.sleep(intervalMs);
    }
  }

  async publish(containerId: string): Promise<string> {
    const result = await this.request<{ id: string }>("POST", `/${await this.ownId()}/media_publish`, {
      creation_id: containerId
    });
    return result.id;
  }

  async getMedia<T extends object>(id: string, fields: string): Promise<T> {
    return this.request<T>("GET", `/${encodeURIComponent(id)}`, { fields });
  }

  private async ownId(): Promise<string> {
    return this.userId ?? (await this.me()).user_id;
  }

  private async request<T>(method: "GET" | "POST", pathname: string, params: Record<string, string>): Promise<T> {
    const url = new URL(this.baseUrl + pathname);
    const headers: Record<string, string> = { authorization: `Bearer ${this.accessToken}` };
    let body: URLSearchParams | undefined;
    if (method === "GET") {
      for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    } else {
      body = new URLSearchParams(params);
      headers["content-type"] = "application/x-www-form-urlencoded";
    }
    const response = await this.fetchImpl(url, { method, headers, ...(body ? { body } : {}) });
    const text = await response.text();
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      throw new InstagramApiError(`Instagram API returned non-JSON (HTTP ${response.status})`, response.status);
    }
    const error = (json as { error?: { message?: string; code?: number; error_user_msg?: string } }).error;
    if (!response.ok || error) {
      const detail = [error?.message, error?.error_user_msg].filter(Boolean).join(" ") || "unknown error";
      throw new InstagramApiError(
        `Instagram API ${method} ${url.pathname} failed (HTTP ${response.status}): ${detail}`,
        response.status,
        error?.code
      );
    }
    return json as T;
  }
}

/** Extends a long-lived Instagram token by 60 days. It must be at least 24 hours old and not expired. */
export async function refreshInstagramToken(
  longLivedToken: string,
  baseUrl: string = DEFAULT_INSTAGRAM_API_BASE,
  fetchImpl: FetchLike = fetch
): Promise<{ access_token: string; expires_in?: number | undefined }> {
  const url = new URL("/refresh_access_token", new URL(baseUrl).origin);
  url.searchParams.set("grant_type", "ig_refresh_token");
  url.searchParams.set("access_token", longLivedToken);
  const response = await fetchImpl(url, { method: "GET" });
  const json = (await response.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: { message?: string } };
  if (!response.ok || !json.access_token) {
    throw new InstagramApiError(
      `Instagram token refresh failed (HTTP ${response.status}): ${json.error?.message ?? "no access_token in response"}`,
      response.status
    );
  }
  return { access_token: json.access_token, expires_in: json.expires_in };
}
