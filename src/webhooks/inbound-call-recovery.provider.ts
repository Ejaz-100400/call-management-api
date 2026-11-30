import { Logger } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { istHour, parseIstTimestamp } from '../common/timezone.util';
import { fetchCallsPage, extractAfterCursor, ExotelCallRecord } from './outbound-call-sync.provider';

const logger = new Logger('InboundCallRecovery');

// A call is only treated as lost once it has been over for this long -- the
// webhook fires as the call ends, so anything still absent after this was
// never saved. Also keeps this from racing a webhook that's in flight.
const SETTLE_MS = 5 * 60_000;
const UNFINISHED_STATUSES = new Set(['queued', 'ringing', 'in-progress']);

type Enqueue = (job: { type: 'full_reprocess'; callId: string; callSid?: string }) => Promise<unknown>;

const lastTen = (phone: string) => phone.replace(/\D/g, '').slice(-10);

/** Same rule as EmployeesService.resolveForCall: assign only when exactly one active person covers that number at that hour. */
function employeeFor(
  coverage: { phoneNumber: string; startHour: number | null; endHour: number | null; employeeId: string }[],
  dialedNumber: string,
  callDate: Date,
): string | undefined {
  const target = lastTen(dialedNumber);
  if (!target) return undefined;
  const hour = istHour(callDate);
  const matches = coverage.filter((c) => {
    if (lastTen(c.phoneNumber) !== target) return false;
    if (c.startHour === null || c.endHour === null) return true;
    return c.startHour <= c.endHour ? hour >= c.startHour && hour < c.endHour : hour >= c.startHour || hour < c.endHour;
  });
  return matches.length === 1 ? matches[0].employeeId : undefined;
}

/**
 * Compares Exotel's own call list for [dateFrom, dateTo] against what we've
 * saved, and adds any inbound customer call that's missing. The webhook is
 * still how calls normally arrive; this exists because it has been seen to
 * lose them, and Exotel's list is the record of what actually happened.
 *
 * Idempotent -- a call already saved (matched on its Exotel Sid) is skipped.
 */
export async function recoverMissedInboundCalls(
  prisma: PrismaClient,
  enqueue: Enqueue,
  dateFrom: Date,
  dateTo: Date,
): Promise<{ recovered: number }> {
  const businessNumbers = await prisma.businessNumber.findMany({
    select: { phoneNumber: true, exophoneNumber: true, businessCategory: true },
  });
  const coverage = await prisma.numberCoverage.findMany({
    where: { isBackup: false, employee: { active: true } },
    select: { phoneNumber: true, startHour: true, endHour: true, employeeId: true },
  });
  // Calls placed from our own ExoPhones or team phones aren't customer calls
  // (Exotel lists the legs it dials itself this way too).
  const ownNumbers = new Set(
    [...businessNumbers.flatMap((b) => [b.phoneNumber, b.exophoneNumber ?? '']), ...coverage.map((c) => c.phoneNumber)]
      .map(lastTen)
      .filter(Boolean),
  );

  const records: ExotelCallRecord[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 50; i++) {
    const page = await fetchCallsPage(dateFrom, dateTo, cursor);
    records.push(...(page.Calls ?? []));
    cursor = extractAfterCursor(page.Metadata?.NextPageUri ?? null);
    if (!cursor) break;
  }

  const settledBefore = Date.now() - SETTLE_MS;
  const candidates = records.filter((r) => {
    if (r.Direction !== 'inbound' || !r.From || ownNumbers.has(lastTen(r.From))) return false;
    if (UNFINISHED_STATUSES.has(r.Status)) return false;
    const ended = parseIstTimestamp(r.EndTime || r.DateCreated);
    return ended !== null && ended.getTime() < settledBefore;
  });
  if (candidates.length === 0) return { recovered: 0 };

  const saved = await prisma.call.findMany({
    where: { externalCallId: { in: candidates.map((r) => r.Sid) } },
    select: { externalCallId: true },
  });
  const savedSids = new Set(saved.map((c) => c.externalCallId));

  let recovered = 0;
  for (const record of candidates) {
    if (savedSids.has(record.Sid)) continue;
    const callDate = parseIstTimestamp(record.DateCreated);
    if (!callDate) continue;

    // One bad record must not stop the rest from being recovered.
    try {
      const phoneNumber = record.From.trim();
      const customer = await prisma.customer.upsert({
        where: { phoneNumber },
        create: { phoneNumber },
        update: {},
      });
      const exophone = businessNumbers.find((b) => b.exophoneNumber === record.PhoneNumber);
      const call = await prisma.call.create({
        data: {
          externalCallId: record.Sid,
          businessCategory: exophone?.businessCategory ?? 'unknown',
          customerId: customer.id,
          employeeId: employeeFor(coverage, record.To, callDate),
          branch: 'ambattur',
          callDate,
          durationSeconds: Number(record.Duration) || 0,
          status: 'pending',
        },
      });
      recovered++;
      logger.warn(`Recovered a call the webhook never saved: CallSid=${record.Sid}`);
      // If this fails the row stays "pending" and the pending-call sweeper queues it later.
      await enqueue({ type: 'full_reprocess', callId: call.id, callSid: record.Sid });
    } catch (err) {
      logger.warn(`Could not fully recover CallSid=${record.Sid}: ${(err as Error).message}`);
    }
  }

  return { recovered };
}
