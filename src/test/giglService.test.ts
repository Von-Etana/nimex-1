import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockCallable = vi.fn();

vi.mock('firebase/functions', () => ({
  httpsCallable: vi.fn(() => mockCallable),
}));

vi.mock('../lib/firebase', () => ({
  functions: {},
}));

import { giglService } from '../services/giglService';

describe('Web giglService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('builds a valid GIGL tracking URL for a waybill', () => {
    expect(giglService.getTrackingUrl('GIGL-12345')).toBe(
      'https://giglogistics.com/track?waybill=GIGL-12345'
    );
    expect(giglService.getTrackingUrl('')).toBe('');
  });

  it('returns price data from getGiglPrice callable', async () => {
    mockCallable.mockResolvedValueOnce({
      data: { success: true, data: { amount: 2800, currency: 'NGN' } },
    });

    const res = await giglService.getPrice({
      sender: { city: 'Lagos', state: 'Lagos' },
      receiver: { city: 'Abuja', state: 'FCT' },
      items: [{ ItemName: 'Phone', Quantity: 1, Weight: 1, Value: 50000 }],
      deliveryType: 'standard',
    });

    expect(res.success).toBe(true);
    expect(res.data.amount).toBe(2800);
  });

  it('returns error object cleanly when syncDeliveryStatus fails', async () => {
    mockCallable.mockRejectedValueOnce(new Error('Network down'));

    const res = await giglService.syncDeliveryStatus('del_1', 'GIGL-123');
    expect(res.success).toBe(false);
    expect(res.error).toContain('Network down');
  });
});
