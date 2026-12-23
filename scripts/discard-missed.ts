import "dotenv/config";
import { advanceMissedRuns } from "../scheduler/misfire";
import { prisma } from "../src/lib/db";

if (!process.argv.includes("--discard-overdue")) {
  throw new Error("Explicit discard required: tsx scripts/discard-missed.ts --discard-overdue");
}
try {
  console.log({ advanced: await advanceMissedRuns(new Date(), undefined, "operator-cli") });
} finally { await prisma.$disconnect(); }
