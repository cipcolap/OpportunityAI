import { Router, type IRouter } from "express";
import { GetCurrentAuthUserResponse } from "@workspace/api-zod";
import { ensureUser, getCurrentUserId } from "../lib/auth";

const router: IRouter = Router();

router.get("/auth/user", async (req, res): Promise<void> => {
  const userId = getCurrentUserId(req);
  if (!userId) {
    res.json(GetCurrentAuthUserResponse.parse({
      isAuthenticated: false,
      id: null,
      name: null,
      email: null,
      avatarUrl: null,
    }));
    return;
  }
  const user = await ensureUser(req);
  res.json(GetCurrentAuthUserResponse.parse({
    isAuthenticated: true,
    id: userId,
    name: user?.name ?? null,
    email: user?.email ?? null,
    avatarUrl: user?.avatarUrl ?? null,
  }));
});

export default router;
