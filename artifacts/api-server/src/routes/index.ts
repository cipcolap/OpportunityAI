import { Router, type IRouter } from "express";
import authRouter from "./auth";
import opportunityAiRouter from "./opportunity-ai";
import operatorMetricsRouter from "./operator-metrics";

const router: IRouter = Router();

router.use(authRouter);
router.use(opportunityAiRouter);
router.use(operatorMetricsRouter);

export default router;
