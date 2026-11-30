import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaService } from '../prisma/prisma.service';
import { QueueService } from '../queue/queue.service';
import { recoverMissedInboundCalls } from './inbound-call-recovery.provider';

// How far back each run checks. A full day, so calls lost during a long
// outage are still picked up once the API is healthy again.
const LOOKBACK_MS = 24 * 60 * 60_000;

/** Safety net for the call-completed webhook -- see recoverMissedInboundCalls. */
@Injectable()
export class InboundCallRecoveryService {
  private readonly logger = new Logger(InboundCallRecoveryService.name);
  private running = false;

  constructor(
    private prisma: PrismaService,
    private queue: QueueService,
  ) {}

  @Cron(CronExpression.EVERY_10_MINUTES)
  async run() {
    if (this.running) return;
    this.running = true;
    try {
      const now = new Date();
      const { recovered } = await recoverMissedInboundCalls(
        this.prisma,
        (job) => this.queue.enqueueCallProcessing(job),
        new Date(now.getTime() - LOOKBACK_MS),
        now,
      );
      if (recovered > 0) this.logger.warn(`Recovered ${recovered} inbound call(s) missing from the app.`);
    } catch (err) {
      this.logger.error(`Inbound call recovery failed: ${(err as Error).message}`);
    } finally {
      this.running = false;
    }
  }
}
