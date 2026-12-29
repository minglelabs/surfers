// YouTube Data API v3 with plain fetch: sign-in for a desktop app, one-request resumable upload, status.
// Tokens are never logged or put in errors.

import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import { z } from "zod";

export const SCOPES = ["https://www.googleapis.com/auth/youtube.upload", "https://www.googleapis.com/auth/youtube.readonly"];
const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const API = "https://www.googleapis.com/youtube/v3";
const UPLOAD = "https://www.googleapis.com/upload/youtube/v3/videos";
const COVER = "https://www.googleapis.com/upload/youtube/v3/thumbnails/set";

export type OAuthClient = { client_id: string; client_secret?: string | undefined };

/** Reads the JSON file Google Cloud gives for a "Desktop app" OAuth client. */
export function parseClientFile(raw: string): OAuthClient {
  const parsed = z
    .object({ installed: z.object({ client_id: z.string().min(1), client_secret: z.string().optional() }) })
    .safeParse(JSON.parse(raw));
  if (!parsed.success) throw new Error('This is not the JSON file of a "Desktop app" (데스크톱 앱) OAuth client.');
  return parsed.data.installed;
}

async function tokenRequest(params: Record<string, string>): Promise<{ access_token: string; refresh_token?: string; scope?: string }> {
  const response = await fetch(TOKEN_URL, { method: "POST", body: new URLSearchParams(params) });
  const data = (await response.json().catch(() => ({}))) as { access_token?: string; error?: string; error_description?: string };
  if (!response.ok || !data.access_token) {
    throw new YoutubeError(`Google sign-in failed: ${data.error ?? response.status} ${data.error_description ?? ""}`, response.status, data.error);
  }
  return data as { access_token: string; refresh_token?: string; scope?: string };
}

const clientParams = (client: OAuthClient): Record<string, string> => ({
  client_id: client.client_id,
  ...(client.client_secret ? { client_secret: client.client_secret } : {})
});

export async function accessTokenFrom(client: OAuthClient, refreshToken: string): Promise<string> {
  return (await tokenRequest({ ...clientParams(client), grant_type: "refresh_token", refresh_token: refreshToken })).access_token;
}

/** The owner signs in and agrees in their own browser; Google sends the code back to this computer. */
export async function signIn(client: OAuthClient, showUrl: (url: string) => void): Promise<{ accessToken: string; refreshToken: string }> {
  const verifier = randomBytes(48).toString("base64url");
  const state = randomBytes(16).toString("base64url");
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const redirect = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const code = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("No sign-in within 15 minutes.")), 15 * 60_000);
      server.on("request", (request, response) => {
        const query = new URL(request.url ?? "/", redirect).searchParams;
        if (query.get("state") !== state) {
          response.writeHead(404).end();
          return;
        }
        const value = query.get("code");
        response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        response.end(value ? "<h1>연결됐어요. 이 창은 닫아도 돼요.</h1>" : "<h1>연결이 취소됐어요.</h1>");
        clearTimeout(timer);
        if (value) resolve(value);
        else reject(new Error(`Sign-in was refused: ${query.get("error") ?? "unknown"}`));
      });
    });
    const url = new URL(AUTH_URL);
    url.search = new URLSearchParams({
      client_id: client.client_id,
      redirect_uri: redirect,
      response_type: "code",
      scope: SCOPES.join(" "),
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      access_type: "offline",
      prompt: "consent",
      state
    }).toString();
    showUrl(url.toString());
    const tokens = await tokenRequest({
      ...clientParams(client),
      grant_type: "authorization_code",
      code: await code,
      code_verifier: verifier,
      redirect_uri: redirect
    });
    if (!tokens.refresh_token) throw new Error("Google gave no refresh token.");
    const missing = SCOPES.filter((scope) => !(tokens.scope ?? "").split(" ").includes(scope));
    if (missing.length > 0) throw new Error("Both YouTube permissions have to be checked on the consent screen. Run connect again.");
    return { accessToken: tokens.access_token, refreshToken: tokens.refresh_token };
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

export class YoutubeError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly reason?: string
  ) {
    super(message);
    this.name = "YoutubeError";
  }
}

export type Channel = { id: string; title: string; handle: string; uploads: string };
export type VideoStatus = { id: string; uploadStatus?: string | undefined; rejectionReason?: string | undefined; failureReason?: string | undefined; blocked: boolean };

export class YoutubeClient {
  constructor(
    private readonly accessToken: string,
    private readonly fetchImpl: typeof fetch = fetch
  ) {}

