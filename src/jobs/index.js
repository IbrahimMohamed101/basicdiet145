const { formatInTimeZone } = require("date-fns-tz");
const { processDailyCutoff } = require("../services/automationService");
const {
  processDueDeliveryArrivingSoon,
  processDailyMealSelectionReminders,
  processSubscriptionExpiryReminders,
} = require("../services/notificationSchedulerService");
const { cleanupAbandonedPromoReservations } = require("../services/promoCodeService");
const {
  processPaidSubscriptionPaymentRecoveries,
} = require("../services/subscription/subscriptionPaymentRecoveryService");
const { runMealLedgerAlertScan } = require("../services/subscription/mealLedgerAlertService");
const { processAutoDailyClosing } = require("../services/dashboard/autoDailyClosingService");
const Setting = require("../models/Setting");
const { KSA_TIMEZONE } = require("../utils/date");
const { logger } = require("../utils/logger");

async function getSettingValue(key, fallback) {
  const setting = await Setting.findOne({ key }).lean();
  return setting ? setting.value : fallback;
}

function startJobs() {
  if (process.env.MAINTENANCE_MODE === "true") {
    logger.info("G2 maintenance: background jobs not scheduled");
    return;
  }
  logger.info("Jobs starting");
  let lastCutoffRunDate = null;
  let lastMealReminderRunDate = null;
  let lastExpiryReminderRunDate = null;
  let lastPromoCleanupRunTime = 0;
  let lastAutoClosingRunDate = null;
  let lastMealLedgerScanDate = null;
  let lastMealLedgerAttemptTime = 0;
  let inProgress = false;

  // Process all recurring jobs every minute in a single guarded loop.
  setInterval(async () => {
    if (process.env.MAINTENANCE_MODE === "true" || inProgress) return;
    inProgress = true;

    try {
      const now = new Date();
      const nowTime = formatInTimeZone(now, KSA_TIMEZONE, "HH:mm");
      const todayKSA = formatInTimeZone(now, KSA_TIMEZONE, "yyyy-MM-dd");

      try {
        await processDueDeliveryArrivingSoon(now);
      } catch (err) {
        logger.error("Arriving soon job failed", { error: err.message, stack: err.stack });
      }

      try {
        const recoveryStats = await processPaidSubscriptionPaymentRecoveries();
        if (recoveryStats.recovered > 0 || recoveryStats.failed > 0) {
          logger.info("Paid subscription payment recovery completed", recoveryStats);
        }
      } catch (err) {
        logger.error("Paid subscription payment recovery job failed", {
          error: err.message,
          stack: err.stack,
        });
      }

      if (now.getTime() - lastPromoCleanupRunTime >= 15 * 60 * 1000) {
        try {
          const stats = await cleanupAbandonedPromoReservations(60); // 60 mins timeout
          if (stats.totalStale > 0) {
            logger.info("Promo reservations cleanup completed", stats);
          }
          lastPromoCleanupRunTime = now.getTime();
        } catch (err) {
          logger.error("Promo cleanup job failed", { error: err.message, stack: err.stack });
        }
      }

      // The closing of the day that just ended, the moment it ends. The service
      // decides which business date that is and refuses to touch a day that is
      // still open or already locked, so retrying a failure is harmless.
      if (lastAutoClosingRunDate !== todayKSA) {
        try {
          const result = await processAutoDailyClosing({ now });
          if (result && result.skipped !== "BUSINESS_DAY_NOT_ENDED") lastAutoClosingRunDate = todayKSA;
        } catch (err) {
          logger.error("Automatic daily closing job failed", { error: err.message, stack: err.stack });
        }
      }

      const cutoffTime = await getSettingValue("cutoff_time", "00:00");
      if (nowTime >= cutoffTime && lastCutoffRunDate !== todayKSA) {
        await processDailyCutoff();
        lastCutoffRunDate = todayKSA;
      }

      if (nowTime >= "22:00" && lastMealReminderRunDate !== todayKSA) {
        await processDailyMealSelectionReminders(now);
        lastMealReminderRunDate = todayKSA;
      }

      if (nowTime >= "09:00" && lastExpiryReminderRunDate !== todayKSA) {
        await processSubscriptionExpiryReminders(now);
        lastExpiryReminderRunDate = todayKSA;
      }

      // Daily meal-ledger check (read-only on balances; it only keeps the alert
      // list for dashboard staff up to date). Runs before the day starts and is
      // retried every 30 minutes if it fails. Set MEAL_LEDGER_ALERTS_ENABLED=false
      // to turn it off.
      if (
        process.env.MEAL_LEDGER_ALERTS_ENABLED !== "false"
        && nowTime >= "05:30"
        && lastMealLedgerScanDate !== todayKSA
        && now.getTime() - lastMealLedgerAttemptTime >= 30 * 60 * 1000
      ) {
        lastMealLedgerAttemptTime = now.getTime();
        try {
          const stats = await runMealLedgerAlertScan({ now });
          lastMealLedgerScanDate = todayKSA;
          logger.info("Meal ledger alert scan completed", stats);
        } catch (err) {
          logger.error("Meal ledger alert scan failed", { error: err.message, stack: err.stack });
        }
      }
    } catch (err) {
      logger.error("Jobs error", { error: err.message, stack: err.stack });
    } finally {
      inProgress = false;
    }
  }, 60 * 1000);
}

module.exports = { startJobs };
