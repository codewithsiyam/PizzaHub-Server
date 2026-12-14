declare module "../dist/config/db.js" {
  export function connectMongo(): Promise<unknown>;
}

declare module "../dist/app.js" {
  import type { Express } from "express";
  export function createApp(): Express;
}
