// The browser's only way to the API: small typed calls to the same-origin proxy under `/api/v1` (P1-12).
//
// No business logic lives here, and none in the pages. Rules this file keeps:
//   - every call takes an AbortSignal (`signal`), so a page can cancel what is in flight;
//   - the organisation goes in the `X-Organization-Id` header ONLY when the caller passes `orgId` explicitly;
//   - credentials are the session cookie (`same-origin`): no token is ever read, stored or put in a URL;
//   - invitation and reset tokens are sent in a request BODY (or, for sign-up, the `x-invitation-token` header), never
//     in a path or query;
//   - nothing is logged, and error objects never carry a request body or a header value;
//   - answers are checked against the schemas of @partnersync/contracts, so a surprise shape is an error, not a crash.
import { z } from "zod";
import {
  acceptInvitationResponseSchema,
  auditLogResponseSchema,
  changeRoleResponseSchema,
  createInvitationResponseSchema,
  createResetLinkResponseSchema,
  errorBodySchema,
  invitationListResponseSchema,
  invitationPreviewResponseSchema,
  meResponseSchema,
  membersResponseSchema,
  ORGANIZATION_HEADER,
  organizationResponseSchema,
  organizationsResponseSchema,
  revokeInvitationResponseSchema,
  type AcceptInvitationResponse,
  type AuditLogResponse,
  type ChangeRoleResponse,
  type CreateInvitationBody,
  type CreateInvitationResponse,
  type CreateResetLinkResponse,
  type InvitationListResponse,
  type InvitationPreviewResponse,
  type MeResponse,
  type MembersResponse,
  type OrganizationResponse,
  type OrganizationsResponse,
  type RevokeInvitationResponse,
  type RoleName,
} from "@partnersync/contracts";

export const API_BASE_PATH = "/api/v1";

/** What a page needs to know about a failed call. `code` is the contract's code, or Better Auth's own for its routes. */
export class ApiCallError extends Error {
  readonly status: number;
  readonly code: string;
  /** Seconds, from `Retry-After` (a 429), else null. */
  readonly retryAfter: number | null;
  readonly requestId: string | null;
  /** Only where the API says so (`already_member`: organizationId and role). */
  readonly details: Readonly<Record<string, string>> | null;

  constructor(init: {
    status: number;
    code: string;
    message: string;
    retryAfter?: number | null;
    requestId?: string | null;
    details?: Readonly<Record<string, string>> | null;
  }) {
    super(init.message);
    this.name = "ApiCallError";
    this.status = init.status;
    this.code = init.code;
    this.retryAfter = init.retryAfter ?? null;
    this.requestId = init.requestId ?? null;
    this.details = init.details ?? null;
  }
}

/** Status 0 means the request never got an answer (offline, the server is down, the proxy timed out as 502 or 504). */
export const NETWORK_ERROR_CODE = "network";

export function isApiError(error: unknown, code?: string): error is ApiCallError {
  return error instanceof ApiCallError && (code === undefined || error.code === code);
}

