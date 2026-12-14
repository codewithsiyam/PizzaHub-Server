import { env } from "./config/env.js";
import { connectMongo } from "./config/db.js";
import { createApp } from "./app.js";

const app = createApp();

// In local dev / persistent Node hosts (Render, Railway), start the HTTP listener.
// In Vercel serverless runtime (process.env.VERCEL === "1"), Vercel invokes the exported Express app directly.
if (!process.env.VERCEL) {
  connectMongo()
    .then(() => {
      app.listen(env.port, () => {
        console.log(
          `[PizzaHub-Server] Listening on http://localhost:${env.port} (storage: mongodb)`
        );
      });
    })
    .catch((err) => {
      console.error(
        "[PizzaHub-Server] Startup failed. Verify MONGODB_URI is reachable and valid:",
        err instanceof Error ? err.message : err
      );
      process.exit(1);
    });
}

export default app;