  async channel(): Promise<Channel> {
    const data = await this.get<{
      items?: Array<{ id: string; snippet: { title: string; customUrl?: string }; contentDetails: { relatedPlaylists: { uploads: string } } }>;
    }>("/channels", { part: "snippet,contentDetails", mine: "true" });
    const item = data.items?.[0];
    if (!item) throw new Error("This Google account has no YouTube channel.");
    return {
      id: item.id,
      title: item.snippet.title,
      handle: item.snippet.customUrl ?? "",
      uploads: item.contentDetails.relatedPlaylists.uploads
    };
  }

  /** The latest upload whose description links to this post, if there is one. */
  async findUpload(channel: Channel, permalink: string): Promise<string | undefined> {
    try {
      const data = await this.get<{ items?: Array<{ snippet: { description?: string; resourceId: { videoId: string } } }> }>(
        "/playlistItems",
        { part: "snippet", playlistId: channel.uploads, maxResults: "50" }
      );
      return data.items?.find((item) => item.snippet.description?.includes(permalink))?.snippet.resourceId.videoId;
    } catch (error) {
      // A channel without any upload has no such playlist yet.
      if (error instanceof YoutubeError && error.status === 404) return undefined;
      throw error;
    }
  }

  async upload(file: string, meta: { title: string; description: string; synthetic: boolean; privacy: string; publishAt?: string | undefined }): Promise<string> {
    const bytes = await fs.readFile(file);
    const start = await this.fetchImpl(`${UPLOAD}?uploadType=resumable&part=snippet,status`, {
      method: "POST",
      headers: {
        ...this.auth(),
        "Content-Type": "application/json; charset=UTF-8",
        "X-Upload-Content-Length": String(bytes.length),
        "X-Upload-Content-Type": "video/mp4"
      },
      body: JSON.stringify({
        snippet: { title: meta.title, description: meta.description, categoryId: "28", defaultLanguage: "ko", defaultAudioLanguage: "ko" },
        status: {
          // YouTube only schedules videos that are private until then.
          ...(meta.publishAt ? { privacyStatus: "private", publishAt: meta.publishAt } : { privacyStatus: meta.privacy }),
          selfDeclaredMadeForKids: false,
          containsSyntheticMedia: meta.synthetic
        }
      })
    });
    const session = start.headers.get("location");
    if (!start.ok || !session) throw await failure(start);
    const done = await this.fetchImpl(session, {
      method: "PUT",
      headers: { ...this.auth(), "Content-Type": "video/mp4" },
      body: bytes
    });
    if (!done.ok) throw await failure(done);
    return ((await done.json()) as { id: string }).id;
  }

  /** YouTube wants the video processed first, and a channel verified by phone. */
  async setCover(videoId: string, file: string): Promise<void> {
    const response = await this.fetchImpl(`${COVER}?${new URLSearchParams({ uploadType: "media", videoId })}`, {
      method: "POST",
      headers: { ...this.auth(), "Content-Type": "image/jpeg" },
      body: await fs.readFile(file)
    });
    if (!response.ok) throw await failure(response);
  }

  /** Videos YouTube has removed are missing from the answer. */
  async statuses(ids: string[]): Promise<VideoStatus[]> {
    if (ids.length === 0) return [];
    const data = await this.get<{
      items?: Array<{
        id: string;
        status?: { uploadStatus?: string; rejectionReason?: string; failureReason?: string };
        contentDetails?: { regionRestriction?: { blocked?: string[]; allowed?: string[] } };
      }>;
    }>("/videos", { part: "status,contentDetails", id: ids.slice(0, 50).join(","), maxResults: "50" });
    return (data.items ?? []).map((item) => ({
      id: item.id,
      uploadStatus: item.status?.uploadStatus,
      rejectionReason: item.status?.rejectionReason,
      failureReason: item.status?.failureReason,
      blocked: item.contentDetails?.regionRestriction !== undefined
    }));
  }

  private auth(): Record<string, string> {
    return { Authorization: `Bearer ${this.accessToken}` };
  }

  private async get<T>(route: string, params: Record<string, string>): Promise<T> {
    const response = await this.fetchImpl(`${API}${route}?${new URLSearchParams(params)}`, { headers: this.auth() });
    if (!response.ok) throw await failure(response);
    return (await response.json()) as T;
  }
}

async function failure(response: Response): Promise<YoutubeError> {
  const data = (await response.json().catch(() => ({}))) as { error?: { message?: string; errors?: Array<{ reason?: string }> } };
  const reason = data.error?.errors?.[0]?.reason;
  return new YoutubeError(`YouTube answered ${response.status}${reason ? ` (${reason})` : ""}: ${data.error?.message ?? ""}`, response.status, reason);
}
