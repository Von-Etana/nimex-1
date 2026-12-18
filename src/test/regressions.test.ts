import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../services/subscriptionService', () => ({
  subscriptionService: {
    getTierByPlan: vi.fn(() => ({ plan: 'monthly', price: 1550, durationMonths: 1 })),
  },
}));

import { paystackService } from '../services/paystackService';

describe('Platform QA Regression Tests', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('unwraps backend { success, data } envelope in paystackService.initializePayment', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          success: true,
          data: {
            authorization_url: 'https://checkout.paystack.com/test123',
            access_code: 'acc_123',
            reference: 'NIMEX-ORD1-999',
          },
        }),
      })
    );

    const res = await paystackService.initializePayment({
      customerEmail: 'buyer@nimex.ng',
      amountNaira: 5000,
      orderId: 'ORD1',
    });

    expect(res.success).toBe(true);
    expect(res.data?.authorizationUrl).toBe('https://checkout.paystack.com/test123');
    expect(res.data?.accessCode).toBe('acc_123');
    expect(res.data?.reference).toBe('NIMEX-ORD1-999');
  });

  it('unwraps backend { success, data } envelope in paystackService.verifyPayment without throwing', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          success: true,
          data: {
            reference: 'NIMEX-ORD1-999',
            amount: 500000,
            status: 'success',
            paid_at: '2026-09-12T10:00:00Z',
            channel: 'card',
            customer: { email: 'buyer@nimex.ng' },
          },
        }),
      })
    );

    const res = await paystackService.verifyPayment('NIMEX-ORD1-999');

    expect(res.success).toBe(true);
    expect(res.data?.amount).toBe(5000);
    expect(res.data?.customer.email).toBe('buyer@nimex.ng');
  });

  it('uses /vendor/subscription (not dead /vendor/subscription/success) as subscription callback URL', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        success: true,
        data: {
          authorization_url: 'https://checkout.paystack.com/sub',
          access_code: 'sub_123',
          reference: 'NIMEX-SUB-v1-monthly-123',
        },
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    await paystackService.initializeSubscriptionPayment('vendor@nimex.ng', 'monthly', 'v1');
    const initCall = fetchMock.mock.calls.find((c: any[]) => String(c[0]).includes('/initializePayment'));
    expect(initCall).toBeDefined();
    const body = JSON.parse(initCall![1].body);
    expect(body.callback_url).toMatch(/\/vendor\/subscription$/);
    expect(body.callback_url).not.toContain('/subscription/success');
  });
});
