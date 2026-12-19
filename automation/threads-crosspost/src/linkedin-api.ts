// Minimal client for the LinkedIn Posts API (api.linkedin.com/rest), posting as a company page when an
// organization id is given (scope: w_organization_social, and the member must be an admin of the page),
// otherwise as the member who owns the token (scopes: openid, profile, w_member_social).
// Images: initializeUpload -> PUT bytes. Videos: initializeUpload -> PUT each part -> finalizeUpload -> wait
// until AVAILABLE. Then POST /rest/posts. The token is sent in the Authorization header and never
// included in errors or logs.

export const DEFAULT_LINKEDIN_API_BASE = "https://api.linkedin.com";
export const DEFAULT_LINKEDIN_VERSION = "202611";

export class LinkedInApiError extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message);
    this.name = "LinkedInApiError";
  }
}

export type LinkedInPostContent =
  | { kind: "text" }
  | { kind: "image"; image: string }
  | { kind: "video"; video: string }
  | { kind: "multiImage"; images: string[] };

type FetchLike = typeof fetch;
type Sleep = (ms: number) => Promise<void>;
const defaultSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** LinkedIn's "little text" format treats these as markup; a bare one can cut the post short. */
const RESERVED = /[\\|{}@[\]()<>#*_~]/g;

export function escapeCommentary(text: string): string {
  return text.replace(RESERVED, (char) => `\\${char}`);
}

export function postPermalink(urn: string): string {
  return `https://www.linkedin.com/feed/update/${urn}/`;
}

export class LinkedInClient {
  private personUrn: string | undefined;

  constructor(
    private readonly accessToken: string,
    private readonly baseUrl: string = DEFAULT_LINKEDIN_API_BASE,
    private readonly version: string = DEFAULT_LINKEDIN_VERSION,
    private readonly fetchImpl: FetchLike = fetch,
    private readonly sleep: Sleep = defaultSleep,
    private readonly organizationId?: string | undefined
  ) {}

  /** The member the token belongs to (OpenID Connect userinfo). */
  async me(): Promise<{ urn: string; name?: string | undefined }> {
    const info = await this.json<{ sub?: string; name?: string }>("GET", "/v2/userinfo");
    if (!info.sub) throw new LinkedInApiError("LinkedIn /v2/userinfo returned no member id", 0);
    this.personUrn = `urn:li:person:${info.sub}`;
    return { urn: this.personUrn, name: info.name };
  }

  async uploadImage(bytes: Buffer): Promise<string> {
    const owner = await this.owner();
    const init = await this.json<{ value: { uploadUrl: string; image: string } }>(
      "POST",
      "/rest/images?action=initializeUpload",
      { initializeUploadRequest: { owner } }
    );
    await this.put(init.value.uploadUrl, bytes);
    return init.value.image;
  }

  async uploadVideo(bytes: Buffer, options: { timeoutMs?: number; intervalMs?: number } = {}): Promise<string> {
    const owner = await this.owner();
    const init = await this.json<{
      value: {
        video: string;
        uploadToken?: string;
        uploadInstructions: Array<{ uploadUrl: string; firstByte: number; lastByte: number }>;
      };
    }>("POST", "/rest/videos?action=initializeUpload", {
      initializeUploadRequest: { owner, fileSizeBytes: bytes.length, uploadCaptions: false, uploadThumbnail: false }
    });
    const { video, uploadToken, uploadInstructions } = init.value;
    const partIds: string[] = [];
    for (const part of uploadInstructions) {
      const etag = await this.put(part.uploadUrl, bytes.subarray(part.firstByte, part.lastByte + 1));
      if (!etag) throw new LinkedInApiError("LinkedIn video upload returned no ETag", 0);
      partIds.push(etag);
    }
    await this.json("POST", "/rest/videos?action=finalizeUpload", {
      finalizeUploadRequest: { video, uploadToken: uploadToken ?? "", uploadedPartIds: partIds }
    });
    const deadline = Date.now() + (options.timeoutMs ?? 10 * 60_000);
    for (;;) {
      const status = await this.json<{ status?: string }>("GET", `/rest/videos/${encodeURIComponent(video)}`);
      if (status.status === "AVAILABLE") return video;
      if (status.status === "PROCESSING_FAILED") throw new LinkedInApiError(`LinkedIn could not process video ${video}`, 0);
      if (Date.now() >= deadline) throw new LinkedInApiError(`LinkedIn video ${video} still ${status.status ?? "unknown"}`, 0);
      await this.sleep(options.intervalMs ?? 10_000);
    }
  }

  /** Publishes a post and returns its URN (urn:li:share:… or urn:li:ugcPost:…). */
  async createPost(commentary: string, content: LinkedInPostContent): Promise<string> {
    const body: Record<string, unknown> = {
      author: await this.owner(),
      commentary: escapeCommentary(commentary),
      visibility: "PUBLIC",
      distribution: { feedDistribution: "MAIN_FEED", targetEntities: [], thirdPartyDistributionChannels: [] },
      lifecycleState: "PUBLISHED",
      isReshareDisabledByAuthor: false
    };
    if (content.kind === "image") body.content = { media: { id: content.image } };
    if (content.kind === "video") body.content = { media: { id: content.video } };
    if (content.kind === "multiImage") body.content = { multiImage: { images: content.images.map((id) => ({ id })) } };
    const response = await this.send("POST", "/rest/posts", body);
    const urn = response.headers.get("x-restli-id") ?? response.headers.get("x-linkedin-id");
    if (!urn) throw new LinkedInApiError("LinkedIn created the post but returned no id", response.status);
    return urn;
  }

  private async owner(): Promise<string> {
    if (this.organizationId) return `urn:li:organization:${this.organizationId}`;
    return this.personUrn ?? (await this.me()).urn;
  }

  private headers(json: boolean): Record<string, string> {
    return {
      authorization: `Bearer ${this.accessToken}`,
      "linkedin-version": this.version,
      "x-restli-protocol-version": "2.0.0",
      ...(json ? { "content-type": "application/json" } : {})
    };
  }

  private async send(method: "GET" | "POST", pathname: string, body?: unknown): Promise<Response> {
    const response = await this.fetchImpl(this.baseUrl + pathname, {
      method,
      headers: this.headers(body !== undefined),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {})
    });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      let detail = text.slice(0, 300);
      try {
        const parsed = JSON.parse(text) as { message?: string };
        if (parsed.message) detail = parsed.message;
      } catch {
        // Not JSON: keep the raw start of the body.
      }
      const where = pathname.split("?")[0];
      throw new LinkedInApiError(`LinkedIn API ${method} ${where} failed (HTTP ${response.status}): ${detail || "no details"}`, response.status);
    }
    return response;
  }

  private async json<T = unknown>(method: "GET" | "POST", pathname: string, body?: unknown): Promise<T> {
    const response = await this.send(method, pathname, body);
    const text = await response.text();
    return (text ? JSON.parse(text) : {}) as T;
  }

  /** Uploads bytes to a pre-signed upload URL; returns the ETag (needed for video parts). */
  private async put(uploadUrl: string, bytes: Buffer): Promise<string | undefined> {
    const response = await this.fetchImpl(uploadUrl, {
      method: "PUT",
      headers: { authorization: `Bearer ${this.accessToken}`, "content-type": "application/octet-stream" },
      body: new Uint8Array(bytes)
    });
    if (!response.ok) throw new LinkedInApiError(`LinkedIn media upload failed (HTTP ${response.status})`, response.status);
    return response.headers.get("etag") ?? undefined;
  }
}
