import { createHash, generateKeyPairSync, privateDecrypt } from "node:crypto";
import { createServer } from "node:http";
import { origins, type Profile } from "./bindings.js";
import { SetupError } from "./credentials.js";

export async function browserLogin(
  profile: Profile,
  save: (code: string) => Promise<void>,
  launch: (url: string) => Promise<void>,
) {
  const origin = origins[profile].web;
  const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const key = pair.publicKey.export({ type: "spki", format: "der" });
  const session = createHash("sha256").update(key).digest("hex");
  let consumed = false;
  await new Promise<void>((resolve, reject) => {
    const server = createServer(
      { requestTimeout: 10000, headersTimeout: 10000 },
      async (req, res) => {
        const end = (status: number) => {
          res.writeHead(status);
          res.end();
        };
        if (
          req.headers.host !== host ||
          req.headers.origin !== origin ||
          req.url !== "/tapin"
        )
          return end(403);
        res.setHeader("Access-Control-Allow-Origin", origin);
        res.setHeader("Cache-Control", "no-store");
        if (req.method === "OPTIONS") {
          res.setHeader("Access-Control-Allow-Methods", "POST");
          res.setHeader("Access-Control-Allow-Headers", "Content-Type");
          res.setHeader("Access-Control-Allow-Private-Network", "true");
          return end(204);
        }
        if (
          req.method !== "POST" ||
          req.headers["content-type"] !== "application/json"
        )
          return end(400);
        let code: string;
        try {
          let body = "";
          for await (const chunk of req) {
            body += chunk;
            if (body.length > 1024) return end(413);
          }
          const data = JSON.parse(body);
          if (consumed) return end(409);
          if (data.sealed === undefined) {
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify({ key: key.toString("base64") }));
            return;
          }
          code = privateDecrypt(
            { key: pair.privateKey, oaepHash: "sha256" },
            Buffer.from(data.sealed, "base64"),
          ).toString();
        } catch {
          return end(400);
        }
        consumed = true;
        clearTimeout(timer);
        server.close();
        try {
          await save(code);
          end(204);
          resolve();
        } catch (error) {
          end(400);
          reject(error);
        }
      },
    );
    let host = "";
    const timer = setTimeout(() => {
      server.close();
      server.closeAllConnections();
      reject(new SetupError("Login expired. Run login again."));
    }, 300000);
    server.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        clearTimeout(timer);
        server.close();
        reject(new SetupError("Cannot start local login."));
        return;
      }
      host = "127.0.0.1:" + address.port;
      const url = new URL("/mcp/connect", origin);
      url.searchParams.set("port", String(address.port));
      url.searchParams.set("session", session);
      launch(url.href).catch((error) => {
        clearTimeout(timer);
        server.close();
        reject(error);
      });
    });
  });
}
