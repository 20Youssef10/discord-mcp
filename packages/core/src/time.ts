/** Small time helpers shared by the core package. */
import { dayKey } from '@discord-mcp/analytics';

const DAY_MS = 86_400_000;

export function addDays(day: string, amount: number): string {
  return dayKey(new Date(Date.parse(`${day}T00:00:00Z`) + amount * DAY_MS));
}
