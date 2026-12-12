import { env } from "./config/env.js";
import { connectMongo } from "./config/db.js";
import { createApp } from "./app.js";

async function start() {
  try {
    await connectMongo();
    const app = createApp();
    app.listen(env.port, () => {
      console.log(`[PizzaHub-Server] Listening on http://localhost:${env.port} (storage: mongodb)`);
    });
  } catch (err) {
    console.error(
      "[PizzaHub-Server] Startup failed. Verify MONGODB_URI is reachable and valid:",
      err instanceof Error ? err.message : err
    );
    process.exit(1);
  }
}

start();