export function isAbort(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

interface CallOptions {
  signal: AbortSignal;
  /** Sent as `X-Organization-Id`. Absent unless the caller passes it. */
  orgId?: string;
}

interface Send<S extends z.ZodType | null> {
  method: "GET" | "POST" | "PATCH" | "DELETE";
  path: string;
  schema: S;
  options: CallOptions;
  query?: Record<string, string | number | undefined>;
  body?: unknown;
  headers?: Record<string, string>;
}

type Out<S extends z.ZodType | null> = S extends z.ZodType ? z.infer<S> : undefined;

/** Better Auth answers `null` for no session, or `{ session, user }`. */
const sessionSchema = z
  .object({
    user: z.looseObject({ id: z.string(), name: z.string(), email: z.string() }),
    session: z.looseObject({}),
  })
  .nullable();
export type SessionResponse = z.infer<typeof sessionSchema>;

export interface ApiClientOptions {
  fetchFn?: typeof fetch;
  basePath?: string;
}

function parseRetryAfter(value: string | null): number | null {
  if (value === null || !/^\d{1,6}$/.test(value)) return null;
  return Number(value);
}

export function createApiClient(clientOptions: ApiClientOptions = {}) {
  const basePath = clientOptions.basePath ?? API_BASE_PATH;
  const callFetch = (...args: Parameters<typeof fetch>) =>
    (clientOptions.fetchFn ?? fetch)(...args);

  async function send<S extends z.ZodType | null>(input: Send<S>): Promise<Out<S>> {
    const headers: Record<string, string> = { Accept: "application/json", ...input.headers };
    if (input.options.orgId !== undefined) headers[ORGANIZATION_HEADER] = input.options.orgId;
    let body: string | undefined;
    if (input.body !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(input.body);
    }
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(input.query ?? {})) {
      if (value !== undefined) search.set(key, String(value));
    }
    const qs = search.toString();

    let response: Response;
    try {
      response = await callFetch(`${basePath}${input.path}${qs === "" ? "" : `?${qs}`}`, {
        method: input.method,
        headers,
        ...(body !== undefined ? { body } : {}),
        credentials: "same-origin",
        cache: "no-store",
        redirect: "error",
        referrerPolicy: "no-referrer",
        signal: input.options.signal,
      });
    } catch (error) {
      if (isAbort(error) || input.options.signal.aborted) throw error;
      throw new ApiCallError({
        status: 0,
        code: NETWORK_ERROR_CODE,
        message: "The server could not be reached",
      });
    }

    let payload: unknown = undefined;
    if (response.status !== 204) {
      const text = await response.text().catch((error: unknown) => {
        if (isAbort(error)) throw error;
        return "";
      });
      if (text !== "") {
        try {
          payload = JSON.parse(text);
        } catch {
          payload = undefined;
        }
      }
    }

    if (!response.ok) throw toError(response, payload);
    if (input.schema === null) return undefined as Out<S>;
    const parsed = input.schema.safeParse(payload);
    if (!parsed.success) {
      throw new ApiCallError({
        status: response.status,
        code: "bad_response",
        message: "The server answered in a way this page does not understand",
      });
    }
    return parsed.data as Out<S>;
  }

  function toError(response: Response, payload: unknown): ApiCallError {
    const retryAfter = parseRetryAfter(response.headers.get("retry-after"));
    const contract = errorBodySchema.safeParse(payload);
    if (contract.success) {
      const { code, message, requestId, details } = contract.data.error;
      return new ApiCallError({
        status: response.status,
        code,
        message,
        retryAfter,
        requestId,
        details: details ?? null,
      });
    }
    // Better Auth's own failures: `{ code, message }`.
    const native = z
      .looseObject({ code: z.string(), message: z.string().optional() })
      .safeParse(payload);
    return new ApiCallError({
      status: response.status,
      code: native.success ? native.data.code : `http_${response.status}`,
      message: native.success
        ? (native.data.message ?? "The request failed")
        : "The request failed",
      retryAfter,
      requestId: response.headers.get("x-request-id"),
    });
  }

  const get = <S extends z.ZodType>(
    path: string,
    schema: S,
    options: CallOptions,
    query?: Record<string, string | number | undefined>,
  ) => send({ method: "GET", path, schema, options, ...(query !== undefined ? { query } : {}) });

  return {
    // --- Better Auth: five endpoints (apps/api/src/auth/endpoints.ts) ---
    signIn: (email: string, password: string, options: CallOptions) =>
      send({
        method: "POST",
        path: "/auth/sign-in/email",
        schema: null,
        options,
        body: { email, password },
      }),
    /** `invitationToken` travels in the `x-invitation-token` header (the API reads it from there only). */
    signUp: (
      input: { name: string; email: string; password: string; invitationToken?: string },
      options: CallOptions,
    ) =>
      send({
        method: "POST",
        path: "/auth/sign-up/email",
        schema: null,
        options,
        body: { name: input.name, email: input.email, password: input.password },
        ...(input.invitationToken !== undefined
          ? { headers: { "x-invitation-token": input.invitationToken } }
          : {}),
      }),
    signOut: (options: CallOptions) =>
      send({ method: "POST", path: "/auth/sign-out", schema: null, options, body: {} }),
    getSession: (options: CallOptions) => get("/auth/get-session", sessionSchema, options),
    changePassword: (currentPassword: string, newPassword: string, options: CallOptions) =>
      send({
        method: "POST",
        path: "/auth/change-password",
        schema: null,
        options,
        body: { currentPassword, newPassword },
      }),

    // --- identity (P1-07) ---
    me: (options: CallOptions): Promise<MeResponse> => get("/me", meResponseSchema, options),
    listOrganizations: (options: CallOptions): Promise<OrganizationsResponse> =>
      get("/organizations", organizationsResponseSchema, options),
    getOrganization: (options: CallOptions & { orgId: string }): Promise<OrganizationResponse> =>
      get("/organization", organizationResponseSchema, options),
    listMembers: (options: CallOptions & { orgId: string }): Promise<MembersResponse> =>
      get("/members", membersResponseSchema, options),
    changeRole: (
      userId: string,
      role: RoleName,
      options: CallOptions & { orgId: string },
    ): Promise<ChangeRoleResponse> =>
      send({
        method: "PATCH",
        path: `/members/${encodeURIComponent(userId)}`,
        schema: changeRoleResponseSchema,
        options,
        body: { role },
      }),
    removeMember: (userId: string, options: CallOptions & { orgId: string }): Promise<void> =>
      send({
        method: "DELETE",
        path: `/members/${encodeURIComponent(userId)}`,
        schema: null,
        options,
      }),

    // --- invitations (P1-08) ---
    createInvitation: (
      body: CreateInvitationBody,
      options: CallOptions & { orgId: string },
    ): Promise<CreateInvitationResponse> =>
      send({
        method: "POST",
        path: "/invitations",
        schema: createInvitationResponseSchema,
        options,
        body,
      }),
    listInvitations: (
      options: CallOptions & { orgId: string },
      query: { limit?: number; cursor?: string } = {},
    ): Promise<InvitationListResponse> =>
      get("/invitations", invitationListResponseSchema, options, query),
    revokeInvitation: (
      invitationId: string,
      options: CallOptions & { orgId: string },
    ): Promise<RevokeInvitationResponse> =>
      send({
        method: "POST",
        path: `/invitations/${encodeURIComponent(invitationId)}/revoke`,
        schema: revokeInvitationResponseSchema,
        options,
        body: {},
      }),
    /** The token goes in the body, never the URL. */
    previewInvitation: (token: string, options: CallOptions): Promise<InvitationPreviewResponse> =>
      send({
        method: "POST",
        path: "/invitations/preview",
        schema: invitationPreviewResponseSchema,
        options,
        body: { token },
      }),
    acceptInvitation: (token: string, options: CallOptions): Promise<AcceptInvitationResponse> =>
      send({
        method: "POST",
        path: "/invitations/accept",
        schema: acceptInvitationResponseSchema,
        options,
        body: { token },
      }),

    // --- reset links (P1-09) ---
    createResetLink: (
      userId: string,
      options: CallOptions & { orgId: string },
    ): Promise<CreateResetLinkResponse> =>
      send({
        method: "POST",
        path: `/members/${encodeURIComponent(userId)}/reset-links`,
        schema: createResetLinkResponseSchema,
        options,
        body: {},
      }),
    useResetLink: (token: string, newPassword: string, options: CallOptions): Promise<void> =>
      send({
        method: "POST",
        path: "/reset-links/use",
        schema: null,
        options,
        body: { token, newPassword },
      }),

    // --- audit log (P1-10) ---
    listAuditLog: (
      options: CallOptions & { orgId: string },
      query: { limit?: number; cursor?: string; action?: string; entityType?: string } = {},
    ): Promise<AuditLogResponse> => get("/audit-log", auditLogResponseSchema, options, query),
  };
}

export type ApiClient = ReturnType<typeof createApiClient>;

/** The client the pages use. Lazily bound to the global fetch so a test can replace it. */
export const api: ApiClient = createApiClient();
