import { describe, expect, it } from 'vitest';
import { MAX_HISTORY, clearNotificationHistory, getNotificationHistory, recordNotification } from '../src/features/attendee/notification-history';

describe('notification history', () => {
  it('keeps each toast once, newest first, capped', () => {
    clearNotificationHistory();
    recordNotification({ id: 'a', kind: 'info', title: 'A', body: '' });
    recordNotification({ id: 'a', kind: 'info', title: 'A again', body: '' });
    recordNotification({ id: 'b', kind: 'voucher', title: 'B', body: '', venueId: 'sunset-bar' });
    expect(getNotificationHistory().map((n) => n.title)).toEqual(['B', 'A']);
    for (let i = 0; i < MAX_HISTORY + 5; i++) recordNotification({ id: `n${i}`, kind: 'squad', title: `N${i}`, body: '' });
    expect(getNotificationHistory()).toHaveLength(MAX_HISTORY);
    expect(getNotificationHistory()[0].title).toBe(`N${MAX_HISTORY + 4}`);
  });
});
