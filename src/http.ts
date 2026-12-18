import { createMcpHandler } from "@modelcontextprotocol/server";
import { jwtVerify, createRemoteJWKSet, type JWTVerifyGetKey } from "jose";
import { createServer, type Grant, type Options } from "./index.js";

export type Connection = { subject: string; clientId: string; grantId: string };
export type HostedConfig = Omit<Options, "localFiles"> & {
  resource: string;
  issuer: string;
  jwks: URL | JWTVerifyGetKey;
  allowedOrigins?: string[];
  // Look up a live, unrevoked grant by all three identifiers on every request.
  lookup: (connection: Connection) => Promise<Grant | null>;
};
export function createHandler(config: HostedConfig) {
  const resource = new URL(config.resource);
  if (
    resource.protocol !== "https:" ||
    resource.search ||
    resource.hash ||
    resource.username ||
    resource.password ||
    new URL(config.issuer).protocol !== "https:" ||
    (config.jwks instanceof URL && config.jwks.protocol !== "https:")
  )
    throw Error("Configure HTTPS resource, issuer and signing keys.");
  const metadata =
    resource.origin +
    "/.well-known/oauth-protected-resource" +
    resource.pathname;
  const keys =
    config.jwks instanceof URL ? createRemoteJWKSet(config.jwks) : config.jwks;
  const unauthorized = () =>
    new Response(null, {
      status: 401,
      headers: {
        "WWW-Authenticate": 'Bearer resource_metadata="' + metadata + '"',
        "Cache-Control": "no-store",
      },
    });
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (url.origin !== resource.origin)
      return new Response(null, { status: 403 });
    if (request.method === "GET" && url.href === metadata)
      return Response.json({
        resource: resource.href,
        authorization_servers: [config.issuer],
        scopes_supported: ["tapin:read", "tapin:write"],
        bearer_methods_supported: ["header"],
      });
    if (url.pathname !== resource.pathname)
      return new Response(null, { status: 404 });
    const origin = request.headers.get("Origin");
    if (
      origin !== null &&
      origin !== resource.origin &&
      !config.allowedOrigins?.includes(origin)
    )
      return new Response(null, { status: 403 });
    const token = /^Bearer ([^\s]+)$/i.exec(
      request.headers.get("Authorization") ?? "",
    )?.[1];
    if (!token) return unauthorized();
    const verified = await jwtVerify(token, keys, {
      issuer: config.issuer,
      audience: resource.href,
      typ: "at+jwt",
      algorithms: ["RS256", "ES256"],
      requiredClaims: ["exp", "sub", "client_id", "grant_id", "scope"],
    }).catch(() => null);
    if (!verified) return unauthorized();
    const { sub, client_id, grant_id, scope } = verified.payload;
    if (
      typeof sub !== "string" ||
      !sub ||
      typeof client_id !== "string" ||
      !client_id ||
      typeof grant_id !== "string" ||
      !grant_id ||
      typeof scope !== "string"
    )
      return unauthorized();
    const scopes = scope.split(" ");
    if (!scopes.includes("tapin:read"))
      return new Response(null, {
        status: 403,
        headers: {
          "WWW-Authenticate":
            'Bearer error="insufficient_scope", scope="tapin:read"',
        },
      });
    let grant: Grant | null;
    try {
      grant = await config.lookup({
        subject: sub,
        clientId: client_id,
        grantId: grant_id,
      });
    } catch {
      return new Response(null, { status: 503 });
    }
    if (
      !grant ||
      grant.apiKey === token ||
      !grant.apiKey ||
      !["full", "read-only"].includes(grant.access)
    )
      return unauthorized();
    const access =
      grant.access === "full" && scopes.includes("tapin:write")
        ? "full"
        : "read-only";
    const handler = createMcpHandler(
      () =>
        createServer(
          { access, apiKey: grant.apiKey },
          { ...config, localFiles: false },
        ),
      {
        legacy: "stateless",
        responseMode: "auto",
        maxRequestBodySize: 15 * 1024 * 1024,
      },
    );
    const response = await handler.fetch(request);
    response.headers.set("Cache-Control", "private, no-store");
    return response;
  };
}
