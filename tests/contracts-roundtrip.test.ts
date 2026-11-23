import {
  EventStatusSchema,
  EventView,
  editScheduledEvent,
  listScheduledEvents,
} from '@discord-mcp/contracts';
import { describe, expect, it } from 'vitest';

const STATUS_VALUES = ['scheduled', 'active', 'completed', 'canceled', 'cancelled'] as const;
// The values the event view can emit (and therefore the values a list result can carry).
const OUTPUT_STATUSES = ['scheduled', 'active', 'completed', 'cancelled'] as const;

const eventView = (status: string) => ({
  id: '10',
  guild_id: '1',
  name: 'Town hall',
  description: null,
  status,
  entity_type: 'external',
  channel_id: null,
  location: 'Online',
  scheduled_start_time: '2026-12-01T18:00:00Z',
  scheduled_end_time: '2026-12-01T19:00:00Z',
});

const normalize = (status: string) => (status === 'canceled' ? 'cancelled' : status);

describe('scheduled event status round trip', () => {
  it('accepts both spellings and normalizes canceled to cancelled', () => {
    for (const status of STATUS_VALUES) {
      expect(EventStatusSchema.parse(status)).toBe(normalize(status));
      const input = editScheduledEvent.input.parse({ guild_id: '1', event_id: '10', status });
      expect(input.status).toBe(normalize(status));
    }
  });

  it('feeds every list output status back into editScheduledEvent input', () => {
    for (const status of OUTPUT_STATUSES) {
      const listed = listScheduledEvents.output.parse({
        guild_id: '1',
        events: [eventView(status)],
        count: 1,
      });
      const [first] = listed.events;
      expect(first?.status).toBe(status);
      expect(() =>
        editScheduledEvent.input.parse({
          guild_id: listed.guild_id,
          event_id: first?.id,
          status: first?.status,
        }),
      ).not.toThrow();
    }
  });

  it('validates event views that carry either spelling', () => {
    for (const status of STATUS_VALUES) {
      expect(() => EventView.parse(eventView(status))).not.toThrow();
      expect(EventView.parse(eventView(status)).status).toBe(normalize(status));
    }
    expect(() => EventView.parse(eventView('paused'))).toThrow();
  });
});
