/**
 * HTTP 公共鉴权与压缩辅助。
 */
import type { NextFunction, Request, Response } from "express";
import { userIdFromToken } from "./auth.js";
import type { Store } from "./sqliteStore.js";

export function bearerToken(req: Request): string {
  const raw = req.header("authorization") ?? "";
  return raw.startsWith("Bearer ") ? raw.slice(7).trim() : "";
}

export function createAuthOnly(store: Store) {
  return function authOnly(req: Request, res: Response, next: NextFunction): void {
    const uid = userIdFromToken(store, bearerToken(req));
    if (!uid) {
      res.status(401).json({ error: "unauthorized" });
      return;
    }
    (req as Request & { userId: string }).userId = uid;
    next();
  };
}
