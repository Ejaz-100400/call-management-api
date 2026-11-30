import { Module } from '@nestjs/common';
import { BusinessNumbersModule } from '../business-numbers/business-numbers.module';
import { EmployeesModule } from '../employees/employees.module';
import { WebhooksController } from './webhooks.controller';
import { WebhooksService } from './webhooks.service';
import { OutboundCallSyncService } from './outbound-call-sync.service';
import { InboundCallRecoveryService } from './inbound-call-recovery.service';

@Module({
  imports: [BusinessNumbersModule, EmployeesModule],
  controllers: [WebhooksController],
  providers: [WebhooksService, OutboundCallSyncService, InboundCallRecoveryService],
})
export class WebhooksModule {}
