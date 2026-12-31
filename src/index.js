require("dotenv").config();
const { preparePosStagingRuntime } = require("./utils/posStagingRuntime");
const isolatedPosStaging = preparePosStagingRuntime();
const {
  assertSubscriptionStackingProductionSafety,
} = require("./services/subscription/subscriptionStackingProductionSafetyService");
assertSubscriptionStackingProductionSafety(process.env);
const {
  assertSubscriptionStackingRolloutConfiguration,
  assertExtraActivationCanaryConfiguration,
  assertExtraSelectionCanaryConfiguration,
} = require("./services/subscription/subscriptionStackingRolloutPolicyService");
assertSubscriptionStackingRolloutConfiguration(process.env);
assertExtraActivationCanaryConfiguration(process.env);
assertExtraSelectionCanaryConfiguration(process.env);
// The legacy backend repair composition installs the canonical add-on pricing
// and client contract. It must complete before any stacking installer can load
// cancellation -> selection -> allocation services and capture stale exports.
require("./services/installSubscriptionBackendRepairComposition");
require("./services/installSubscriptionStackingUnsupportedActionGuards");
require("./services/installSubscriptionStackingShadowProjection");
require("./services/installSubscriptionStackingCheckoutPreflight");
require("./services/installSubscriptionStackingWriteRouter");
require("./services/installSubscriptionStackingSelectionRouter");
require("./services/installSubscriptionStackingEntitlementRouter");
// Install the planned Pickup adapter after the authenticated repair composition
// and stacking entitlement router. It reuses confirmed-day allocations only for
// the exact canary owner; global-off and non-allowlisted writes stay fail-closed.
require("./services/installSubscriptionStackingPlannedPickupRouter");
// The backend repair composition has already installed Pickup recovery and
// authenticated ownership wrappers. Add the stacking wallet projection after
// those wrappers and before createApp loads controllers/routes, so Flutter sees
// the final read surface while non-rollout users remain byte-for-byte legacy.
require("./services/installSubscriptionStackingPickupAvailabilityProjection");
require("./services/installUpcomingSubscriptionPlanningBalance");
require("./services/installOneTimeOrderItemTypeCompatibility");
// Dashboard-created subscriptions must compose over the final stacking services
// before createApp loads adminController and captures activation exports.
require("./services/installDashboardSubscriptionStackingFlow");
require("./services/installDashboardSubscriptionPromoFlow");

const { createServer } = require("http");
const { createApp } = require("./app");
// `createApp` loads the full route/service composition first. Install this
// authenticated, read-only probe afterwards so it cannot capture pre-composition
// subscription services or alter existing Flutter routes.
require("./services/installSubscriptionStackingRemoteReadinessRoute");
const { connectDb } = require("./db");
const { normalizeCommercialSubscriptionPricing } = require("./migrations/normalizeCommercialSubscriptionPricing");
const { ensureKs30Promo } = require("./migrations/ensureKs30Promo");
const { ensureKsa96Promo } = require("./migrations/ensureKsa96Promo");
const { seedAppAd } = require("./migrations/seedAppAd");
const { repairUnreachablePremiumMealConfigs } = require("./services/subscription/premiumMealProteinLinkService");
const mongoose = require("mongoose");
const { startJobs } = require("./jobs");
const { isMaintenanceMode } = require("./middleware/maintenanceMode");
const { validateEnv } = require("./utils/validateEnv");
const { logger } = require("./utils/logger");

process.on("unhandledRejection", (reason) => {
  logger.error("[startup] Unhandled rejection", {
    reason: reason instanceof Error ? reason.message : reason,
    stack: reason instanceof Error ? reason.stack : undefined
  });
  process.exit(1);
});

process.on("uncaughtException", (error) => {
  logger.error("[startup] Uncaught exception", {
    message: error.message,
    stack: error.stack
  });
  process.exit(1);
});

if (!process.env.PORT) {
  logger.error("PORT environment variable is required");
  process.exit(1);
}

const PORT = process.env.PORT;

const app = createApp();
const server = createServer(app);

const envCheck = validateEnv();
if (!envCheck.ok) {
  logger.error("Environment validation failed", {
    missing: envCheck.missing,
    invalid: envCheck.invalid,
    securityViolations: envCheck.securityViolations,
    message: envCheck.message,
  });
  process.exit(1);
}

logger.info("[startup] Runtime configuration resolved", {
  nodeEnv: process.env.NODE_ENV || "development",
  port: PORT,
});

logger.info("[startup] Starting database connection");
connectDb()
  .then(async () => {
    logger.info("[startup] MongoDB connected");

    if (isMaintenanceMode()) {
      // Main's G2 maintenance guard takes priority over Staging-only POS fixtures.
      logger.warn("[startup] G2 maintenance active: startup mutations and background jobs disabled");
    } else if (isolatedPosStaging) {
      const { ensureDefaultDashboardUsers } = require("./services/dashboardDefaultUsersService");
      const { seedPosStagingCatalog } = require("./services/pos/catalogService");
      await ensureDefaultDashboardUsers();
      await seedPosStagingCatalog();
      logger.info("[startup] Isolated POS Staging: dashboard fixtures ready; migrations and background jobs disabled");
    } else {
      try {
        const pricingMigration = await normalizeCommercialSubscriptionPricing();
        logger.info("[startup] commercial subscription pricing normalization", pricingMigration);

        const ks30PromoMigration = await ensureKs30Promo();
        logger.info("[startup] KS30 promo normalization", ks30PromoMigration);

        const ksa96PromoMigration = await ensureKsa96Promo();
        logger.info("[startup] KSA96 promo normalization", ksa96PromoMigration);

        const appAdMigration = await seedAppAd();
        logger.info("[startup] app ad seed", appAdMigration);
      } catch (migrationError) {
        logger.error("[startup] commercial subscription pricing normalization failed", {
          error: migrationError.message,
          stack: migrationError.stack,
        });
        throw migrationError;
      }

      try {
        const premiumRepair = await repairUnreachablePremiumMealConfigs();
        // Production logs warnings only, and a skipped item stays hidden from customers.
        const level = premiumRepair.skipped.length ? "warn" : "info";
        logger[level]("[startup] premium meal source repair", premiumRepair);
      } catch (repairError) {
        // The menu still works without it; never block the API for this.
        logger.error("[startup] premium meal source repair failed", { error: repairError.message });
      }

      logger.info("[startup] Starting background jobs");
      startJobs();
      logger.info("[startup] Background jobs started");
    }

    logger.info("[startup] Starting HTTP server", { port: PORT, host: "0.0.0.0" });
    server.listen(PORT, "0.0.0.0", () => {
      logger.info("[startup] API listening", { port: PORT, host: "0.0.0.0" });
    });
  })
  .catch((err) => {
    logger.error("[startup] Failed to connect DB", { error: err.message, stack: err.stack });
    process.exit(1);
  });

function gracefulShutdown(signal) {
  logger.info(`Received ${signal}. Graceful shutdown start...`);
  server.close(() => {
    logger.info("HTTP server closed.");
    mongoose.connection.close(false).then(() => {
      logger.info("MongoDB connection closed.");
      process.exit(0);
    }).catch((err) => {
      logger.error("Error during MongoDB connection closure", { error: err.message });
      process.exit(1);
    });
  });

  // Force close after 10 seconds
  setTimeout(() => {
    logger.error("Could not close connections in time, forcefully shutting down");
    process.exit(1);
  }, 10000);
}

process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => gracefulShutdown("SIGINT"));
