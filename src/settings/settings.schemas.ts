import { z } from 'zod';
import { workspaceTimeZones, customerActions } from './workspace-settings.rules.js';
export const updateSettingsBody = z.strictObject({
  expected_revision: z.number().int().min(1),
  timezone: z.enum(workspaceTimeZones),
  default_customer_action: z.enum(customerActions),
});
