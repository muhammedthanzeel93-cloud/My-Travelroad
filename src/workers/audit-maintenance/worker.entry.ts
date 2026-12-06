/**
 * My Travelroad — Standalone Audit Maintenance Worker Entry Point (TASK 02-B3-D1)
 *
 * Completely isolated from the Express HTTP API server (`src/server/index.ts`).
 * Starts in foundation-only mode (`AUDIT_WORKER_EXECUTION_MODE="disabled"`) and stays
 * idle awaiting SIGTERM/SIGINT graceful shutdown without executing maintenance batches.
 */

import { sanitizeErrorForLog } from "../../config/logger";
import { safeLifecycleLog } from "../../lib/lifecycle-log";
import {
  startAuditMaintenanceWorker,
  type AuditMaintenanceWorkerHandle,
  type AuditWorkerStartOptions,
} from "./worker.lifecycle";

export async function runAuditMaintenanceWorkerCli(
  options: AuditWorkerStartOptions = {}
): Promise<AuditMaintenanceWorkerHandle> {
  return startAuditMaintenanceWorker({
    registerSignalHandlers: true,
    exitOnFailure: true,
    ...options,
  });
}

if (require.main === module) {
  runAuditMaintenanceWorkerCli().catch((err) => {
    safeLifecycleLog({
      level: "fatal",
      phase: "workerCli",
      fallbackEvent: "audit_worker_logger_failure",
      message: "Fatal error starting standalone audit maintenance worker",
      primaryError: err,
      metadata: () => ({ err: sanitizeErrorForLog(err) }),
    });
    process.exit(1);
  });
}
