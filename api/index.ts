import type { IncomingMessage, ServerResponse } from "http";
import { connectMongo } from "../dist/config/db.js";
import { createApp } from "../dist/app.js";

let appPromise: Promise<ReturnType<typeof createApp>> | null = null;

async function getApp() {
  if (!appPromise) {
    appPromise = (async () => {
      await connectMongo();
      return createApp();
    })().catch((err) => {
      appPromise = null;
      throw err;
    });
  }
  return appPromise;
}

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  try {
    const app = await getApp();
    return app(req as never, res as never);
  } catch (err) {
    res.statusCode = 500;
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        ok: false,
        error: "Server initialization failed",
        message: err instanceof Error ? err.message : String(err),
      })
    );
  }
}
