/**
 * OAuth routes.
 *
 * TikTok is absent deliberately — it rejects http/localhost redirect URIs and
 * needs a verified media domain before publishing works. See docs/SETUP.md §6.
 */

import { Router } from "express";

import { metaAuthRouter } from "./meta.js";

export const authRouter: Router = Router();

authRouter.use("/meta", metaAuthRouter);
