import cors from "cors";
import express from "express";
import { createAuthRouter } from "./auth/routes";

/**
 * HTTP app shared with the Colyseus websocket server. Auth routes are ordinary
 * Express handlers; game rooms stay on the websocket upgrade and are not mounted here.
 */
export function createHttpApp(): express.Express {
  const app = express();
  app.use(cors());
  app.use(express.json());
  app.use("/auth", createAuthRouter());
  return app;
}
